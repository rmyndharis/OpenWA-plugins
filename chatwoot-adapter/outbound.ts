import type {
  ConversationSendEnvelope,
  IncomingMessage,
  WebhookRequest,
  PluginConversationsCapability,
  PluginHandoverCapability,
  PluginMappingsCapability,
  PluginEngineReadCapability,
  HandoverState,
} from '../types/openwa';
import type { ChatwootClient } from './chatwoot-client.ts';
import type { ConversationOwner, MappingStore } from './mapping-store.ts';
import type { KeyedAsyncLock } from './chat-lock.ts';
import { findLink, handoverLock, hasHistory, historyScope, lockChat, readAssignee, resetRecreatedHandover } from './relay.ts';
import { shouldRelayOutbound, type ChatwootWebhookMessage } from './filters.ts';
import { mdToWhatsApp } from './md-to-wa.ts';
import { errorText, sendOutcomeUnknown } from './send-outcome.ts';

export interface OutboundDeps {
  lock: KeyedAsyncLock;
  conversations: PluginConversationsCapability;
  handover: PluginHandoverCapability;
  mappings?: PluginMappingsCapability;
  // Resolves @lid -> @c.us, so a reply and handleSent meet in one 'out:' lock for a migrated contact.
  engine: PluginEngineReadCapability;
  store: MappingStore;
  accountId?: number;
  inboxId: number;
  /** The Chatwoot API, called on behalf of one WhatsApp session of this destination. */
  clientFor: (sessionId: string) => Pick<ChatwootClient, 'setMessageStatus' | 'hasAgent' | 'sourceIds'>;
  /** The WhatsApp sessions that relay to this destination, as far as the plugin has heard from them since its start. */
  sessions: () => string[];
  /** What became of an agent's reply: the error that ended its last delivery, or nothing once it is sent. Tells whether the one before had failed. */
  onReply: (messageId: string, err?: unknown) => boolean | void;
  wait: (ms: number) => Promise<void>;
  log: (m: string, e?: unknown) => void;
}

// Chatwoot → WhatsApp. `conversation_updated` drives handover; a relayable `message_created` is sent to
// WhatsApp under the chat's 'out:' lock (deduped on the Chatwoot message id).
//
// The returned status is NOT what the provider sees: the host computes that from
// `manifest.ingress[].response.ack` and reads only whether this handler resolved or threw
// (types/openwa.d.ts:296). What the number does control is retry — resolving means "accepted, do not
// retry", throwing means "retry". The values below are kept because they read as intent at each exit,
// not because a 400 reaches Chatwoot.
export async function handleOutbound(deps: OutboundDeps, req: WebhookRequest): Promise<{ status: number }> {
  // The host refuses an unsigned request, but one with an empty body and a query string arrives with
  // `verified: false`: no signature scheme covers the query. Nothing unverified may reach WhatsApp.
  if (!req.verified) {
    deps.log('unverified delivery dropped');
    return { status: 401 };
  }
  let evt: ChatwootWebhookMessage;
  try {
    evt = JSON.parse(req.rawBody) as ChatwootWebhookMessage;
  } catch {
    return { status: 400 };
  }
  if (!evt || typeof evt !== 'object' || Array.isArray(evt)) return { status: 400 };
  const accounts = [evt.account?.id, evt.account_id, evt.conversation?.account_id];
  const inboxes = [evt.inbox?.id, evt.inbox_id, evt.conversation?.inbox_id];
  if ((deps.accountId !== undefined && accounts.some(id => id !== undefined && id !== deps.accountId)) ||
      inboxes.some(id => id !== undefined && id !== deps.inboxId)) return { status: 200 };
  // The delivery's WA session scope. Present → the reverse lookup + dedup are tenant-scoped (isolating two
  // Chatwoot accounts that share a conversation id); absent → unscoped, same as a single-tenant install.
  const sessionId = req.sessionId && req.sessionId !== '*' ? req.sessionId : undefined;
  try {
    if (evt.event === 'conversation_updated' || evt.event === 'conversation_status_changed') {
      await applyHandover(deps, sessionId, evt);
      return { status: 200 };
    }
    if (shouldRelayOutbound(evt, deps.inboxId)) {
      if (evt.event === 'message_updated' && evt.id !== undefined && evt.content_attributes?.deleted) {
        await deps.store.markSeen('cw', deletedMarker(evt.id)).catch(err => deps.log('a deleted reply could not be recorded', err));
        deps.onReply(String(evt.id));
      } else if (evt.event === 'message_created' || (await isRetry(deps, evt))) await relay(deps, sessionId, evt);
    }
  } catch (err) {
    deps.log('outbound failed', err);
    throw new Error(errorText(err)); // the host keeps the text with the failed delivery
  }
  return { status: 200 };
}

