import { randomBytes } from 'node:crypto';
import type { PluginStorage, PluginMappingsCapability, IncomingMessage } from '../types/openwa';
import { KeyedAsyncLock } from './chat-lock.ts';
import { boundStorageKey } from './storage-key.ts';

// A message Chatwoot does not have yet. The full message (incl. media) is stored so the retry re-posts
// it faithfully. `enqueuedAt` is the wall-clock ms it came in at; the queue keeps its order and its age limit by it.
export interface RetryEntry {
  destination?: string;
  sessionId: string;
  chatId: string;
  msg: IncomingMessage;
  attempts: number;
  enqueuedAt: number;
}

type NewRetry = Omit<RetryEntry, 'attempts'> & { attempts?: number };

/** What the retry queue knows of a stored message without reading it. */
export interface QueuedMessage extends Omit<RetryEntry, 'msg'> {
  key: string;
  /** On its way to Chatwoot, or behind another message of its chat that is: not the drain's to relay. */
  live: boolean;
  /** How often it has failed since the start of the plugin. The drain begins with the chats that failed least. */
  failures: number;
}

export interface ChatLink {
  conversationId: number;
  contactId: number;
  sourceId: string;
  // The handover last applied through THIS conversation, and when Chatwoot committed that change (epoch
  // ms). The host keeps one handover per chat, shared by every conversation the chat was ever linked
  // to, so this is the only record of which conversation a hold belongs to. Absent on a link no
  // handover event has reached since 0.9.21.
  handoverState?: 'bot' | 'human' | 'closed';
  handoverAt?: number;
  // Last name synced to the Chatwoot contact. Lets inbound skip a redundant rename and detect when a real
  // pushName has arrived for a contact first seeded with a bare JID. Absent on pre-0.2.0 rows.
  name?: string;
  // Last phone_number synced to the Chatwoot contact, or one Chatwoot REFUSED with a 422 (identical for
  // suppression: both mean "do not send this value again"). Absent means never synced, so the next inbound
  // message tries once. Unlike `backfillDone` there is no three-state trap: mis-reading an absent `phone`
  // costs ONE idempotent PUT of the correct value, which IS the fix for every row written before this
  // field existed.
  phone?: string;
  // The contact's phone id (`<digits>@c.us`), when it was known as the chat was linked under its lid. An own message
  // can name the contact by it. A link from before 0.9.32 has none; there `phone` tells the same.
  phoneId?: string;
  // Whether the agent Chatwoot assigned without announcing it has been looked up (relay.ts, readAssignee).
  assigneeRead?: boolean;
  // History-import state. Kept on this document rather than in its own key: the host re-measures the
  // 50 MiB quota by stat-ing every key on every write, so key COUNT is a per-message cost. `done` and
  // `attempts` stay separate on purpose — a retry budget that ran out must never be recorded as a
  // completed import, which is precisely how the previous `created`-derived trigger lost history.
  //
  // Three states, not two. `false` is written at creation and means "eligible for import"; `true` means
  // imported; ABSENT means the mapping predates the marker (pre-0.7.0) and must never be imported — that
  // chat was already handled by the old scheme, and re-importing it duplicates its whole window.
  backfillDone?: boolean;
  backfillAttempts?: number;
  /** When the chat was linked, in epoch ms: how old what was relayed into the conversation can be. */
  linkedAt?: number;
}

// Single-document-per-chat mapping over ctx.storage, mirrored into the core ctx.mappings row so the
// session+chat handover gate and handover.set can resolve this chat. `ctx.storage` is plugin-GLOBAL
// (shared across every session/instance), and Chatwoot conversation + message ids are per-account
// autoincrement, so anything keyed by id alone collides across tenants. The reverse map and dedup markers
// are therefore scoped by the WA sessionId (the one identity both the inbound hook and the outbound
// ingress delivery share). An UNSCOPED reverse key is kept for deliveries that arrive without a session
// scope and for rows written before scoping existed. Every key names its destination as well, and within one
// a conversation belongs to exactly one chat of one session (see `link`), so the unscoped key names its owner.
// Retention window for `seen:` de-dup markers, and how often expired ones are pruned. Hardcoded (mirroring
// the retry-timer constants in retry.ts) — a generous default that outlasts any realistic WhatsApp message
// re-delivery, so pruning never re-posts a duplicate. Bumping the TTL is a one-line change.
export const SEEN_TTL_MS = 3 * 24 * 60 * 60 * 1000; // 3 days
export const SEEN_PRUNE_INTERVAL_MS = 60 * 60 * 1000; // hourly

// Dedup markers live in a FIXED number of sharded buckets, not one storage key per message.
//
// Before host 0.26.0 the host re-measures its 50 MiB per-plugin storage quota on EVERY `set` by readdir-ing the plugin's
// data directory and stat-ing every key — synchronously, on the gateway's own event loop. A key per
// message therefore made each inbound message cost O(total markers) syscalls: a session at 10 msg/min
// holds ~43k markers within the 3-day TTL, so every message stalled the whole gateway (HTTP, websocket,
// engine callbacks) while the host stat-ed 43k files, and the prune then issued 43k more round-trips.
//
// Sharding by a hash of the logical marker id makes that cost constant — SEEN_SHARDS keys forever — while
// keeping the per-message work identical to before (one get, one set). Each bucket drops its own expired
// entries when it is written, so no global scan is needed to bound growth. More shards means more (tiny)
// files to stat per write but smaller values to parse; 256 keeps both trivial.
export const SEEN_SHARDS = 256;
// The TTL alone does not bound a bucket: at a sustained 2 messages a second it holds 2,000 or more, and every
// marker write parses and rewrites its whole bucket. So each bucket also keeps only its newest markers. A
// marker is ~160 bytes at worst (destination and session scope JSON, a whatsapp-web.js message id and the
// timestamp), so 256 x 400 x 160 B is ~16 MiB, the same budget the retry queue takes (retry.ts), leaving the
// rest of the 50 MiB quota to the chat mappings. 400 markers per bucket still cover about 14 hours at 1
// message a second (up to two markers each), far longer than an echo or a reconnect redelivery takes.
export const SEEN_MAX_PER_SHARD = 400;
// The markers the storage refused, up to four for each message.
const MAX_UNSTORED_MARKERS = 2000;

