import { randomBytes } from 'node:crypto';
import type { PluginStorage, PluginMappingsCapability, IncomingMessage } from '../types/openwa';
import { KeyedAsyncLock } from './chat-lock.ts';
import { boundStorageKey } from './storage-key.ts';

// A failed inbound relay held for retry. The full message (incl. media) is stored so the retry re-posts
// it faithfully. `enqueuedAt` is a wall-clock ms used only to pick the oldest entry to drop on overflow.
export interface RetryEntry {
  destination?: string;
  sessionId: string;
  chatId: string;
  msg: IncomingMessage;
  attempts: number;
  enqueuedAt: number;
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
}

// Single-document-per-chat mapping over ctx.storage, mirrored into the core ctx.mappings row so the
// session+chat handover gate and handover.set can resolve this chat. `ctx.storage` is plugin-GLOBAL
// (shared across every session/instance), and Chatwoot conversation + message ids are per-account
// autoincrement, so anything keyed by id alone collides across tenants. The reverse map and dedup markers
// are therefore scoped by the WA sessionId (the one identity both the inbound hook and the outbound
// ingress delivery share). An UNSCOPED reverse key is kept for deliveries that arrive without a session
// scope and for rows written before scoping existed. It is claimed only while unclaimed: once a second
// session links the same conversation id it is marked ambiguous, because whichever session wrote it last
// would otherwise receive the other one's agent replies. Single-tenant hosts are unaffected.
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

/** The unscoped reverse mapping: a session's chat, or a marker that two sessions claim this id. */
type LegacyRev = { sessionId: string; chatId: string } | { ambiguous: true };

export function destinationIdentity(config: { baseUrl: string; accountId: number; inboxId: number }): string {
  return JSON.stringify([new URL(config.baseUrl).origin, config.accountId, config.inboxId]);
}

export class MappingStore {

