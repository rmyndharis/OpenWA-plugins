import { randomUUID } from 'node:crypto';
import type { IncomingMessage, PluginEngineReadCapability, PluginHandoverCapability } from '../types/openwa';
import { isWhatsAppId, OWN_POST_PREFIX } from './filters.ts';
import type { ChatwootClient, RequestError } from './chatwoot-client.ts';
import type { MappingStore, ChatLink, StoredLink } from './mapping-store.ts';
import type { KeyedAsyncLock } from './chat-lock.ts';

// Shared dependency bag for the inbound relay and the history backfill. Both render messages into
// Chatwoot and resolve conversations the same way; keeping the primitives here (a leaf module) lets
// `inbound.ts` and `backfill.ts` share them without an import cycle.
export interface InboundDeps {
  lock: KeyedAsyncLock;
  client: ChatwootClient;
  store: MappingStore;
  engine: PluginEngineReadCapability;
  handover: PluginHandoverCapability;
  instanceId: string;
  relayGroups: boolean;
  relayMedia: boolean;
  relayOwnMessages: boolean;
  backfillLimit: number;
  backfillAllOnce: boolean;
  log: (m: string, e?: unknown) => void;
  // Called when a message could not be relayed AND could not be queued for retry, i.e. it is
  // lost. The only way this failure reaches an operator: the retry queue can't count an entry it never
  // managed to store, so healthCheck would otherwise report green while dropping messages.
  onInboundLost: (err: unknown) => void;
  // Called on every failed relay, before the message is queued for retry. The error text is the single
  // most useful thing an operator can be told (it names the request and the status Chatwoot answered with), and
  // `log` only reaches the host's stdout; healthCheck is the one channel the dashboard renders.
  onRelayError: (err: unknown) => void;
  // Called once when a chat's history import has burned MAX_BACKFILL_ATTEMPTS. Mirrors onInboundLost:
  // the durable per-chat counter stops the retries, this makes the give-up visible on healthCheck.
  onBackfillExhausted: (chatId: string) => void;
  /** Called when the history of a chat is complete, which it can still become after it was given up. */
  onBackfillDone: (chatId: string) => void;
  /** When a failed import may be tried again, by its conversation, and whether Chatwoot took no new message then either. */
  importPauses: Map<string, { until: number; stuck: boolean }>;
  /** The bulk sweeps of this run: what the tries of each chat count for, and when the next pass may start. */
  sweeps: Map<string, { tries: Map<string, number>; nextAt: number }>;
}

type HandoverDeps = Pick<InboundDeps, 'lock' | 'store' | 'handover' | 'instanceId' | 'log'>;

export function historyScope(sessionId: string, conversationId: number): string {
  return JSON.stringify([sessionId, conversationId]);
}

/**
 * Runs `work` with a chat locked under both ids its contact can have. The lid always comes first, so two callers
 * never wait for each other. `canonical` is null when the gateway could not say. `prefix` names a second lock of the
 * chat, for work that may run beside the relay of its messages.
 */
export function lockChat<T>(
  deps: Pick<InboundDeps, 'lock' | 'engine'>,
  sessionId: string,
  chatId: string,
  work: (canonical: string | null) => Promise<T>,
  prefix = '',
): Promise<T> {
  return deps.lock.run(`${sessionId}:${prefix}${chatId}`, async () => {
    const canonical = await deps.engine.canonicalChatId(sessionId, chatId).catch(() => null);
    return canonical && canonical !== chatId
      ? deps.lock.run(`${sessionId}:${prefix}${canonical}`, () => work(canonical))
      : work(canonical);
  });
}

// On whatsapp-web.js the body of a location without a text is its map as a base64 JPEG, and up to OpenWA 0.42.0 that of
// an order or product can be its picture: one unbroken run of base64, never something a person typed.
const IMAGE_DATA = /^(?:\/9j\/|iVBORw0KGgo)\S*$|^[A-Za-z0-9+/]{200,}={0,2}$/;

// The start of a base64 JPEG or PNG, and nothing after it that is not base64.
const PICTURE = /^(?:\/9j\/|iVBORw0KGgo)[\w+/]*=*$/;