// Session id -> its WhatsApp number, for all destinations.
const NUMBERS = 'numbers';
const MAX_NUMBERS = 1000;

// FNV-1a (32-bit). Only needs to spread ids evenly across buckets — not to resist collisions, since a
// bucket stores the full logical id as its entry key and a collision merely shares a file.
// Exported so a test can construct two ids that deliberately land in the same bucket.
export function shardOf(logicalId: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < logicalId.length; i++) {
    h ^= logicalId.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % SEEN_SHARDS;
}

// One bucket: logical marker id -> first-seen wall-clock ms.
type SeenBucket = Record<string, number>;

// One mapping bucket: the standalone storage key a mapping used to live under -> its value.
type MapBucket = Record<string, unknown>;

/** The unscoped reverse mapping: a session's chat, or what 0.9.31 left when two sessions shared the conversation. */
type LegacyRev = { sessionId: string; chatId: string } | { ambiguous: true };

/** A linked chat, as the index of all links has it. */
export interface LinkedChat {
  sessionId: string;
  chatId: string;
  /** The conversation its messages go to. */
  conversationId: number;
  /** The contact's phone id, when it is known. */
  phoneId?: string;
}

export type ConversationOwner = Pick<LinkedChat, 'sessionId' | 'chatId'> & { conversationId?: number };

/** A link and the id of the chat it is stored under. */
export interface StoredLink {
  key: string;
  link: ChatLink;
}

// A forward key of any destination: ...conv:<session>:<chat>.
const LINK_KEY = /conv:([^:]+):([^:]+)$/;

// The host's refusal to bind a conversation twice. OpenWA 0.8.0 passed on the text of its database instead.
function boundAlready(err: unknown): boolean {
  return /mapping conflict|unique constraint/i.test(err instanceof Error ? err.message : String(err));
}

// Whether two ids are one contact's lid and phone id. Two numbers, or two lids, are two chats, also when an agent has
// merged their contacts in Chatwoot.
function sameContact(a: Pick<LinkedChat, 'chatId' | 'phoneId'>, b: Pick<LinkedChat, 'chatId' | 'phoneId'>): boolean {
  const [phoneA, phoneB] = [a, b].map(c => (c.chatId.endsWith('@c.us') ? c.chatId : c.phoneId));
  return phoneA && phoneB ? phoneA === phoneB : a.chatId.split('@')[1] !== b.chatId.split('@')[1];
}

export function destinationIdentity(config: { baseUrl: string; accountId: number; inboxId: number }): string {
  return JSON.stringify([new URL(config.baseUrl).origin, config.accountId, config.inboxId]);
}

/** What every destination's view of the one plugin storage shares. */
interface SharedState {
  bucketLock: KeyedAsyncLock;
  /** Keys that exist, as far as this worker has seen. Complete once `listed` is set. */
  known: Set<string>;
  listed: boolean;
  listing?: Promise<void>;
  /** Every link by its forward key, for the questions a key does not answer. Complete once `linksRead` resolves. */
  links: Map<string, LinkedChat>;
  linksRead?: Promise<void>;
  /** The mappings the storage had no room for, by their key. */
  unstored: Map<string, unknown>;
  /** The newest markers the storage did not take. */
  unstoredMarkers: Set<string>;
  /** The retry queue by storage key. An earlier run's messages are in it once `queueRead` resolves. */
  queue: Map<string, QueuedMessage>;
  queueRead?: Promise<void>;
  startedAt: number;
}

export class MappingStore {

  // bucketLock serializes the read-modify-write inside markSeen, per bucket. A bucket holds many markers, so two
  // concurrent marks — an inbound on one chat and the echo marker for a different conversation — can
  // hash into the SAME bucket and interleave their get/set, and the later write would drop the earlier
  // marker. The surrounding per-chat and per-conversation locks cannot prevent it: they are keyed by
  // chat, and a shard is shared across chats. Losing a 'cw' marker re-sends an agent's reply to the
  // contact; losing a 'wa' marker re-posts an inbound to Chatwoot. The pre-0.6.0 one-key-per-marker
  // scheme had no read-modify-write and so no such window — this lock restores that guarantee.
  // Lock order is always caller-lock → bucket-lock (nothing takes a chat lock while holding this), so
  // it cannot deadlock against them.
  constructor(
    private readonly storage: PluginStorage,
    private readonly mappings: PluginMappingsCapability,
    readonly destination?: string,
    private readonly shared: SharedState = {
      bucketLock: new KeyedAsyncLock(), known: new Set(), listed: false, links: new Map(), unstored: new Map(), unstoredMarkers: new Set(), queue: new Map(), startedAt: Date.now(),
    },
    private readonly assertCurrent: () => void = () => {},
  ) {}

  private get bucketLock(): KeyedAsyncLock {
    return this.shared.bucketLock;
  }

  forDestination(config: { baseUrl: string; accountId: number; inboxId: number }, assertCurrent?: () => void): MappingStore {
    return new MappingStore(this.storage, this.mappings, destinationIdentity(config), this.shared, assertCurrent);
  }