const failedMarker = (messageId: string | number): string => `${messageId}:failed`;
// An agent can delete a reply that is shown as failed, while the gateway still repeats its delivery.
const deletedMarker = (messageId: string | number): string => `${messageId}:deleted`;

// How long an update of a reply can still be the first this adapter hears of it.
const RETRY_WITHIN_MS = 24 * 60 * 60_000;
// Chatwoot waits 5 s for the answer to a webhook. A reply that took longer it shows as failed, if the webhook is the
// inbox's own.
const CHATWOOT_WAITS_MS = 4_000;

// "Retry" on a message Chatwoot shows as failed creates no message. It clears the error, which arrives as an update,
// and for a reply written while OpenWA was down this is all that arrives. Whether a reply went out already is not
// decided here: the relay looks at its marker, after an earlier delivery of it has ended.
async function isRetry(deps: OutboundDeps, evt: ChatwootWebhookMessage): Promise<boolean> {
  if (evt.event !== 'message_updated' || evt.id === undefined) return false;
  if (evt.content_attributes?.external_error || evt.content_attributes?.deleted) return false;
  const createdAt = typeof evt.created_at === 'number' ? evt.created_at * 1000 : Date.parse(evt.created_at ?? '');
  return Date.now() - createdAt < RETRY_WITHIN_MS || deps.store.hasSeen('cw', failedMarker(evt.id));
}

// Tells the agent that the customer did not get a reply, and takes that back when a repeated delivery gets through.
// `late` is for a reply Chatwoot may show as failed already. Not awaited: whether Chatwoot takes it changes nothing
// about the delivery.
function showOutcome(
  deps: OutboundDeps,
  sessionId: string,
  conversationId: number,
  messageId: string,
  { err, late }: { err?: unknown; late?: boolean },
): void {
  const marker = failedMarker(messageId);
  void deps.lock
    .run(JSON.stringify(['status', deps.store.destination, messageId]), async () => {
      if (err !== undefined) await deps.store.markSeen('cw', marker).catch(e => deps.log('a failed reply could not be recorded', e));
      else if (!late && !(await deps.store.hasSeen('cw', marker))) return;
      await deps.clientFor(sessionId).setMessageStatus(conversationId, messageId, err === undefined ? 'sent' : 'failed', err === undefined ? undefined : errorText(err));
    })
    .catch(e => deps.log('what became of a reply could not be shown in Chatwoot', e));
}

type ReplyTarget = { sessionId: string; chatId: string };

// The chat an agent's message goes to: the one its conversation is linked to, or was, since an earlier thread still
// reaches its customer. Null when that chat is another session's, whose own instance gets the same event.
async function replyTarget(
  deps: OutboundDeps,
  sessionId: string | undefined,
  conversationId: number,
  evt: ChatwootWebhookMessage,
): Promise<ReplyTarget | null> {
  const owner = await deps.store.owner(conversationId, sessionId ? [sessionId] : deps.sessions());
  if (owner && owner.sessionId === sessionId) return owner;
  const senders = await sendersFor(deps, sessionId);
  if (owner && (await exists(deps, owner, senders))) return sessionId ? null : owner;
  return adoptConversation(deps, sessionId, conversationId, evt, owner, senders);
}

// The sessions that can send for an instance: its own, or for one without a scope all that relay to this destination.
async function sendersFor(deps: OutboundDeps, sessionId: string | undefined): Promise<string[]> {
  if (sessionId) return [sessionId];
  const heard = deps.sessions();
  return heard.length ? heard : [...new Set((await deps.store.linkedChats(() => true)).map(c => c.sessionId))];
}