// A catalog order or a shared product card: a marker line an agent can tell apart from typed text, then the
// text the message carried. Never the order token, a single-order credential. Undefined for every other
// message, and on hosts below 0.23.5, which set neither block. Without its block (no id) the text relays
// as before, but a body that is only image data becomes the type marker.
function commerceText(msg: IncomingMessage): string | undefined {
  if (msg.type !== 'order' && msg.type !== 'product') return undefined;
  const text = msg.body?.trim();
  const body = text && !IMAGE_DATA.test(text) ? text : undefined;
  if (msg.type === 'order' && msg.order) {
    return [`🛒 Order ${msg.order.orderId}`, body].filter(Boolean).join('\n');
  }
  if (msg.type === 'product' && msg.product) {
    const { productId, title } = msg.product;
    const line = title ? `🛍️ ${title} (product ${productId})` : `🛍️ Product ${productId}`;
    return [line, body !== title ? body : undefined].filter(Boolean).join('\n');
  }
  return text && !body ? `💬 ${msg.type}` : undefined;
}

// The text a message carries. On whatsapp-web.js a picture can stand in its place: the map of a location, and up to
// OpenWA 0.42.0 the preview of a photo, a video or a business message it holds no file of.
function textOf(msg: IncomingMessage): string {
  const commerce = commerceText(msg);
  if (commerce !== undefined) return commerce;
  const text = msg.body ?? '';
  return msg.type !== 'text' && PICTURE.test(text.trim()) ? '' : text;
}

// Many people write in a group, so each message names its sender. The account itself has no name on a message the
// gateway sent for it, and Chatwoot shows that one on the agents' side anyway.
function prefixSender(msg: IncomingMessage, text: string): string {
  const sender = msg.contact?.pushName || msg.senderPhone || msg.author || (msg.fromMe ? '' : 'unknown');
  return msg.isGroup && sender ? `*${sender}:* ${text}` : text;
}

// A shared location rendered for Chatwoot: a pin line (description/address when present) plus a link the
// agent can open (the message's own url, else a maps query).
function locationText(loc: NonNullable<IncomingMessage['location']>): string {
  const link = loc.url || `https://maps.google.com/?q=${loc.latitude},${loc.longitude}`;
  // On whatsapp-web.js the description is the name and the address, a line each.
  const label = [...new Set([...(loc.description ?? '').split('\n'), loc.address])].filter(Boolean).join(' — ');
  return label ? `📍 ${label}\n${link}` : `📍 ${link}`;
}

/** The kinds of message that come with a file. */
export const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'voice', 'document', 'sticker']);

// A message as text alone. When it came with a file, that is missing here: too large, not downloaded, or left out by the
// settings. So the marker of its kind stands above the caption.
function withoutFile(msg: IncomingMessage): string {
  const text = textOf(msg);
  if (!text.trim()) return placeholderFor(msg);
  if (commerceText(msg) !== undefined || !(msg.media || MEDIA_TYPES.has(msg.type))) return text;
  const marker = placeholderFor(msg);
  return text.trim() === msg.media?.filename ? marker : `${marker}\n${text}`;
}

const MAX_QUOTE = 300;

// The start of the quoted message, for a quote Chatwoot cannot show. It finds a message by its `source_id` within the
// conversation: what an agent wrote there has none, and what is older than the conversation is not in it.
async function quotedText(deps: InboundDeps, sessionId: string, conversationId: number, quoted: IncomingMessage['quotedMessage']): Promise<string> {
  const text = quoted?.body?.trim();
  if (!quoted || !text || IMAGE_DATA.test(text)) return '';
  const linked = await deps.store
    .hasSeen('wa', quoted.id, historyScope(sessionId, conversationId))
    .then(async posted => posted && !(await deps.store.hasSeen('cw', quoted.id, sessionId))) // not an agent's (outbound.ts)
    .catch(() => false);
  if (linked) return '';
  const start = text.length > MAX_QUOTE ? `${text.slice(0, MAX_QUOTE).replace(/[\ud800-\udbff]$/, '')}…` : text;
  return `${start.replace(/^/gm, '> ')}\n\n`;
}