  // Up to OpenWA 0.41.3 the host answers a read that failed with null, and a listing that failed with [], as if
  // nothing were stored. Believed, a write replaces a whole bucket with its one new entry, and an agent's reply is
  // dropped because its conversation looks unknown. So null counts only for a key the storage does not list. One case
  // is left: the first listing after a start failing together with the read. From 0.41.4 both reject, which passes
  // through here unchanged.
  private async read<T>(key: string): Promise<T | null> {
    const { known } = this.shared;
    for (let again = false; ; again = true) {
      const value = await this.storage.get<T>(key);
      if (value !== null && value !== undefined) {
        known.add(key);
        return value;
      }
      if (!this.shared.listed) await this.learnKeys();
      if (!known.has(key)) return null;
      if (again) break;
    }
    const keys = await this.storage.list();
    if (keys.length > 0 && !keys.includes(key)) {
      known.delete(key); // deleted by somebody else
      return null;
    }
    throw new Error('the plugin storage could not be read');
  }

  private learnKeys(): Promise<void> {
    return (this.shared.listing ??= this.storage
      .list()
      .then(keys => {
        for (const key of keys) this.shared.known.add(key);
        this.shared.listed = keys.length > 0;
      })
      .finally(() => void (this.shared.listing = undefined)));
  }

  private async write(key: string, value: unknown): Promise<void> {
    await this.storage.set(key, value);
    this.shared.known.add(key);
  }

  private async remove(key: string): Promise<void> {
    await this.storage.delete(key);
    this.shared.known.delete(key);
  }

  // Keeps the index in step with what is stored under a forward key; any other key is not its concern.
  private indexLink(key: string, value: unknown): void {
    const parts = LINK_KEY.exec(key);
    if (!parts) return;
    const link = value as ChatLink | null | undefined;
    if (!link) return void this.shared.links.delete(key);
    const digits = link.phone?.replace(/\D/g, '');
    this.shared.links.set(key, {
      sessionId: parts[1],
      chatId: parts[2],
      conversationId: link.conversationId,
      phoneId: link.phoneId ?? (digits ? `${digits}@c.us` : undefined),
    });
  }

  private async readLinks(): Promise<void> {
    if (!this.shared.listed) await this.learnKeys();
    // Nothing listed: a new install, or a listing that failed (see read). Asked again with the next question.
    if (!this.shared.listed) {
      if (this.shared.known.size > 0) throw new Error('the plugin storage could not be read');
      return;
    }
    // A link from before bucketing has a key of its own, and names no destination. The buckets come last, because
    // readMapped prefers them.
    for (const key of [...this.shared.known]) if (key.startsWith(this.qualified('conv:'))) this.indexLink(key, await this.read(key));
    for (const bucketKey of [...this.shared.known]) {
      if (!bucketKey.startsWith('mapb:')) continue;
      await this.bucketLock.run(bucketKey, async () => {
        for (const [key, value] of Object.entries((await this.read<MapBucket>(bucketKey)) ?? {})) this.indexLink(key, value);
      });
    }
  }

  /** The chats of this destination that `match` accepts, in whatever session. */
  async linkedChats(match: (chat: LinkedChat) => boolean): Promise<LinkedChat[]> {
    this.shared.linksRead ??= this.readLinks().then(
      () => void (this.shared.listed || (this.shared.linksRead = undefined)),
      err => {
        this.shared.linksRead = undefined;
        throw err;
      },
    );
    await this.shared.linksRead;
    const prefix = this.qualified('conv:');
    const found: LinkedChat[] = [];
    for (const [key, chat] of this.shared.links) if (match(chat) && key.startsWith(prefix)) found.push(chat);
    return found;
  }

  private qualified(key: string): string {
    return this.destination ? `${this.destination}:${key}` : key;
  }

  private fwdKey(sessionId: string, chatId: string): string {
    return this.qualified(`conv:${sessionId}:${chatId}`);
  }
  private revKey(sessionId: string, conversationId: number): string {
    return this.qualified(`wa:${sessionId}:${conversationId}`);
  }
  private legacyRevKey(conversationId: number): string {
    return this.qualified(`wa:${conversationId}`);
  }
  // The pre-0.6.0 key: ONE storage file per marker. Still read (see hasSeen) until the last of them has
  // aged out, and still pruned by pruneSeen — never written again.
  private legacySeenKey(kind: 'wa' | 'cw', id: string, scope?: string): string {
    return scope ? `seen:${scope}:${kind}:${id}` : `seen:${kind}:${id}`;
  }

  // The logical marker id, scope+kind included so every tenant and both marker kinds share ONE shard
  // pool — key count stays SEEN_SHARDS no matter how many sessions the host runs.
  private seenId(kind: 'wa' | 'cw', id: string, scope?: string): string {
    return this.qualified(scope ? `${scope}:${kind}:${id}` : `${kind}:${id}`);
  }

  // Deliberately NOT under the `seen:` prefix: pruneSeen treats every `seen:`-prefixed value without a
  // numeric `.t` as a legacy marker and ADOPTS it by overwriting it with `{ t: now }` — which would erase
  // a whole bucket every hour. `seenb:` does not match a `seen:` prefix filter, so the two never mix.
  private seenBucketKey(shard: number): string {
    return `seenb:s${shard}`;
  }

  // Chat mappings are sharded for the same reason the dedup markers are: the host (before 0.26.0) re-measures its 50 MiB
  // quota on EVERY `set` by readdir-ing the plugin's data directory and stat-ing every key, synchronously,
  // on the gateway's own event loop. This store writes THREE keys per chat (forward, session-scoped
  // reverse, unscoped reverse) and prunes none of them, because a mapping IS the link between a WhatsApp
  // chat and its Chatwoot thread and there is no safe moment to drop one. So an install that had relayed
  // 10k chats made every storage write in the whole plugin stat 30k files, and it only got worse with use.
  // Bucketing holds the key count constant while every mapping is still kept forever.
  //
  // One pool for all three families, and a bucket entry is keyed by the SAME string the standalone key
  // used, so a mapping written before bucketing is found by the same lookup (readMapped) and needs no
  // migration pass. Reuses shardOf, so the two pools share a hash and a shard count but not a key
  // namespace (`mapb:` against `seenb:`).
  private mapBucketKey(shard: number): string {
    return `mapb:s${shard}`;
  }