// Whether the session of a chat is still there. One with a running engine is, and only for another the gateway is asked.
async function exists(deps: OutboundDeps, chat: ConversationOwner, senders: string[]): Promise<boolean> {
  const asker = senders.find(s => s !== chat.sessionId);
  if (!asker || (await deps.engine.canonicalChatId(chat.sessionId, chat.chatId).then(() => true, () => false))) return true;
  return !(await deps.store.sessionGone(chat, asker));
}

// The session that has the number of a deleted one now. It has the customer's answers to that number, whichever other
// number the customer writes to as well.
async function pairedAgain(deps: OutboundDeps, gone: ConversationOwner, senders: string[]): Promise<string | undefined> {
  const here = [...deps.sessions(), ...(await deps.store.linkedChats(() => true)).map(c => c.sessionId)];
  for (const sessionId of (await deps.store.sameNumber(gone.sessionId)).reverse()) {
    if (here.includes(sessionId) && (await exists(deps, { sessionId, chatId: gone.chatId }, senders))) return sessionId;
  }
  return undefined;
}

// Links a conversation the adapter did not open: one an agent started with a contact, or one of a session that has been
// deleted. The event names the contact, and the adapter gave that its WhatsApp id. From here on the customer's messages
// go to this conversation, the one the agent is looking at.
async function adoptConversation(
  deps: OutboundDeps,
  sessionId: string | undefined,
  conversationId: number,
  evt: ChatwootWebhookMessage,
  gone: ConversationOwner | null,
  senders: string[],
): Promise<ReplyTarget | null> {
  const contact = evt.conversation?.meta?.sender;
  const ids = [...(gone ? [gone.chatId] : []), ...(await whatsAppIds(deps, senders, contact))];
  if (!ids.length) throw new Error('the contact of this conversation has neither a WhatsApp id nor a phone number');
  const again = gone && (await pairedAgain(deps, gone, senders));
  if (again && sessionId && again !== sessionId) return null;
  const having = new Map<string, string>(); // session -> its chat with this contact
  for (const chat of await deps.store.linkedChats(c => ids.includes(c.chatId) || (c.phoneId !== undefined && ids.includes(c.phoneId)))) {
    if (await exists(deps, chat, senders)) having.set(chat.sessionId, chat.chatId);
  }
  if (sessionId && !again && having.size && !having.has(sessionId)) return null;
  const from = again ? [again] : sessionId ? [sessionId] : [...having.keys()];
  if (!from.length) for (const s of senders) if (await exists(deps, { sessionId: s, chatId: ids[0] }, senders)) from.push(s);
  if (from.length !== 1) {
    throw new Error(from.length ? 'more than one WhatsApp session could send this message' : 'no WhatsApp session has been heard from yet');
  }
  const [session] = from;
  const chatId = having.get(session) ?? ids[0];
  return lockChat(deps, session, chatId, async canonical => {
    const before = await findLink(deps, session, chatId, canonical);
    const client = deps.clientFor(session);
    const linked = await deps.store.link(session, before?.key ?? chatId, session, {
      ...(before?.link ?? { linkedAt: Date.now() }),
      // The reply does not wait for a Chatwoot that cannot say. The chat goes without an import then.
      backfillDone: (before && before.link.backfillDone !== false) || (await hasHistory(client, conversationId).catch(() => true)),
      conversationId,
      contactId: contact?.id ?? before?.link.contactId ?? 0,
      sourceId: evt.conversation?.contact_inbox?.source_id ?? before?.link.sourceId ?? '',
      handoverState: undefined,
      handoverAt: undefined,
      assigneeRead: undefined,
    });
    if (!linked) throw new Error('this conversation belongs to another chat');
    const relayDeps = { ...deps, client, instanceId: session };
    await readAssignee(relayDeps, session, linked);
    // A hold goes with the conversation it was made in.
    if (before?.link.handoverState === 'human') await resetRecreatedHandover(relayDeps, session, linked.key);
    return { sessionId: session, chatId: linked.key };
  });
}