// A short stand-in for what a message has no text for, so Chatwoot shows a meaningful line instead of an empty bubble.
export function placeholderFor(msg: IncomingMessage): string {
  // Type-based markers first: an own message on whatsapp-web.js has no media object before OpenWA 0.9.0 and no
  // coordinates up to 0.42.0, and a failed download leaves none before 0.23.4, so only `msg.type` says what it is.
  // Without a per-type marker a caption-less photo/video/etc would post an empty Chatwoot bubble (or 422 → drop,
  // since it's already markSeen).
  if (msg.type === 'voice') return '🎤 Voice message';
  if (msg.type === 'sticker') return '🎨 Sticker';
  if (msg.type === 'location') return '📍 Location';
  if (msg.type === 'image') return '📷 Photo';
  if (msg.type === 'video') return '🎥 Video';
  if (msg.type === 'audio') return '🎵 Audio';
  if (msg.type === 'contact') return '👤 Contact';
  if (msg.type === 'poll') return '📊 Poll';
  if (msg.type === 'document') return `📎 ${msg.media?.filename ?? 'Document'}`;
  if (msg.media) return `📎 ${msg.media.filename ?? 'Attachment'}`;
  // Never return an empty string: this is only reached for a message with no relayable body, and Chatwoot
  // rejects empty content with a 422 — which, since the message is already marked seen, dropped it for good.
  // `call`, `revoked`, `masked` and `unknown` all arrive bodyless, and so does any future host type.
  return textOf(msg).trim() || `💬 ${msg.type || 'Message'}`;
}

// Marks a message Chatwoot has. A marker that cannot be stored is only logged: as an error it would post the message again.
export async function mark(deps: InboundDeps, kind: 'wa' | 'cw', id: string, scope: string): Promise<void> {
  await deps.store.markSeen(kind, id, scope).catch(err => deps.log('a marker of a relayed message could not be stored', err));
}

/**
 * Whether a conversation has a message already. `retried` says it was tried before: then the answer to a post can have
 * been lost, by a timeout or a stop of the plugin, so Chatwoot is asked. Null when it fails to say (sourceIds).
 */
export async function isRelayed(
  deps: InboundDeps,
  sessionId: string,
  conversationId: number,
  msg: IncomingMessage,
  retried: boolean,
): Promise<boolean | null> {
  if (!msg.id) return false;
  const scope = historyScope(sessionId, conversationId);
  if (await deps.store.hasSeen('wa', msg.id, scope)) return true;
  if (!retried) return false;
  // Back to the time it was written, by a clock that may be five minutes slow.
  const posted = await deps.client.sourceIds(conversationId, (ids, since) => ids.includes(msg.id) || since < msg.timestamp - 300);
  if (!posted) return null;
  if (!posted.includes(msg.id)) return false;
  await mark(deps, 'wa', msg.id, scope);
  return true;
}

// Render one WhatsApp message into Chatwoot (text / media / location / sticker / voice / order / product,
// with quote threading), unless the conversation has it already (isRelayed).
// Live inbound always passes 'incoming'; backfill derives the direction per message.
// Chatwoot announces an 'outgoing' post like an agent's reply. Its `source_id` tells the two apart
// (shouldRelayOutbound), so it always has one, and the WhatsApp id is marked BEFORE the post for an id whose
// shape says nothing: the answer to the post may never arrive.
export async function relayMessage(
  deps: InboundDeps,
  sessionId: string,
  conversationId: number,
  msg: IncomingMessage,
  messageType: 'incoming' | 'outgoing',
  retried = false,
): Promise<void> {
  if (await isRelayed(deps, sessionId, conversationId, msg, retried)) return;
  if (messageType === 'incoming') return postMessage(deps, sessionId, conversationId, msg, messageType);
  // Conversation-scoped lock spanning the POST + echo-marker write. outbound.relay dedups the webhook
  // echo under the SAME key, so an echo processed while this POST is still in flight waits for the
  // marker instead of racing it. Innermost on every path, so no lock-order cycle.
  await deps.lock.run(`${sessionId}:conv:${conversationId}`, () => postMessage(deps, sessionId, conversationId, msg, messageType));
}