  // Read one mapping: its bucket first, then the standalone key an earlier version wrote. Unlike hasSeen's
  // legacy read this is not a per-message cost: any chat this version has written has a bucket entry, so
  // only a chat with no mapping at all pays the second read.
  private async readMapped<T>(key: string): Promise<T | null> {
    const { unstored } = this.shared;
    if (unstored.has(key)) return unstored.get(key) as T;
    const bucket = await this.read<MapBucket>(this.mapBucketKey(shardOf(key)));
    const hit = bucket?.[key];
    if (hit !== undefined) return hit as T;
    return this.read<T>(key);
  }

  // Writes one mapping into its bucket. A storage at its limit takes nothing new, and then the mapping is kept in memory:
  // its chat goes on in both directions, and after a restart its next message finds the conversation in Chatwoot again.
  // Returns whether it is stored. The caller holds the lock of the bucket.
  private async putMapped(bucketKey: string, bucket: MapBucket, key: string, value: unknown): Promise<boolean> {
    const { unstored } = this.shared;
    try {
      await this.write(bucketKey, { ...bucket, [key]: value });
      unstored.delete(key);
    } catch (err) {
      if (!/storage quota exceeded/i.test(err instanceof Error ? err.message : String(err))) throw err;
      unstored.set(key, value);
    }
    this.indexLink(key, value);
    return !unstored.has(key);
  }

  /** How many chats have a link, or a change of it, that the storage has no room for. */
  unstoredChats(): number {
    return [...this.shared.unstored.keys()].filter(key => LINK_KEY.test(key)).length;
  }

  /** Stores what the storage had no room for, as far as it has now. */
  async storeUnstored(): Promise<void> {
    const { unstored } = this.shared;
    for (const key of [...unstored.keys()]) {
      const bucketKey = this.mapBucketKey(shardOf(key));
      await this.bucketLock.run(bucketKey, async () => {
        if (unstored.has(key)) await this.putMapped(bucketKey, (await this.read<MapBucket>(bucketKey)) ?? {}, key, unstored.get(key));
      });
    }
  }

  /**
   * Adds the phone number to links under a privacy id that lack it: the gateway did not know it then, or a version up to
   * 0.9.31 got no second message of the chat. A message that names the contact by number does not find such a link.
   */
  async learnNumbers(sessionId: string, canonicalChatId: (sessionId: string, chatId: string) => Promise<string>): Promise<void> {
    for (const { chatId } of await this.linkedChats(c => c.sessionId === sessionId && c.chatId.endsWith('@lid') && !c.phoneId)) {
      const phoneId = await canonicalChatId(sessionId, chatId);
      if (phoneId.endsWith('@c.us')) await this.patch(sessionId, chatId, { phoneId });
    }
  }

  // Write one mapping into its bucket, then retire the standalone key it used to live under so an
  // upgraded install actually sheds those files instead of carrying their stat cost forever. The retire
  // is best-effort: the value is already durable in the bucket and readMapped consults the bucket first,
  // so a leftover can never shadow it.
  private async writeMapped(key: string, value: unknown): Promise<void> {
    const bucketKey = this.mapBucketKey(shardOf(key));
    // Serialized per bucket, exactly like markSeen and for the same reason: a bucket is a
    // read-modify-write shared across chats and every await inside it is a round-trip to the host, so two
    // chats that hash together would interleave and the later write would erase the earlier chat's
    // mapping. A lost mapping re-creates that chat's Chatwoot conversation and splits its thread. The
    // per-chat locks cannot prevent it: they are keyed by chat, and a shard is shared across chats.
    const stored = await this.bucketLock.run(bucketKey, async () =>
      this.putMapped(bucketKey, (await this.read<MapBucket>(bucketKey)) ?? {}, key, value),
    );
    if (stored) await this.remove(key).catch(() => undefined);
  }

  // Drop one mapping from its bucket AND the standalone key. Both: readMapped falls back to the
  // standalone key, so emptying only the bucket would leave an unlinked mapping still readable and the
  // 404 recovery would keep resolving the conversation it just dropped.
  //
  // `only` limits the delete to a value it accepts, read inside the bucket lock, so a caller acting on
  // an earlier read cannot drop what another caller wrote since.
  private async deleteMapped(key: string, only?: (value: unknown) => boolean): Promise<void> {
    const bucketKey = this.mapBucketKey(shardOf(key));
    const dropped = await this.bucketLock.run(bucketKey, async () => {
      const bucket = await this.read<MapBucket>(bucketKey);
      if (only && !only(this.shared.unstored.get(key) ?? bucket?.[key] ?? (await this.read(key)))) return false;
      this.shared.unstored.delete(key);
      if (bucket && key in bucket) {
        delete bucket[key];
        await this.write(bucketKey, bucket);
      }
      this.indexLink(key, null);
      return true;
    });
    if (dropped && Buffer.byteLength(key, 'utf8') <= 184) await this.remove(key);
  }

  async getByChat(sessionId: string, chatId: string): Promise<ChatLink | null> {
    const link = await this.readMapped<ChatLink>(this.fwdKey(sessionId, chatId));
    // A cached destination may become active again after another destination replaced the core row.
    if (link && this.destination) {
      const key = { sessionId, chatId, instanceId: sessionId };
      const provider = this.qualified(String(link.conversationId));
      const current = await this.mappings.get(key);
      if (current?.providerConversationId !== provider) {
        this.assertCurrent();
        try {
          await this.mappings.upsert(key, provider);
        } catch (err) {
          const row = boundAlready(err) ? await this.mappings.getByProvider(sessionId, provider) : null;
          if (!row) throw err;
          if (row.sessionId === sessionId && row.chatId === chatId) return link;
          // The conversation went to another chat meanwhile, so this chat gets one of its own.
          await this.unlinkByChatId(sessionId, chatId, link.conversationId);
          return null;
        }
      }
    }
    return link;
  }