// What a Chatwoot contact says about its WhatsApp chat: the id the adapter gave it, then its phone number. An agent who
// has changed the number since means the new one alone. The last eight digits tell the two apart, because WhatsApp
// writes some numbers of Brazil, Mexico and Argentina with a digit more or less in front of them.
async function whatsAppIds(
  deps: OutboundDeps,
  senders: string[],
  contact: { identifier?: unknown; phone_number?: unknown } | null | undefined,
): Promise<string[]> {
  const digits = typeof contact?.phone_number === 'string' ? contact.phone_number.replace(/\D/g, '') : '';
  const ids = [contact?.identifier, digits && `${digits}@c.us`].filter(
    (id): id is string => typeof id === 'string' && /^[\d-]+@(?:c\.us|lid|g\.us)$/.test(id),
  );
  if (ids.length < 2) return ids;
  // The gateway has one list of these ids, and answers any session that runs.
  const known = ids[0].endsWith('@lid') ? await Promise.any(senders.map(s => deps.engine.canonicalChatId(s, ids[0]))).catch(() => '') : ids[0];
  const ending = -'12345678@c.us'.length;
  return known.endsWith('@c.us') && known.slice(ending) !== ids[1].slice(ending) ? [ids[1]] : ids;
}

async function relay(deps: OutboundDeps, sessionId: string | undefined, evt: ChatwootWebhookMessage): Promise<void> {
  const conversationId = evt.conversation?.id;
  const parts = replyParts(evt);
  if (typeof conversationId !== 'number' || !Number.isSafeInteger(conversationId) || conversationId <= 0 || parts.length === 0) return;
  // The replies of one conversation go out in the order they came, also while the chat of the first is looked up.
  const id = evt.id !== undefined ? String(evt.id) : undefined;
  const since = Date.now();
  await deps.lock.run(JSON.stringify(['reply', deps.store.destination, sessionId, conversationId]), async () => {
    let owner = sessionId ?? deps.sessions()[0];
    try {
      if (id && (await deps.store.hasSeen('cw', deletedMarker(id)))) return void deps.onReply(id);
      // Every instance of the destination gets the event, so they take turns: the first links an unknown conversation.
      const target = await deps.lock.run(JSON.stringify(['owner', deps.store.destination, conversationId]), () =>
        replyTarget(deps, sessionId, conversationId, evt),
      );
      if (!target) return;
      owner = target.sessionId;
      const sent = await lockChat(deps, owner, target.chatId, canonical => sendReply(deps, evt, conversationId, target, canonical, parts), 'out:');
      if (!id) return;
      const failedBefore = deps.onReply(id);
      if (sent || evt.event === 'message_created') {
        showOutcome(deps, owner, conversationId, id, { late: failedBefore || !sent || Date.now() - since > CHATWOOT_WAITS_MS });
      }
    } catch (err) {
      if (id) {
        deps.onReply(id, err);
        if (owner && !(err instanceof Unconfirmed)) showOutcome(deps, owner, conversationId, id, { err });
      }
      throw err;
    }
  });
}

/** A send that ended without a word on whether WhatsApp has the message. */
class Unconfirmed extends Error {}

type ReplyPart = Pick<ConversationSendEnvelope, 'type' | 'text' | 'mediaUrl'>;