async function postMessage(
  deps: InboundDeps,
  sessionId: string,
  conversationId: number,
  msg: IncomingMessage,
  messageType: 'incoming' | 'outgoing',
): Promise<void> {
  const outgoing = messageType === 'outgoing';
  if (outgoing && msg.id) {
    if (isWhatsAppId(msg.id)) await mark(deps, 'wa', msg.id, sessionId);
    else await deps.store.markSeen('wa', msg.id, sessionId); // only this keeps the post from going out to the customer
  }
  const sourceId = msg.id || (outgoing ? OWN_POST_PREFIX + randomUUID() : undefined);
  const post = { sourceId, inReplyToExternalId: msg.quotedMessage?.id, messageType };
  const isVoice = msg.type === 'voice';
  const isSticker = msg.type === 'sticker';
  const quote = await quotedText(deps, sessionId, conversationId, msg.quotedMessage);
  let created: { id: number };
  if (msg.type === 'location' && msg.location) {
    const text = textOf(msg).trim(); // what was written with a live location, from OpenWA 0.42.1
    created = await deps.client.postText(conversationId, quote + prefixSender(msg, locationText(msg.location) + (text && `\n${text}`)), post);
  } else if (deps.relayMedia && msg.media?.data && !msg.media.omitted) {
    created = await deps.client.postMedia(
      conversationId,
      quote + prefixSender(msg, textOf(msg)),
      {
        filename: isVoice ? 'voice.ogg' : isSticker ? 'sticker.webp' : msg.media.filename ?? 'file',
        contentType:
          msg.media.mimetype || (isVoice ? 'audio/ogg' : isSticker ? 'image/webp' : 'application/octet-stream'),
        data: Buffer.from(msg.media.data, 'base64'),
      },
      { ...post, isVoiceMessage: isVoice },
    );
  } else {
    created = await deps.client.postText(conversationId, quote + prefixSender(msg, withoutFile(msg)), post);
  }
  // Second echo guard for the own-send mirror (#615), keyed on the Chatwoot id, the mirror image of the 'wa'
  // marker outbound.relay writes.
  //
  // Scoped by the WA session that owns the conversation. outbound.relay resolves the SAME value from the
  // conversation mapping (target.sessionId) before it checks, so both sides always agree on a scope that
  // is always defined — never the ingress delivery's `instance.sessionScope ?? undefined`, which is
  // undefined for an unscoped instance and would key a different marker.
  if (outgoing) await mark(deps, 'cw', String(created.id), sessionId);
  if (msg.id) await mark(deps, 'wa', msg.id, historyScope(sessionId, conversationId));
}

// Best phone for a brand-new Chatwoot contact, or `undefined` when no source knows it. Priority:
//   1. `msg.senderPhone`: what the chat list of the bulk import says. A message in a hook names none, whatever
//      `RESOLVE_LID_TO_PHONE` says. MSISDN digits, no `+` guaranteed, so we normalize.
//   2. User-part of `canonicalChatId` when it ends `@c.us` — covers a warmed lid→pn mapping (the id is
//      @lid-aware, resolved via the engine's in-memory map — no network) AND every plain `@c.us` chat,
//      whose JID user-part is by definition the MSISDN (previously created with no phone at all).
//
// Deliberately NOT consulted: `msg.contact?.number`. For an `@lid` sender it carries the LID digits, not
// the real phone — matching on it would corrupt Chatwoot's contact search and future merges.
//
// Groups and an unresolved `@lid` (canonical stays `@lid`) yield `undefined` — pre-fix behavior preserved.
// Pure & synchronous, so the bulk sweep (ChatSummary, id already neutral) and retry drain reuse it freely.
export function resolvePhone(
  msg: { isGroup: boolean; senderPhone?: string | null },
  canonicalChatId: string,
): string | undefined {
  if (msg.isGroup) return undefined;
  // Digits only, prefixed `+`, and only when the result is really E.164. Chatwoot validates the field
  // ("Phone number should be in e164 format", 422) and refuses the WHOLE contact write on a miss, which
  // the CREATE path cannot absorb: createContact's 422 handler only recovers from a uniqueness clash, so
  // a malformed value rethrows and burns the message's retry budget into the dead-letter queue. Emitting
  // nothing is strictly better than emitting a value the API rejects. Subsumes the old bare-'+' guard.
  const e164 = (raw: string): string | undefined => {
    const phone = `+${raw.replace(/\D/g, '')}`;
    return /^\+[1-9]\d{1,14}$/.test(phone) ? phone : undefined;
  };
  if (msg.senderPhone) {
    const phone = e164(msg.senderPhone);
    if (phone) return phone;
  }
  if (canonicalChatId.endsWith('@c.us')) return e164(canonicalChatId.slice(0, -'@c.us'.length));
  return undefined;
}

/** The gateway cannot say right now whose chat this is. The message waits, because a second thread would stay for good. */
export class ChatUnresolved extends Error {}

/** The link of a chat and whether this call wrote it (`isNew`) and made its conversation (`created`). */
export type ChatThread = StoredLink & { isNew: boolean; created: boolean };