  /**
   * The chat a conversation belongs to, or null when no chat of this destination has or had it. `conversationId` in the
   * answer is the one the chat uses now: another one when this is an earlier thread of it, none when it has no link.
   *
   * Up to 0.9.31 two sessions could share a conversation, and an agent's reply went out from both numbers or from none.
   * The first of them that asks after the update (`prefer`) keeps it; the other gets its own with its next message.
   */
  async owner(conversationId: number, prefer: string[] = []): Promise<ConversationOwner | null> {
    const chats: ConversationOwner[] = await this.linkedChats(c => c.conversationId === conversationId);
    if (chats.length === 1) return chats[0];
    return this.withConversation(conversationId, async () => {
      const key = this.legacyRevKey(conversationId);
      const legacy = await this.readMapped<LegacyRev>(key);
      const named = legacy && !('ambiguous' in legacy) ? legacy : null;
      if (!chats.length && named) chats.push(named);
      if (!chats.length) {
        for (const sessionId of prefer) {
          const chat = await this.readMapped<ConversationOwner>(this.revKey(sessionId, conversationId));
          if (chat) chats.push(chat);
        }
      }
      const chat = chats.find(c => c.sessionId === named?.sessionId) ?? chats.find(c => prefer.includes(c.sessionId)) ?? chats[0];
      if (!chat) return null;
      const { sessionId, chatId } = chat;
      if (sessionId !== named?.sessionId && prefer.includes(sessionId)) await this.writeMapped(key, { sessionId, chatId });
      return { sessionId, chatId, conversationId: (await this.readMapped<ChatLink>(this.fwdKey(sessionId, chatId)))?.conversationId };
    });
  }

  /** Whether the conversation a chat of this session is linked to is not another session's (see `owner`). */
  async keeps(sessionId: string, conversationId: number): Promise<boolean> {
    return ((await this.owner(conversationId, [sessionId]))?.sessionId ?? sessionId) === sessionId;
  }

  /** The chat of a conversation, for a delivery with or without a session scope. Null when it is another session's. */
  async getByConversation(conversationId: number, sessionId?: string): Promise<{ sessionId: string; chatId: string } | null> {
    const chat = await this.owner(conversationId, sessionId ? [sessionId] : []);
    return chat && (!sessionId || chat.sessionId === sessionId) ? { sessionId: chat.sessionId, chatId: chat.chatId } : null;
  }

  async hasLegacyConversation(conversationId: number, sessionId?: string): Promise<boolean> {
    if (!this.destination) return false;
    if (sessionId && await this.readMapped(`wa:${sessionId}:${conversationId}`)) return true;
    const legacy = await this.readMapped<LegacyRev>(`wa:${conversationId}`);
    return Boolean(legacy && ('ambiguous' in legacy || !sessionId || legacy.sessionId === sessionId));
  }

  /**
   * Whether the gateway knows that the session of `chat` is gone. Asked by claiming one of its conversations for
   * `sessionId`, which the gateway allows only then. A gateway before 0.11.0 cannot tell and always refuses. It cannot
   * be asked about a session without a conversation: asked only about sessions that do not run, this calls it gone.
   */
  async sessionGone(chat: ConversationOwner, sessionId: string): Promise<boolean> {
    const [held] = chat.conversationId === undefined ? await this.linkedChats(c => c.sessionId === chat.sessionId) : [chat];
    if (!held) return true;
    const provider = this.qualified(String(held.conversationId));
    this.assertCurrent();
    try {
      await this.mappings.upsert({ sessionId, chatId: held.chatId, instanceId: chat.sessionId }, provider);
      return true;
    } catch (err) {
      if (!boundAlready(err)) throw err;
      // Another session may have made this claim before, and it could only because the owner is gone.
      const row = await this.mappings.getByProvider(chat.sessionId, provider).catch(() => null);
      return row !== null && row.sessionId !== chat.sessionId;
    }
  }

  /** Keeps the WhatsApp number of a session, by which the session that takes the place of a deleted one is known. */
  async noteNumber(sessionId: string, number: string): Promise<void> {
    await this.bucketLock.run(NUMBERS, async () => {
      const { [sessionId]: before, ...others } = (await this.read<Record<string, string>>(NUMBERS)) ?? {};
      if (before !== number) await this.write(NUMBERS, Object.fromEntries([...Object.entries(others).slice(1 - MAX_NUMBERS), [sessionId, number]]));
    });
  }

  /** The other sessions that have or had the number of this one, the newest last. */
  async sameNumber(sessionId: string): Promise<string[]> {
    const numbers = (await this.read<Record<string, string>>(NUMBERS)) ?? {};
    return Object.keys(numbers).filter(s => s !== sessionId && numbers[s] === numbers[sessionId]);
  }

  // The reverse keys of one conversation change one after the other.
  private withConversation<T>(conversationId: number, work: () => Promise<T>): Promise<T> {
    return this.bucketLock.run(`reverse:${this.legacyRevKey(conversationId)}`, work);
  }