// Runs under the chat's 'out:' lock, where handleSent waits before it asks whether a message is the adapter's own.
// Returns whether anything was left to send.
async function sendReply(
  deps: OutboundDeps,
  evt: ChatwootWebhookMessage,
  conversationId: number,
  target: { sessionId: string; chatId: string },
  canonical: string | null,
  parts: ReplyPart[],
): Promise<boolean> {
  const id = evt.id !== undefined ? String(evt.id) : undefined;
  // Dedup, but mark only AFTER a successful send: a transient send failure must retry the reply, not be
  // silently suppressed as "already seen".
  //
  // Scoped by target.sessionId, the WA session that owns this conversation, just resolved from the
  // mapping, NOT the delivery's `sessionId`. Both identify the tenant, but the delivery
  // scope is `instance.sessionScope ?? undefined` and so is UNDEFINED for an unscoped instance, which
  // would put its markers in a global namespace keyed by bare Chatwoot message id: two tenants whose
  // ids collide could then suppress each other's replies. target.sessionId is always defined, and is
  // the same value relayMessage marks the own-send mirror under, so both halves of the echo guard
  // agree by construction.
  //
  // A pre-0.5.4 unscoped install has legacy `seen:cw:<id>` markers that this no longer reads. They are
  // deliberately abandoned rather than migrated: these markers are a short-lived (3-day TTL) cache, not
  // a ledger, duplicate deliveries are already dropped upstream by the ingress layer's providerDeliveryId
  // dedup, and honouring them would carry the cross-tenant collision forward. Worst case is one repeated
  // reply if Chatwoot re-announces an already-relayed message under a NEW delivery id during the upgrade
  // window: visible and self-correcting, unlike silently dropping a genuine agent reply.
  //
  // Under the conversation-scoped key relayMessage holds across post+mark: an echo webhook that arrives
  // while the adapter's own post is still in flight waits here until the echo marker has landed.
  if (id && (await deps.lock.run(`${target.sessionId}:conv:${conversationId}`, () => deps.store.hasSeen('cw', id, target.sessionId)))) return false;
  // A post of the adapter whose WhatsApp id has no known shape.
  if (evt.source_id && (await deps.store.hasSeen('wa', String(evt.source_id), target.sessionId))) return false;
  if (parts.some(part => part.mediaUrl)) await deps.wait(FILE_WAIT_MS);

  // Sequential: each is a separate WhatsApp message and the agent's order is the order they should arrive in.
  // Each one is marked as it lands, so when a later one fails, the retry of the reply does not repeat it.
  for (const [index, part] of parts.entries()) {
    const marker = id && (parts.length > 1 ? `${id}:${index}` : id);
    if (marker && parts.length > 1 && (await deps.store.hasSeen('cw', marker, target.sessionId))) continue;
    // Echo guard for the own-send relay (#615): every message this reply sends comes back as a fromMe
    // message:sent event, and handleSent skips it only if its WA id was marked. Scoped by
    // target.sessionId, the WA session that will emit them, never the delivery scope; relayMessage marks
    // the own-send mirror under the same value, so both halves agree.
    const record = async (messageId?: string): Promise<void> => {
      const marks: Array<Promise<void>> = [];
      if (marker) marks.push(deps.store.markSeen('cw', marker, target.sessionId));
      if (messageId) {
        marks.push(
          deps.store.markSeen('wa', messageId, target.sessionId),
          deps.store.markSeen('wa', messageId, historyScope(target.sessionId, conversationId)),
          deps.store.markSeen('cw', messageId, target.sessionId), // Chatwoot cannot find it by this id (quotedText)
        );
      }
      await Promise.allSettled(marks);
      await Promise.all(marks); // throws when one was not stored
    };
    const env: ConversationSendEnvelope = { sessionId: target.sessionId, chatId: target.chatId, ...part };
    const expectEcho = () =>
      void unrecorded.push({
        sessionId: target.sessionId,
        chatIds: [target.chatId, canonical],
        kind: SENT_KIND[env.type] ?? 'text',
        text: env.text?.trim() ?? '',
        until: Date.now() + UNRECORDED_MS,
        record,
      });
    let messageId: string | undefined;
    try {
      messageId = (await sendPart(deps, env, evt.content_attributes?.in_reply_to_external_id))?.messageId || undefined;
    } catch (err) {
      if (!sendOutcomeUnknown(err)) throw err;
      expectEcho();
      throw new Unconfirmed(err instanceof Error ? err.message : String(err));
    }
    if (!messageId) expectEcho(); // an engine that returns an empty id, e.g. Baileys' `?? ''`
    await record(messageId).catch(err => {
      // It is sent. Failing the delivery for the marker would send it again.
      if (messageId) expectEcho();
      deps.log('a sent reply could not be recorded', err);
    });
  }
  if (id && parts.length > 1) await deps.store.markSeen('cw', id, target.sessionId).catch(err => deps.log('a sent reply could not be recorded', err));
  return true;
}

// Chatwoot announces a message before it has stored the files of it: asked at once, it has none or a part of one. Its
// own channels wait two seconds for them as well. An upload to S3 or the like can take longer.
const FILE_WAIT_MS = 2_000;
const FILE_TRIES = 4;