/** The ids WhatsApp and the gateway name a chat by: the one at hand, the canonical one, and those its link knows. */
export async function chatNames(
  deps: Pick<InboundDeps, 'store'>,
  sessionId: string,
  chatId: string,
  canonical: string | null,
): Promise<Set<string>> {
  const names = new Set([chatId, canonical ?? chatId]);
  const linked = await deps.store.linkedChats(c => c.sessionId === sessionId && (names.has(c.chatId) || names.has(c.phoneId ?? '')));
  for (const c of linked) names.add(c.chatId).add(c.phoneId ?? c.chatId);
  return names;
}

/**
 * The link of a chat, under whichever name it has. A link to `gone`, a conversation Chatwoot deleted, does not count,
 * and neither does one to a conversation another session kept.
 */
export async function findLink(
  deps: Pick<InboundDeps, 'store'>,
  sessionId: string,
  chatId: string,
  canonical: string | null,
  gone?: number,
): Promise<StoredLink | null> {
  for (const key of await chatNames(deps, sessionId, chatId, canonical)) {
    const link = await deps.store.getByChat(sessionId, key);
    if (link && link.conversationId !== gone && (await deps.store.keeps(sessionId, link.conversationId))) return { key, link };
  }
  if (canonical === null && chatId.endsWith('@lid')) throw new ChatUnresolved('the gateway could not look up whose chat this is');
  return null;
}

/**
 * The conversation of a chat, made when the chat has none. The caller holds the chat's lock (lockChat), so two first
 * messages cannot make two.
 */
export async function resolveConversation(
  deps: InboundDeps,
  sessionId: string,
  chatId: string,
  canonical: string | null,
  contact: { name: string; isGroup: boolean; senderPhone?: string | null },
  gone?: number,
): Promise<ChatThread> {
  const known = await findLink(deps, sessionId, chatId, canonical, gone);
  if (!known && canonical === chatId && chatId.endsWith('@lid')) {
    // whatsapp-web.js can know the number of a contact that moved to a lid before the gateway has stored the pair.
    const phoneId = await phoneIdOf(deps, sessionId, chatId);
    if (phoneId) {
      return deps.lock.run(`${sessionId}:${phoneId}`, () => resolveConversation(deps, sessionId, chatId, phoneId, contact, gone));
    }
  }
  const thread = known
    ? { ...known, isNew: false, created: false }
    : await openConversation(deps, sessionId, chatId, contact.name, resolvePhone(contact, canonical ?? chatId));
  await readAssignee(deps, sessionId, thread);
  return thread;
}

async function phoneIdOf(deps: InboundDeps, sessionId: string, lid: string): Promise<string | null> {
  try {
    const contact = (await deps.engine.getContactById(sessionId, lid)) as { id?: unknown } | null;
    return typeof contact?.id === 'string' && /^\d+@c\.us$/.test(contact.id) ? contact.id : null;
  } catch (err) {
    deps.log('the contact of a new chat could not be read', err);
    return null;
  }
}

/** Whether a conversation has WhatsApp messages. It was the chat's before its link was lost then, and has its history. */
export async function hasHistory(client: Pick<ChatwootClient, 'sourceIds'>, conversationId: number): Promise<boolean> {
  return (await client.sourceIds(conversationId, ids => ids.some(isWhatsAppId)))?.some(isWhatsAppId) ?? true;
}