  /**
   * Links a chat to a conversation. Returns the link as it stands, which is that of the contact's other id when it had
   * the conversation first, or null when the conversation is another chat's: of this session, or of another one that
   * still exists. A conversation of a session that is gone changes hands.
   */
  async link(sessionId: string, chatId: string, instanceId: string, link: ChatLink): Promise<StoredLink | null> {
    this.assertCurrent();
    const { conversationId } = link;
    return this.withConversation(conversationId, async () => {
      for (const chat of await this.linkedChats(c => c.conversationId === conversationId)) {
        if (chat.sessionId === sessionId) {
          if (chat.chatId === chatId) continue;
          const other = sameContact(chat, { chatId, phoneId: link.phoneId }) && (await this.getByChat(sessionId, chat.chatId));
          return other ? { key: chat.chatId, link: other } : null;
        }
        if (!(await this.sessionGone(chat, sessionId))) return null;
        await this.unlinkByChatId(chat.sessionId, chat.chatId, conversationId);
        await this.deleteMapped(this.revKey(chat.sessionId, conversationId));
        link = { ...link, backfillDone: true }; // the thread has its history, an import would repeat it
      }
      // Mirror into the core mapping table FIRST so a ConversationMappingConflict or inactive-session
      // rejection fails cleanly before touching any reverse-lookup keys in plugin storage.
      const provider = this.qualified(String(conversationId));
      let key = chatId;
      try {
        await this.mappings.upsert({ sessionId, chatId, instanceId }, provider);
      } catch (err) {
        // The table has it under the contact's other id, whose link here is gone.
        const row = boundAlready(err) ? await this.mappings.getByProvider(instanceId, provider) : null;
        if (row?.sessionId !== sessionId) throw err;
        if (!sameContact(row, { chatId, phoneId: link.phoneId })) return null;
        key = row.chatId;
      }
      this.assertCurrent();
      // Ordering is the durability contract, not a style choice: the FORWARD key is written LAST, as the
      // commit marker for the whole link.
      //
      // It is the key a relay looks for first, so writing it first (as this did) meant a worker restart, or a
      // storage quota rejection, between the two writes left a chat that looked linked but had no reverse
      // entry. Inbound kept relaying and every agent reply for that chat was dropped, forever, because nothing
      // re-links a chat whose forward key is present. Written last, the same interruption simply leaves the
      // chat unlinked, and the next inbound message resolves the SAME contact and the SAME open conversation
      // from Chatwoot before creating anything, so the retry is idempotent and costs no duplicate. A reverse
      // entry with no forward key is inert until then, and points at the chat it always did.
      const rev = { sessionId, chatId: key };
      await this.writeMapped(this.revKey(sessionId, conversationId), rev); // tenant-scoped lookup
      await this.writeMapped(this.legacyRevKey(conversationId), rev); // for a delivery without a session scope
      await this.writeMapped(this.fwdKey(sessionId, key), link); // commit marker, see above
      return { key, link };
    });
  }

  // The read, the merge and the write share the bucket lock. Callers hold different chat locks for one
  // document (an inbound under the raw chat id, a handover webhook under the mapping's own key), so a
  // merge computed outside it dropped the other caller's fields, or wrote back a link that was unlinked
  // in between. `conversationId` limits the patch to a link that still points at that conversation.
  async patch(sessionId: string, chatId: string, patch: Partial<ChatLink>, conversationId?: number): Promise<void> {
    this.assertCurrent();
    const key = this.fwdKey(sessionId, chatId);
    const bucketKey = this.mapBucketKey(shardOf(key));
    const stored = await this.bucketLock.run(bucketKey, async () => {
      const bucket = (await this.read<MapBucket>(bucketKey)) ?? {};
      const existing = (this.shared.unstored.get(key) ?? bucket[key] ?? (await this.read<ChatLink>(key))) as ChatLink | null | undefined;
      if (!existing || (conversationId !== undefined && existing.conversationId !== conversationId)) return false;
      return this.putMapped(bucketKey, bucket, key, { ...existing, ...patch });
    });
    // Retire the standalone key an earlier version wrote, as writeMapped does.
    if (stored) await this.remove(key).catch(() => undefined);
  }

  // Idempotency markers, split so the caller controls WHEN the mark lands (outbound marks only AFTER a
  // successful send, so a transient failure retries instead of silently dropping the reply). `scope`
  // isolates a tenant's markers; both sides of a given `kind` must pass the same scope.
  async hasSeen(kind: 'wa' | 'cw', id: string, scope?: string): Promise<boolean> {
    const logicalId = this.seenId(kind, id, scope);
    if (this.shared.unstoredMarkers.has(logicalId)) return true;
    const bucket = await this.read<SeenBucket>(this.seenBucketKey(shardOf(logicalId)));
    if (bucket && bucket[logicalId] !== undefined) return true;
    // Upgrade path: a marker written by <=0.5.7 lives in its own key. Missing it would re-post an inbound
    // message on WhatsApp re-delivery and — worse, via the 'cw' marker — send a Chatwoot reply to the
    // recipient a SECOND time.
    //
    // There is deliberately no "no legacy keys left, stop looking" flag. The only way to decide that is a
    // storage listing, and up to OpenWA 0.41.3 a failed one is indistinguishable from a genuinely empty
    // one. A flag built on that retires permanently on one transient failure, and the
    // failure it causes is a duplicate message the CUSTOMER sees. The price of not having it is one extra
    // read per not-yet-seen message, against the 43k stat calls per write this release removed.
    // Legacy per-message `seen:` keys predate destination qualification (<=0.5.7). A destination-scoped
    // store never wrote those keys and must not spend an extra storage read looking for a prefixed key
    // that cannot exist.
    if (this.destination) return false;
    return Boolean(await this.read(this.legacySeenKey(kind, id, scope)));
  }