async function sendPart(
  deps: OutboundDeps,
  env: ConversationSendEnvelope,
  replyTo?: string,
  tries = FILE_TRIES,
): Promise<{ messageId?: string } | null> {
  const send = (e: ConversationSendEnvelope) => deps.conversations.send(e) as Promise<{ messageId?: string } | null>;
  // An agent "Reply to" carries the quoted message's source_id, a WA message id for everything this
  // adapter posts, and the engine renders it as a real WhatsApp quote. Best-effort: the target can
  // sit outside what the engine looks through (the newest 100 entries of the chat on whatsapp-web.js, 600 from
  // OpenWA 0.42.1) or keeps (5000 overall on Baileys). It then throws, so a refused quote retries unquoted
  // rather than burning the retry budget into the dead-letter queue. Never on a media envelope: the engine
  // media path cannot quote, and the host rejects an envelope with both.
  const quoted = replyTo && env.type === 'text';
  return send(quoted ? { ...env, replyTo } : env).catch(async err => {
    // Capability rejections cross the worker bridge only as error message text
    // (WorkerCapabilityClient); send again only when nothing went out.
    const msg = err instanceof Error ? err.message : String(err);
    if (tries > 1 && /^Media fetch failed with status 40[34]\b/.test(msg)) {
      await deps.wait(FILE_WAIT_MS);
      return sendPart(deps, env, replyTo, tries - 1);
    }
    if (quoted && /not found|replyTo is not supported/i.test(msg)) {
      deps.log('quote target unresolvable; sending the reply unquoted', err);
    } else if (env.type === 'image' && /^The picture could not be read as an image/.test(msg)) {
      env.type = 'file'; // a BMP or a photo of over 50 megapixels: as a document it needs no decoding
    } else throw err;
    return send(env);
  });
}

// Replies that may be on WhatsApp although no message id says so: the host gave up waiting for the send, the
// connection broke, or the engine named no id. When such a reply shows up as a message of the account, it did go out.
interface Unrecorded {
  sessionId: string;
  chatIds: Array<string | null>;
  kind: string;
  text: string;
  until: number;
  record: (messageId?: string) => Promise<void>;
}
const UNRECORDED_MS = 2 * 60_000;
let unrecorded: Unrecorded[] = [];
// What the engine reports a sent part as. A voice note and an audio file are one kind: engines differ there.
const SENT_KIND: Partial<Record<string, string>> = { image: 'image', video: 'video', file: 'document', document: 'document', audio: 'audio', voice: 'audio' };

/** Whether a message of the account is an agent's reply nobody confirmed. If so, it is recorded as sent. */
export async function confirmReply(
  sessionId: string,
  chatIds: Array<string | null>,
  msg: IncomingMessage,
  log: (m: string, e?: unknown) => void,
): Promise<boolean> {
  const now = Date.now();
  unrecorded = unrecorded.filter(u => u.until > now);
  const at = unrecorded.findIndex(
    u =>
      u.sessionId === sessionId &&
      chatIds.some(c => c !== null && u.chatIds.includes(c)) &&
      u.kind === (SENT_KIND[msg.type] ?? 'text') &&
      u.text === (msg.body ?? '').trim(),
  );
  if (at < 0) return false;
  const [reply] = unrecorded.splice(at, 1);
  await reply.record(msg.id || undefined).catch(err => log('a sent reply could not be recorded', err));
  return true;
}

// What an agent reply is sent as, in order. EVERY attachment with a downloadable URL: one WhatsApp message
// carries one media, so a reply holding several becomes several sends; taking only the first dropped the rest
// silently. Chatwoot models attachments as a has_many on a single message_created, so the multi shape is
// ordinary, not exotic. The host fetches each URL by its SSRF-guarded media-by-URL path, so no bytes cross
// the sandbox. The text rides the FIRST only, so a three-image reply does not repeat it three times. A
// media-only reply (voice note, image, …) has no `content` (#607).
function replyParts(evt: ChatwootWebhookMessage): ReplyPart[] {
  // Chatwoot's editor writes Markdown, whatever the inbox.
  const text = typeof evt.content === 'string' && evt.content.trim() ? mdToWhatsApp(evt.content) : undefined;
  const media: ReplyPart[] = [];
  for (const a of evt.attachments ?? []) {
    if (a?.data_url) media.push({ type: mediaType(a.file_type, a.data_url), mediaUrl: a.data_url });
  }
  if (!text) return media;
  // Audio has no caption: Baileys drops the text it is given with it.
  if (!media.length || media[0].type === 'audio' || media[0].type === 'voice') return [{ type: 'text', text }, ...media];
  return [{ ...media[0], text }, ...media.slice(1)];
}