// Links a chat to an open conversation of its contact that no other chat has, or to a new one.
async function openConversation(
  deps: InboundDeps,
  sessionId: string,
  chatId: string,
  name: string,
  phone: string | undefined,
): Promise<ChatThread> {
  const found = await deps.client.searchContact(chatId);
  const { id: contactId, sourceId } = found?.sourceId
    ? { id: found.id, sourceId: found.sourceId }
    : await deps.client.createContact(chatId, name, phone);
  const phoneId = phone && `${phone.slice(1)}@c.us`;
  const link = (conversationId: number, source: string, backfillDone = false): Promise<StoredLink | null> =>
    deps.store.link(sessionId, chatId, deps.instanceId, {
      conversationId,
      contactId,
      sourceId: source,
      ...(phoneId && phoneId !== chatId ? { phoneId } : {}),
      // Deliberately records NEITHER name nor phone, even when createContact just sent them. This function
      // cannot know what Chatwoot ended up holding: the search may have hit an existing contact, or
      // createContact may have 422'd on the identifier OR on the phone and adopted a row it never wrote
      // either field to. Recording our own guess would make refreshContact believe both sides are in sync
      // and suppress the sync forever. Absent is the documented "never synced" state, so the next inbound
      // message sends both once, idempotently, and records what actually landed.
      // "Not yet imported" is written down, never inferred from a missing field. Every mapping an earlier
      // release wrote carries no backfill fields at all, so a trigger of `!backfillDone` would read them
      // as unimported and replay each chat's whole window into a conversation that was already imported:
      // duplicates ahead of the live message, in every open chat, on the first message after an upgrade.
      backfillDone,
      linkedAt: Date.now(),
    });
  const taken: number[] = [];
  for (;;) {
    const open = await deps.client.findOpenConversation(contactId, taken);
    if (!open || taken.includes(open)) break;
    const linked = await link(open, sourceId, await hasHistory(deps.client, open));
    if (linked) return { ...linked, isNew: true, created: false };
    taken.push(open);
  }
  let linked = await link(await deps.client.createConversation(contactId, sourceId), sourceId);
  if (!linked) {
    // An inbox set to a single conversation per contact answers with the one the contact has with the other number.
    const own = await deps.client.ensureContactInbox(contactId);
    linked = await link(await deps.client.createConversation(contactId, own), own);
  }
  if (!linked) throw new Error('Chatwoot offers only a conversation that belongs to another chat');
  return { ...linked, isNew: true, created: true };
}

// Chatwoot can assign a conversation as it creates it, and an agent can hold one before a chat is linked to it. No event
// tells the adapter, so it asks once per link. Best effort: what fails here is asked again with the next message.
export async function readAssignee(
  deps: HandoverDeps & { client: Pick<ChatwootClient, 'hasAgent'> },
  sessionId: string,
  { key, link }: StoredLink,
): Promise<void> {
  if (link.assigneeRead || link.handoverState !== undefined) return;
  try {
    const held = await deps.client.hasAgent(link.conversationId);
    await deps.lock.run(handoverLock(sessionId, key), async () => {
      const now = await deps.store.getByChat(sessionId, key);
      if (now?.conversationId !== link.conversationId || now.handoverState !== undefined) return; // an event was faster
      if (held) await deps.handover.set({ sessionId, chatId: key, instanceId: deps.instanceId }, 'human');
      await deps.store.patch(sessionId, key, { assigneeRead: true, ...(held ? { handoverState: 'human' as const } : {}) }, link.conversationId);
    });
  } catch (err) {
    deps.log('the assignee of a conversation could not be read', err);
  }
}

/**
 * The conversation that takes the place of one Chatwoot says is gone, because an operator deleted it. The links to the
 * deleted one go last, so a failure on the way leaves the chat as it was and its next message tries again.
 */
export async function replaceConversation(
  deps: InboundDeps,
  sessionId: string,
  { key, link }: StoredLink,
  canonical: string | null,
  contact: Parameters<typeof resolveConversation>[4],
): Promise<ChatThread> {
  const gone = link.conversationId;
  let held = link.handoverState === 'human';
  const others = await deps.store.linkedChats(c => c.sessionId === sessionId && c.conversationId === gone && c.chatId !== key);
  for (const { chatId } of others) held ||= (await deps.store.getByChat(sessionId, chatId))?.handoverState === 'human';
  const next = await resolveConversation(deps, sessionId, key, canonical, contact, gone);
  for (const chatId of [key, ...others.map(c => c.chatId)]) await deps.store.unlinkByChatId(sessionId, chatId, gone);
  await deps.store.unlinkByConversationId(sessionId, gone);
  // The deleted conversation held the chat and a new one, with no agent on it, replaces it: the hold is gone with
  // it. Any other case keeps the chat's handover. One found open has a handover of its own, and a hold these links
  // never recorded may belong to another conversation of the same contact, which resetting would release.
  if (held && next.created) await resetRecreatedHandover(deps, sessionId, next.key);
  return next;
}