  async markSeen(kind: 'wa' | 'cw', id: string, scope?: string, nowMs: number = Date.now()): Promise<void> {
    const logicalId = this.seenId(kind, id, scope);
    const key = this.seenBucketKey(shardOf(logicalId));
    // Serialized per bucket: see bucketLock. Every await between the read and the write is an IPC
    // round-trip to the host, so the window is wide, not theoretical.
    await this.bucketLock.run(key, async () => {
      const bucket = (await this.read<SeenBucket>(key)) ?? {};
      // Age the bucket out on write and keep its newest SEEN_MAX_PER_SHARD markers, so growth is bounded
      // without a global scan, by count as well as by time. A bucket that stops receiving writes is aged out
      // by pruneSeen's hourly sweep instead: its ids are WhatsApp message ids, which on whatsapp-web.js
      // carry a phone number.
      const next: SeenBucket = { [logicalId]: nowMs };
      const kept = Object.entries(bucket)
        .filter(([k, t]) => k !== logicalId && nowMs - t <= SEEN_TTL_MS)
        .sort((a, b) => b[1] - a[1])
        .slice(0, SEEN_MAX_PER_SHARD - 1);
      for (const [k, t] of kept) next[k] = t;
      await this.write(key, next);
    }).catch(err => {
      // Then it is kept in memory. Without it a reply goes out again each time Chatwoot announces a change of it.
      const { unstoredMarkers } = this.shared;
      unstoredMarkers.add(logicalId);
      if (unstoredMarkers.size > MAX_UNSTORED_MARKERS) unstoredMarkers.delete(unstoredMarkers.values().next().value!);
      throw err;
    });
  }

  // Expire the sharded `seenb:` buckets nobody writes to any more, then drain the pre-0.6.0 per-message
  // `seen:` markers. Since 0.6.0 nothing writes those, so that part only empties the leftovers from an
  // upgraded install, and clearing the last one retires hasSeen's legacy read.
  // Streams keys one at a time (matching the drain's OOM-safe discipline). A pre-0.5.2 marker stored as a
  // bare `1` has no timestamp: it is ADOPTED (stamped with the current time) rather than deleted, so it can
  // never re-post a duplicate and ages out one TTL from here. Touches only `seen:`-prefixed keys — the
  // list() prefix is filtered defensively (a fake ignoring the arg would otherwise return every key), and
  // `seenb:` buckets do not match that prefix, which is exactly why they use a different one.
  async pruneSeen(nowMs: number, ttlMs: number): Promise<{ pruned: number; adopted: number }> {
    let pruned = 0;
    let adopted = 0;
    for (const key of (await this.storage.list('seenb:')).filter(k => k.startsWith('seenb:'))) {
      // Under markSeen's own lock for that bucket, so a marker written meanwhile is never lost.
      await this.bucketLock.run(key, async () => {
        const bucket = await this.storage.get<SeenBucket>(key);
        if (!bucket) return; // gone, or unreadable: the next pass has another try
        const kept = Object.entries(bucket).filter(([, t]) => nowMs - t <= ttlMs);
        const expired = Object.keys(bucket).length - kept.length;
        if (expired === 0) return;
        pruned += expired;
        if (kept.length) await this.write(key, Object.fromEntries(kept));
        else await this.remove(key);
      });
    }
    const keys = (await this.storage.list('seen:')).filter(k => k.startsWith('seen:'));
    for (const key of keys) {
      const v = await this.storage.get<unknown>(key);
      if (v == null) continue; // vanished since the scan — nothing to do
      const t =
        typeof v === 'object' && v !== null && typeof (v as { t?: unknown }).t === 'number'
          ? (v as { t: number }).t
          : undefined;
      if (t === undefined) {
        await this.storage.set(key, { t: nowMs }); // legacy/malformed marker → adopt
        adopted++;
      } else if (nowMs - t > ttlMs) {
        await this.remove(key);
        pruned++;
      }
    }
    return { pruned, adopted };
  }

  // Durable run-once marker for the one-time bulk history sweep, per WA session.
  async isBulkBackfilled(sessionId: string): Promise<boolean> {
    return Boolean(await this.read(boundStorageKey(this.qualified(`backfill:all:${sessionId}`))));
  }
  async setBulkBackfilled(sessionId: string): Promise<void> {
    await this.write(boundStorageKey(this.qualified(`backfill:all:${sessionId}`)), 1);
  }

  // ---- Retry queue (durable, over ctx.storage) ----------------------------------------------------
  // Individual keys `retry:<sessionId>:<msgId>`, one per message, so concurrent enqueues never
  // read-modify-write a shared array. The list is filtered by the `retry:` prefix defensively (the host
  // list(prefix) already narrows, but a fake that ignores the arg would otherwise leak other keys).

  private retryKey(sessionId: string, id: string): string {
    return boundStorageKey(`retry:${this.qualified(`${sessionId}:${id}`)}`);
  }

  private keyOf({ sessionId, chatId, enqueuedAt, msg }: NewRetry): string {
    return this.retryKey(sessionId, msg.id || `${chatId}:${enqueuedAt}:${randomBytes(4).toString('hex')}`);
  }

  /** Whether a message is on its way to Chatwoot, or waits for it. */
  isQueued(sessionId: string, msgId: string): boolean {
    return this.shared.queue.has(this.retryKey(sessionId, msgId));
  }

  private async storeRetry(key: string, { msg, ...entry }: NewRetry, live: boolean): Promise<void> {
    const queued = { attempts: 0, ...entry, ...(this.destination ? { destination: this.destination } : {}) };
    this.shared.queue.set(key, { ...queued, key, live, failures: 0 });
    try {
      await this.storage.set(key, { ...queued, msg } satisfies RetryEntry);
    } catch (err) {
      this.shared.queue.delete(key);
      throw err;
    }
  }

  /** Takes in the messages an earlier run left. Cheap once it has: it reads only what this worker did not store. */
  async syncRetries(): Promise<void> {
    const { queue, startedAt } = this.shared;
    for (const key of await this.retryKeys()) {
      if (queue.has(key)) continue;
      const e = await this.storage.get<RetryEntry>(key);
      if (!e || queue.has(key)) continue;
      const { sessionId, chatId, destination, attempts, enqueuedAt } = e;
      // Newer than this worker, so another node of the gateway stored it, and is relaying it at this moment.
      if (enqueuedAt > startedAt + 1000 && Date.now() - enqueuedAt < 60_000) continue;
      queue.set(key, { key, sessionId, chatId, destination, attempts, enqueuedAt, live: false, failures: 0 });
    }
  }