  // Serializes the read-modify-write inside markSeen, per bucket. A bucket holds many markers, so two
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
    private readonly bucketLock = new KeyedAsyncLock(),
    private readonly assertCurrent: () => void = () => {},
  ) {}

  forDestination(config: { baseUrl: string; accountId: number; inboxId: number }, assertCurrent?: () => void): MappingStore {
    return new MappingStore(this.storage, this.mappings, destinationIdentity(config), this.bucketLock, assertCurrent);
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
    const bucket = await this.storage.get<MapBucket>(this.mapBucketKey(shardOf(key)));
    const hit = bucket?.[key];
    if (hit !== undefined) return hit as T;
    return this.storage.get<T>(key);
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
    await this.bucketLock.run(bucketKey, async () => {
      const bucket = (await this.storage.get<MapBucket>(bucketKey)) ?? {};
      bucket[key] = value;
      await this.storage.set(bucketKey, bucket);
    });
    await this.storage.delete(key).catch(() => undefined);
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
      const bucket = await this.storage.get<MapBucket>(bucketKey);
      if (only && !only(bucket?.[key] ?? (await this.storage.get(key)))) return false;
      if (!bucket || !(key in bucket)) return true;
      delete bucket[key];
      await this.storage.set(bucketKey, bucket);
      return true;
    });
    if (dropped && Buffer.byteLength(key, 'utf8') <= 184) await this.storage.delete(key);
  }

  async getByChat(sessionId: string, chatId: string): Promise<ChatLink | null> {
    const link = await this.readMapped<ChatLink>(this.fwdKey(sessionId, chatId));
    // A cached destination may become active again after another destination replaced the core row.
    if (link && this.destination) {
      const key = { sessionId, chatId, instanceId: sessionId };
      const current = await this.mappings.get(key);
      if (current?.providerConversationId !== this.qualified(String(link.conversationId))) {
        this.assertCurrent();
        await this.mappings.upsert(key, this.qualified(String(link.conversationId)));
      }
    }
    return link;
  }

  // Resolve the WA chat for a Chatwoot conversation. With a `sessionId` (a delivery that carries its
  // session scope), the tenant-scoped key wins — isolating two accounts that share a conversation id.
  // Without one, fall back to the unscoped key (single-tenant / pre-scope data), same as before.
  async getByConversation(
    conversationId: number,
    sessionId?: string,
  ): Promise<{ sessionId: string; chatId: string } | null> {
    if (sessionId) {
      const scoped = await this.readMapped<{ sessionId: string; chatId: string }>(this.revKey(sessionId, conversationId));
      if (scoped) return scoped;
    }
    const legacy = await this.readMapped<LegacyRev>(this.legacyRevKey(conversationId));
    // Marked once a second session claimed the same conversation id. A scope-less delivery carries
    // nothing that says which tenant it belongs to, so there is no right answer to pick here.
    if (!legacy || 'ambiguous' in legacy || (sessionId && legacy.sessionId !== sessionId)) return null;
    return legacy;
  }

  async hasLegacyConversation(conversationId: number, sessionId?: string): Promise<boolean> {
    if (!this.destination) return false;
    if (sessionId && await this.readMapped(`wa:${sessionId}:${conversationId}`)) return true;
    const legacy = await this.readMapped<LegacyRev>(`wa:${conversationId}`);
    return Boolean(legacy && ('ambiguous' in legacy || !sessionId || legacy.sessionId === sessionId));
  }

  // Ordering is the durability contract, not a style choice: the FORWARD key is written LAST, as the
  // commit marker for the whole link.
  //
  // It is the key `ensureConversation` short-circuits on, so writing it first (as this did) meant a
  // worker restart, or a storage quota rejection, between the two writes left a chat that looked
  // linked but had no reverse entry. Inbound kept relaying, `getByConversation` kept returning null,
  // and every agent reply for that chat was dropped, forever, because nothing re-links a chat whose
  // forward key is present. Written last, the same interruption simply leaves the chat unlinked, and
  // the next inbound message re-runs `ensureConversation`, which resolves the SAME contact and the
  // SAME open conversation from Chatwoot before creating anything, so the retry is idempotent and
  // costs no duplicate. A reverse entry with no forward key is inert until then, and points at the
  // chat it always did.
  async link(sessionId: string, chatId: string, instanceId: string, link: ChatLink): Promise<void> {
    this.assertCurrent();
    // Mirror into the core mapping table FIRST so a ConversationMappingConflict or inactive-session
    // rejection fails cleanly before touching any reverse-lookup keys in plugin storage.
    await this.mappings.upsert({ sessionId, chatId, instanceId }, this.qualified(String(link.conversationId)));
    this.assertCurrent();
    const rev = { sessionId, chatId };
    await this.writeMapped(this.revKey(sessionId, link.conversationId), rev); // tenant-scoped lookup
    // The unscoped key exists only so mappings written before scoping keep resolving. A Chatwoot
    // conversation id is unique per ACCOUNT, not per gateway, so two relayed accounts collide on it as
    // a matter of course — and whoever linked last used to win the key. Claim it only while it is
    // unclaimed, and mark it unusable once a second session claims the same id.
    const legacyKey = this.legacyRevKey(link.conversationId);
    await this.bucketLock.run(`reverse:${legacyKey}`, async () => {
      const legacy = await this.readMapped<LegacyRev>(legacyKey);
      if (!legacy) await this.writeMapped(legacyKey, rev);
      else if (!('ambiguous' in legacy) && (legacy.sessionId !== sessionId || legacy.chatId !== chatId)) {
        await this.writeMapped(legacyKey, { ambiguous: true });
      }
    });
    await this.writeMapped(this.fwdKey(sessionId, chatId), link); // commit marker, see above
  }

  // The read, the merge and the write share the bucket lock. Callers hold different chat locks for one
  // document (an inbound under the raw chat id, a handover webhook under the mapping's own key), so a
  // merge computed outside it dropped the other caller's fields, or wrote back a link that was unlinked
  // in between. `conversationId` limits the patch to a link that still points at that conversation.
  async patch(sessionId: string, chatId: string, patch: Partial<ChatLink>, conversationId?: number): Promise<void> {
    this.assertCurrent();
    const key = this.fwdKey(sessionId, chatId);
    const bucketKey = this.mapBucketKey(shardOf(key));
    const wrote = await this.bucketLock.run(bucketKey, async () => {
      const bucket = (await this.storage.get<MapBucket>(bucketKey)) ?? {};
      const existing = (bucket[key] ?? (await this.storage.get<ChatLink>(key))) as ChatLink | null | undefined;
      if (!existing || (conversationId !== undefined && existing.conversationId !== conversationId)) return false;
      bucket[key] = { ...existing, ...patch };
      await this.storage.set(bucketKey, bucket);
      return true;
    });
    // Retire the standalone key an earlier version wrote, as writeMapped does.
    if (wrote) await this.storage.delete(key).catch(() => undefined);
  }

  // Idempotency markers, split so the caller controls WHEN the mark lands (outbound marks only AFTER a
  // successful send, so a transient failure retries instead of silently dropping the reply). `scope`
  // isolates a tenant's markers; both sides of a given `kind` must pass the same scope.
  async hasSeen(kind: 'wa' | 'cw', id: string, scope?: string): Promise<boolean> {
    const logicalId = this.seenId(kind, id, scope);
    const bucket = await this.storage.get<SeenBucket>(this.seenBucketKey(shardOf(logicalId)));
    if (bucket && bucket[logicalId] !== undefined) return true;
    // Upgrade path: a marker written by <=0.5.7 lives in its own key. Missing it would re-post an inbound
    // message on WhatsApp re-delivery and — worse, via the 'cw' marker — send a Chatwoot reply to the
    // recipient a SECOND time.
    //
    // There is deliberately no "no legacy keys left, stop looking" flag. The only way to decide that is a
    // storage listing, and the host's list() swallows its own errors and resolves [] — indistinguishable
    // from genuinely empty. A flag built on that retires permanently on one transient failure, and the
    // failure it causes is a duplicate message the CUSTOMER sees. The price of not having it is one extra
    // read per not-yet-seen message, against the 43k stat calls per write this release removed.
    // Legacy per-message `seen:` keys predate destination qualification (<=0.5.7). A destination-scoped
    // store never wrote those keys and must not spend an extra storage read looking for a prefixed key
    // that cannot exist.
    if (this.destination) return false;
    return Boolean(await this.storage.get(this.legacySeenKey(kind, id, scope)));
  }

  async markSeen(kind: 'wa' | 'cw', id: string, scope?: string, nowMs: number = Date.now()): Promise<void> {
    const logicalId = this.seenId(kind, id, scope);
    const key = this.seenBucketKey(shardOf(logicalId));
    // Serialized per bucket: see bucketLock. Every await between the read and the write is an IPC
    // round-trip to the host, so the window is wide, not theoretical.
    await this.bucketLock.run(key, async () => {
      const bucket = (await this.storage.get<SeenBucket>(key)) ?? {};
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
      await this.storage.set(key, next);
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
        if (!bucket) return;
        const kept = Object.entries(bucket).filter(([, t]) => nowMs - t <= ttlMs);
        const expired = Object.keys(bucket).length - kept.length;
        if (expired === 0) return;
        pruned += expired;
        if (kept.length) await this.storage.set(key, Object.fromEntries(kept));
        else await this.storage.delete(key);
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
        await this.storage.delete(key);
        pruned++;
      }
    }
    return { pruned, adopted };
  }

  // Durable run-once marker for the one-time bulk history sweep, per WA session.
  async isBulkBackfilled(sessionId: string): Promise<boolean> {
    return Boolean(await this.storage.get(boundStorageKey(this.qualified(`backfill:all:${sessionId}`))));
  }
  async setBulkBackfilled(sessionId: string): Promise<void> {
    await this.storage.set(boundStorageKey(this.qualified(`backfill:all:${sessionId}`)), 1);
  }

  // ---- Inbound retry queue (durable, over ctx.storage) --------------------------------------------
  // Individual keys `retry:<sessionId>:<msgId>` — one per failed relay — so concurrent enqueues never
  // read-modify-write a shared array. The list is filtered by the `retry:` prefix defensively (the host
  // list(prefix) already narrows, but a fake that ignores the arg would otherwise leak other keys).

  private retryKey(sessionId: string, msgId: string): string {
    return boundStorageKey(`retry:${this.qualified(`${sessionId}:${msgId}`)}`);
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

  // Enqueue a failed inbound relay. No-op if this message id is already queued (never resets its attempt
  // count). Evict the oldest entries as needed to keep `maxPending`, including an older oversized queue,
  // and return how many were dropped so the caller can log the loss. `attempts` starts at 0.
  async enqueueRetry(entry: Omit<RetryEntry, 'attempts'>, maxPending: number): Promise<number> {
    return this.bucketLock.run('retry-queue', async () => {
      const retryId = entry.msg.id || `${entry.chatId}:${entry.enqueuedAt}:${randomBytes(4).toString('hex')}`;
      const key = this.retryKey(entry.sessionId, retryId);
      if (entry.msg.id && await this.storage.get(key)) return 0;
      const keys = await this.retryKeys();
      const evicted = keys.length < maxPending ? [] : (await this.readRetries(keys))
        .sort((a, b) => a.enqueuedAt - b.enqueuedAt)
        .slice(0, keys.length - maxPending + 1);
      // Persist the new message before eviction, so a rejected write preserves all pending messages.
      await this.storage.set(key, { ...entry, ...(this.destination ? { destination: this.destination } : {}), attempts: 0 } satisfies RetryEntry);
      try {
        for (const old of evicted) await this.storage.delete(old.key);
      } catch (err) {
        for (const { key: oldKey, ...old } of evicted) await this.storage.set(oldKey, old);
        await this.storage.delete(key);
        throw err;
      }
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
          expired++;
        }
      }
      return expired;
    });
  }

  async listRetries(): Promise<Array<RetryEntry & { key: string }>> {
    return this.readRetries(await this.retryKeys());
  }

  // Streaming primitives for the drain: list keys (a directory scan, no value loads), then fetch one
  // entry at a time — so a saturated queue of media messages is never all resident in memory at once.
  listRetryKeys(): Promise<string[]> {
    return this.retryKeys();
  }

  async getRetry(key: string): Promise<(RetryEntry & { key: string }) | null> {
    const e = await this.storage.get<RetryEntry>(key);
    return e ? { ...e, key } : null;
  }

  async bumpRetryAttempts(key: string, attempts: number): Promise<void> {
    await this.bucketLock.run('retry-queue', async () => {
      const e = await this.storage.get<RetryEntry>(key);
      if (e) await this.storage.set(key, { ...e, attempts });
    });
  }

  async deleteRetry(key: string): Promise<void> {
    await this.bucketLock.run('retry-queue', () => this.storage.delete(key));
  }

  // Count by key only — never load the (media-bearing) values, so a large backlog can't spike memory.
  async countRetries(): Promise<number> {
    return (await this.retryKeys()).length;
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
    const legacyKey = this.legacyRevKey(conversationId);
    await this.bucketLock.run(`reverse:${legacyKey}`, async () => {
      const legacy = await this.readMapped<LegacyRev>(legacyKey);
      if (legacy && !('ambiguous' in legacy) && legacy.sessionId === sessionId) await this.deleteMapped(legacyKey);
    });
  }
}