/** Posts an own message into the conversation of its chat. One without a conversation is not started here (handleSent). */
export async function relayOwn(
  deps: InboundDeps,
  sessionId: string,
  msg: IncomingMessage,
  canonical: string | null,
  attempts?: number,
): Promise<void> {
  const thread = await findLink(deps, sessionId, msg.chatId, canonical);
  if (!thread) return;
  if (!msg.id) deps.log('own send has no engine message id; relaying it without de-duplication');
  try {
    await relayMessage(deps, sessionId, thread.link.conversationId, msg, 'outgoing', attempts !== undefined);
  } catch (err) {
    if (!(err as Partial<RequestError> | null)?.gone) throw err;
    // Not msg.contact: on an own message that is the account, not the person or group it went to.
    const contact = { name: msg.isGroup ? `Group ${msg.chatId}` : msg.chatId, isGroup: msg.isGroup };
    const next = await replaceConversation(deps, sessionId, thread, canonical, contact);
    await relayMessage(deps, sessionId, next.link.conversationId, msg, 'outgoing');
  }
}

/**
 * The lock for a chat's handover, under the id its mapping has. Not the lock of its messages: an import holds that
 * one for minutes, and an assignment must stop the bots at once.
 */
export function handoverLock(sessionId: string, chatKey: string): string {
  return `${sessionId}:handover:${chatKey}`;
}

// Hand a chat back to the bots after its held conversation was deleted and replaced by a new one. The
// caller decides that (the deleted conversation's own link recorded `human`, and the replacement was
// created, not found). Runs under the lock handover webhooks take, and yields to an event that already
// reached the new conversation. Best-effort: a failed reset must not cost the message, and leaves the chat
// held, as before 0.9.21.
export async function resetRecreatedHandover(deps: HandoverDeps, sessionId: string, chatKey: string): Promise<void> {
  await deps.lock.run(handoverLock(sessionId, chatKey), async () => {
    try {
      const link = await deps.store.getByChat(sessionId, chatKey);
      if (link?.handoverState !== undefined) return;
      await deps.handover.set({ sessionId, chatId: chatKey, instanceId: deps.instanceId }, 'bot');
    } catch (err) {
      deps.log('handover reset after conversation rebuild failed', err);
    }
  });
}

// A 1:1 chat first seen from an @lid sender is seeded with the bare JID as its Chatwoot name (no pushName
// yet). Once a real pushName arrives, update the contact so agents see a human name instead of an id
// (#609 P1). Best-effort and only when the name actually changed — never blocks the relay, never overwrites
// a real name with a fallback (only pushName/name qualify, not senderPhone/JID).
//
// The phone rides the same PUT. Nothing else ever wrote it after creation, so a contact created before
// the number was derivable, and every contact created by a release older than 0.5.7, stayed blank
// forever. Sent once per contact: the stored value is what suppresses a repeat.
export async function refreshContact(
  deps: InboundDeps,
  sessionId: string,
  msg: IncomingMessage,
  link: ChatLink,
  chatKey: string,
  canonicalChatId: string,
): Promise<void> {
  if (msg.isGroup) return; // a group contact is named for the group, not whoever sent this message
  const desiredName = msg.contact?.pushName || msg.contact?.name;
  const desiredPhone = resolvePhone(msg, canonicalChatId);
  const name = desiredName && desiredName !== link.name ? desiredName : undefined;
  const phone = desiredPhone && desiredPhone !== link.phone ? desiredPhone : undefined;
  if (!name && !phone) return;
  try {
    await deps.client.updateContact(link.contactId, name, phone);
    // Patch under the key the mapping ACTUALLY lives under (`chatKey`), not msg.chatId: on the @lid dual-
    // lookup path the mapping is keyed @c.us while msg.chatId is @lid, so patching msg.chatId would be a
    // no-op and the name would never be recorded — re-issuing updateContact on every later inbound.
    await deps.store.patch(sessionId, chatKey, { ...(name ? { name } : {}), ...(phone ? { phone } : {}) });
  } catch (err) {
    // A 422 is Chatwoot refusing the VALUE: "Phone number has already been taken", i.e. the number
    // belongs to another contact in the account. Record it anyway, or the `phone !== link.phone` guard
    // re-issues the same doomed PUT on every later message of this chat, forever. Any other status stays
    // unrecorded and therefore retryable, so a 503 does not lose the phone. A name that rode along is
    // lost with the 422; the next message re-sends it alone and succeeds, the phone now being recorded.
    if (phone && (err as { status?: number } | null)?.status === 422) {
      await deps.store.patch(sessionId, chatKey, { phone }).catch(() => undefined);
    }
    deps.log('contact refresh failed', err);
  }
}