  /** The messages that wait for another try, oldest first. */
  waitingRetries(): QueuedMessage[] {
    return [...this.shared.queue.values()].filter(e => !e.live).sort((a, b) => a.enqueuedAt - b.enqueuedAt);
  }

  /**
   * Stores a message as its relay starts, so a stop of the plugin cannot lose it. Resolves to its key, or to null when
   * it is stored already, the queue has no room, or the storage refuses it. Never rejects: the relay goes on anyway.
   */
  async holdRetry(entry: NewRetry, maxPending: number): Promise<string | null> {
    this.shared.queueRead ??= this.syncRetries().catch(() => void (this.shared.queueRead = undefined));
    await this.shared.queueRead;
    const key = this.keyOf(entry);
    if (this.shared.queue.has(key) || this.shared.queue.size >= maxPending) return null;
    return this.storeRetry(key, entry, true).then(() => key, () => null);
  }

  /** Leaves a message its relay did not get through to the queue. */
  releaseRetry(key: string): void {
    const e = this.shared.queue.get(key);
    if (e) e.live = false;
  }

  private async retryKeys(): Promise<string[]> {
    return (await this.storage.list('retry:')).filter(k => k.startsWith('retry:'));
  }

  private async readRetries(keys: string[]): Promise<Array<RetryEntry & { key: string }>> {
    const out: Array<RetryEntry & { key: string }> = [];
    for (const key of keys) {
      const e = await this.storage.get<RetryEntry>(key);
      if (e) out.push({ ...e, key });
    }
    return out;
  }

  // Enqueue a failed relay. No-op if this message id is already queued (never resets its attempt
  // count). Evict the oldest waiting entries as needed to keep `maxPending`, including an older oversized queue,
  // and return how many were dropped so the caller can log the loss.
  async enqueueRetry(entry: NewRetry, maxPending: number): Promise<number> {
    return this.bucketLock.run('retry-queue', async () => {
      const { queue } = this.shared;
      await this.syncRetries().catch(() => undefined); // a listing that fails is no reason to lose the message
      const key = this.keyOf(entry);
      if (queue.has(key)) return 0;
      const oldest = this.waitingRetries().slice(0, Math.max(0, queue.size - maxPending + 1));
      const evicted = await this.readRetries(oldest.map(e => e.key));
      // Persist the new message before eviction, so a rejected write preserves all pending messages.
      await this.storeRetry(key, entry, false);
      try {
        for (const old of evicted) await this.storage.delete(old.key);
      } catch (err) {
        for (const { key: oldKey, ...old } of evicted) await this.storage.set(oldKey, old);
        await this.storage.delete(key);
        queue.delete(key);
        throw err;
      }
      for (const old of evicted) queue.delete(old.key);
      return evicted.length;
    });
  }

  // Delete every queued message older than maxAgeMs, whatever its session. The drain applies the same limit,
  // but it only runs once a session has dispatched since enable; this keeps an idle plugin from holding a
  // message's content longer. Returns how many were deleted.
  async expireRetries(nowMs: number, maxAgeMs: number): Promise<number> {
    return this.bucketLock.run('retry-queue', async () => {
      let expired = 0;
      for (const key of await this.retryKeys()) {
        const e = await this.storage.get<RetryEntry>(key);
        if (e && !(nowMs - e.enqueuedAt <= maxAgeMs)) {
          await this.storage.delete(key);
          this.shared.queue.delete(key);
          expired++;
        }
      }
      return expired;
    });
  }

  async listRetries(): Promise<Array<RetryEntry & { key: string }>> {
    return this.readRetries(await this.retryKeys());
  }

  // One entry at a time, so a saturated queue of media messages is never all resident in memory at once.
  async getRetry(key: string): Promise<(RetryEntry & { key: string }) | null> {
    const e = await this.storage.get<RetryEntry>(key);
    if (!e) this.shared.queue.delete(key);
    return e ? { ...e, key } : null;
  }

  async bumpRetryAttempts(key: string, attempts: number): Promise<void> {
    await this.bucketLock.run('retry-queue', async () => {
      const queued = this.shared.queue.get(key);
      if (queued) {
        queued.attempts = attempts;
        queued.failures++;
      }
      const e = await this.storage.get<RetryEntry>(key);
      if (e && e.attempts !== attempts) await this.storage.set(key, { ...e, attempts });
    });
  }

  async deleteRetry(key: string): Promise<void> {
    await this.bucketLock.run('retry-queue', () => this.storage.delete(key));
    this.shared.queue.delete(key);
  }

  /** How many messages wait for another try. */
  async countRetries(): Promise<number> {
    await this.syncRetries();
    return this.waitingRetries().length;
  }

  // `conversationId` limits the unlink to a link that still points at that conversation: a 404 recovery
  // unlinks on what it read before its request, and by then another recovery may have relinked the chat.
  async unlinkByChatId(sessionId: string, chatId: string, conversationId?: number) {
    await this.deleteMapped(
      this.fwdKey(sessionId, chatId),
      conversationId === undefined ? undefined : link => (link as ChatLink | null)?.conversationId === conversationId,
    );
  }

  async unlinkByConversationId(sessionId: string, conversationId: number) {
    await this.deleteMapped(this.revKey(sessionId, conversationId));
    // Only if it is ours. Deleting it unconditionally removed another tenant's fallback along with
    // our own, silently dropping their agent replies until their next inbound message rebuilt it.
    await this.withConversation(conversationId, async () => {
      const legacyKey = this.legacyRevKey(conversationId);
      const legacy = await this.readMapped<LegacyRev>(legacyKey);
      if (legacy && !('ambiguous' in legacy) && legacy.sessionId === sessionId) await this.deleteMapped(legacyKey);
    });
  }
}