function mediaType(fileType: string | undefined, url: string): ReplyPart['type'] {
  if (fileType === 'image' || fileType === 'video') return fileType;
  if (fileType !== 'audio') return 'file';
  // The host labels every voice note Opus. Chatwoot records MP3 for an API inbox, and MP3 bytes under that label
  // give the customer a voice note that does not play.
  return /\.(?:ogg|oga|opus)(?:$|[?#])/i.test(url) ? 'voice' : 'audio';
}

// Human handover is driven by the assignee_id transition, NOT by status (status:'open' is not a human
// signal — the adapter itself opens conversations). Assignee set => human; cleared => bot.
// A status change with no human assignee releases a chat only when its stored handover state is closed
// (left there by 0.9.18 or earlier); bot and human states are never touched by status events.
function isBotAssignee(assignee: unknown): boolean {
  return (
    assignee != null &&
    typeof assignee === 'object' &&
    !Array.isArray(assignee) &&
    ((assignee as { type?: unknown }).type === 'agent_bot' ||
      (assignee as { type?: unknown }).type === 'captain_assistant')
  );
}

function eventConversation(
  evt: ChatwootWebhookMessage,
): NonNullable<ChatwootWebhookMessage['conversation']> | ChatwootWebhookMessage {
  return evt.conversation != null && typeof evt.conversation === 'object' && !Array.isArray(evt.conversation)
    ? evt.conversation
    : evt;
}

// When Chatwoot committed the change an event reports, in epoch ms: the `updated_at` entry of
// `changed_attributes`, captured with the change. The payload's own `updated_at` is read when the
// webhook is built, which can be after a later change, so it cannot order two events.
function committedAt(evt: ChatwootWebhookMessage): number | undefined {
  const entry = (Array.isArray(evt.changed_attributes) ? evt.changed_attributes : []).find(
    a => a != null && typeof a === 'object' && 'updated_at' in a,
  )?.['updated_at'];
  const value = entry != null && typeof entry === 'object' && !Array.isArray(entry) ? entry.current_value : undefined;
  const at = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) ? at : undefined;
}

function assigneeChange(evt: ChatwootWebhookMessage): { changed: boolean; assignee: number | undefined } {
  // Guard each element: `changed_attributes` is untrusted parsed JSON, so a non-object entry (e.g. `null`)
  // would make `'assignee_id' in a` throw a TypeError → an endless retry of a signed-but-malformed event.
  const attr = (Array.isArray(evt.changed_attributes) ? evt.changed_attributes : []).find(a => a != null && typeof a === 'object' && 'assignee_id' in a)?.[
    'assignee_id'
  ];
  const conversation = eventConversation(evt);
  if (!attr || typeof attr !== 'object' || Array.isArray(attr)) return { changed: false, assignee: undefined };
  if (Object.hasOwn(attr, 'current_value')) {
    const raw = attr.current_value;
    const valid = typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0;
    return { changed: raw === null || valid, assignee: valid ? (raw as number) : undefined };
  }
  // `current_value` omitted: fall back to `meta.assignee`. A human assignee holds the chat; if a human
  // was previously assigned (`previous_value > 0`) and `meta.assignee` is now null or a bot, release to bot.
  const metaAssignee = (conversation?.meta ?? evt.meta)?.assignee;
  const hasMeta = metaAssignee != null && typeof metaAssignee === 'object' && !Array.isArray(metaAssignee);
  const metaIsBot = hasMeta && isBotAssignee(metaAssignee);
  if (metaAssignee === null || metaIsBot) {
    const prev = (attr as { previous_value?: unknown }).previous_value;
    const hadHuman = typeof prev === 'number' && Number.isSafeInteger(prev) && prev > 0;
    return { changed: hadHuman, assignee: undefined };
  }
  const fallbackId = hasMeta ? metaAssignee.id : undefined;
  const valid = typeof fallbackId === 'number' && Number.isSafeInteger(fallbackId) && fallbackId > 0;
  return { changed: valid, assignee: valid ? (fallbackId as number) : undefined };
}

function statusChanged(evt: ChatwootWebhookMessage): boolean {
  if (evt.event === 'conversation_status_changed') return true;
  if (!Array.isArray(evt.changed_attributes)) return false;
  return evt.changed_attributes.some(a => {
    if (a == null || typeof a !== 'object' || Array.isArray(a) || !('status' in a)) return false;
    const s = a.status;
    if (s == null || typeof s !== 'object' || Array.isArray(s)) return false;
    return !Object.hasOwn(s, 'previous_value') || !Object.hasOwn(s, 'current_value') || s.previous_value !== s.current_value;
  });
}

function unassigned(
  conversation: ChatwootWebhookMessage['conversation'] | ChatwootWebhookMessage | undefined,
  evt: ChatwootWebhookMessage,
): boolean {
  const meta = conversation?.meta ?? evt.meta;
  if (meta == null || typeof meta !== 'object' || Array.isArray(meta) || !Object.hasOwn(meta, 'assignee')) return false;
  return meta.assignee === null || isBotAssignee(meta.assignee);
}

async function applyHandover(deps: OutboundDeps, sessionId: string | undefined, evt: ChatwootWebhookMessage): Promise<void> {
  const conversation = eventConversation(evt);
  const conversationId = conversation?.id;
  const inboxId = evt.inbox?.id ?? conversation?.inbox_id ?? evt.inbox_id;
  if (typeof conversationId !== 'number' || !Number.isSafeInteger(conversationId) || conversationId <= 0 || inboxId !== deps.inboxId) return;
  const { changed, assignee } = assigneeChange(evt);
  const releaseParked = !changed && statusChanged(evt) && unassigned(conversation, evt);
  if (!changed && !releaseParked) return; // never infer human from status alone
  const target = await deps.store.getByConversation(conversationId, sessionId);
  if (!target && deps.store.destination && (await deps.store.hasLegacyConversation(conversationId, sessionId))) {
    throw new Error('Chatwoot mapping must be established in the current destination before this event can be delivered');
  }
  if (!target) return; // the assignee is read when the conversation is linked
  const resolved: HandoverState = changed && assignee ? 'human' : 'bot';
  // Only an assignee change is ordered. A release is decided by the stored state and the payload's own
  // assignee, which is read when the webhook is built and so is the freshest there is.
  const at = changed ? committedAt(evt) : undefined;
  // instanceId in the mapping mirror = sessionId (a session-scoped instance is 1:1 with its session), so
  // inbound's ctx.mappings.upsert and this handover.set address the SAME conversation-mapping row. The lock
  // is on the RAW chatId (not canonicalized): a handover webhook arrives independently of WA session state,
  // and canonicalChatId requires a live engine.
  await deps.lock.run(handoverLock(target.sessionId, target.chatId), async () => {
    const link = await deps.store.getByChat(target.sessionId, target.chatId);
    if (deps.store.destination) {
      if (!link) throw new Error('Chatwoot mapping is incomplete in the current destination');
      if (link.conversationId !== conversationId) return;
    }
    const prevAt = link?.handoverAt;
    if (at !== undefined && typeof prevAt === 'number' && at < prevAt) {
      deps.log(`ignoring stale handover event for conversation ${conversationId} (${at} < ${prevAt})`);
      return;
    }
    const key = { sessionId: target.sessionId, chatId: target.chatId, instanceId: target.sessionId };
    if (releaseParked) {
      const current = await deps.mappings?.get(key);
      if (current?.handoverState !== 'closed') return;
    }
    await deps.handover.set(key, resolved);
    // Record what this conversation now holds, and when. The state is already applied, so a failed
    // write must not make the host retry (and so reorder) this event: it only leaves the next stale
    // delivery unrecognized, as before 0.9.21. Limited to a link that still points at this conversation.
    await deps.store
      .patch(target.sessionId, target.chatId, { handoverState: resolved, ...(at !== undefined ? { handoverAt: at } : {}) }, conversationId)
      .catch(err => deps.log('handover record write failed', err));
  });
}
