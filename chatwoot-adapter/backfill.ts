import type { ChatSummary, IncomingMessage } from '../types/openwa';
import { findLink, historyScope, isRelayed, lockChat, mark, MEDIA_TYPES, relayMessage, resolveConversation, type InboundDeps } from './relay.ts';
import { SEEN_TTL_MS, type ChatLink } from './mapping-store.ts';
import { isBroadcastChat } from './filters.ts';
import { withHeldMedia } from './held-media.ts';
import { isAway, mustWait } from './retry.ts';
import { errorText } from './send-outcome.ts';

// Media is inlined only for a read small enough to plausibly fit the host's 30 s per-capability budget.
// Above it the host downloads every blob serially (one Puppeteer round trip each, each separately bounded
// at 30 s) and the whole call times out with the history discarded. There is no cursor on getChatHistory,
// so a larger window is read without media and its newest messages are read once more with it. Older media
// messages relay as placeholderFor() lines, so the conversation's shape survives.
const BACKFILL_MEDIA_MAX_LIMIT = 25;

// A chat's history import gets a bounded number of tries. Backfill runs inside the per-chat lock and
// BEFORE the live relay, so an unbounded retry would add a full 30 s capability timeout to every inbound
// message on a chat that can never be imported.
export const MAX_BACKFILL_ATTEMPTS = 3;

/**
 * What a try counts for, by the reasons why messages are missing after it. One in which Chatwoot could only not take
 * some of them now counts less, but it counts: that may be for good, as when a firewall blocks the text of one.
 */
export const attemptCost = (failures: unknown[]): number => (failures.every(err => mustWait(err)) ? 0.25 : 1);

/**
 * Whether the history of a chat is still to be imported.
 *
 * `=== false` and not `!backfillDone`: the marker must be POSITIVELY present. Every link this version
 * writes starts with `backfillDone: false`, so absent means the mapping predates the marker, a chat an
 * earlier release already handled, which must be left alone.
 *
 * An import leaves out what has a marker, and markers live for three days. In a chat linked before that, as when the
 * import is switched on later, it would post the older messages a second time. A link that does not say when it was
 * made (0.9.31) is left alone as well, unless an attempt shows that the import was on from the start.
 */
export function importPending(link: ChatLink): boolean {
  const attempts = link.backfillAttempts ?? 0;
  const recent = link.linkedAt === undefined ? attempts > 0 : Date.now() - link.linkedAt < SEEN_TTL_MS;
  return link.backfillDone === false && attempts < MAX_BACKFILL_ATTEMPTS && recent;
}

const UNSUPPORTED = /not supported by the active engine/i;

// Fetch a chat's recent history oldest->newest. Returns `null` when the FETCH FAILED, e.g. a capability
// timeout, and `[]` when the chat genuinely has no history. Callers MUST NOT treat the two alike: consuming
// a done-marker on a failure loses that chat's history permanently, which is exactly the bug this signature
// exists to prevent. Throws for an engine without history support (Baileys).
async function fetchHistory(deps: InboundDeps, sessionId: string, chatId: string): Promise<IncomingMessage[] | null> {
  const small = deps.backfillLimit <= BACKFILL_MEDIA_MAX_LIMIT;
  try {
    const history = await deps.engine.getChatHistory(sessionId, chatId, deps.backfillLimit, small && deps.relayMedia);
    // The copies of a photo or video in another quality are dropped here, and own messages the settings exclude, so
    // that a chat with nothing else gets no empty conversation.
    const ordered = history.filter(m => !m.hdCopyOf && (deps.relayOwnMessages || !m.fromMe)).sort((a, b) => a.timestamp - b.timestamp);
    return small || !deps.relayMedia ? ordered : await withRecentMedia(deps, sessionId, chatId, ordered);
  } catch (err) {
    deps.log('history fetch failed', err);
    if (UNSUPPORTED.test(errorText(err))) throw err;
    return null;
  }
}

// Give the newest messages of a window read without media their attachments. A failure here keeps the
// placeholders: the history was read, so it still imports.
async function withRecentMedia(
  deps: InboundDeps,
  sessionId: string,
  chatId: string,
  ordered: IncomingMessage[],
): Promise<IncomingMessage[]> {
  if (!ordered.slice(-BACKFILL_MEDIA_MAX_LIMIT).some(m => MEDIA_TYPES.has(m.type))) return ordered;
  try {
    const recent = await deps.engine.getChatHistory(sessionId, chatId, BACKFILL_MEDIA_MAX_LIMIT, true);
    const media = new Map(recent.filter(m => m.id && m.media).map(m => [m.id, m.media]));
    return ordered.map(m => (media.has(m.id) ? { ...m, media: media.get(m.id) } : m));
  } catch (err) {
    deps.log('recent attachments could not be read; they import as placeholders', err);
    return ordered;
  }
}

// Counts the files of a whole window, which wait here while its messages are posted one after the other. `messages`
// is emptied, so that a file which found no room is not kept by it.
function withHeldWindow<T>(
  messages: IncomingMessage[],
  work: (window: IncomingMessage[]) => Promise<T>,
  window: IncomingMessage[] = [],
): Promise<T> {
  const next = messages.shift();
  return next ? withHeldMedia(next, msg => withHeldWindow(messages, work, [...window, msg])) : work(window);
}

// Replay history using destination-conversation delivery markers, so replacing a deleted thread
// imports its context again. A message that fails is logged and skipped without aborting the rest, and leaves
// no marker. Returns whether every message is in Chatwoot: a caller that ignores this and
// records a completed import anyway would durably lose the others. Throws when Chatwoot is away or the conversation
// was deleted, because the rest would fail too. The caller holds the per-chat lock.
async function replayHistory(
  deps: InboundDeps,
  sessionId: string,
  conversationId: number,
  ordered: IncomingMessage[],
  failures: unknown[],
): Promise<boolean> {
  let allPosted = true;
  // An import that a stop of the plugin cut short can have posted a message without learning of it.
  const posted = new Set(ordered.length ? await deps.client.sourceIds(conversationId) : null);
  for (const msg of ordered) {
    if (msg.id && deps.store.isQueued(sessionId, msg.id)) continue; // comes by itself, and with its file
    if (posted.has(msg.id)) {
      await mark(deps, 'wa', msg.id, historyScope(sessionId, conversationId));
      continue;
    }
    try {
      await relayMessage(deps, sessionId, conversationId, msg, msg.fromMe ? 'outgoing' : 'incoming');
    } catch (err) {
      // The post can have arrived and only its answer be lost.
      const relayed = await isRelayed(deps, sessionId, conversationId, msg, true);
      if (relayed) continue;
      if (relayed === null) throw err;
      deps.log('a history message could not be posted', err);
      failures.push(err);
      allPosted = false;
    }
  }
  return allPosted;
}

// The event of a message arrives within this time, a file it has to download included.
const OWN_EVENT_MS = 60_000;

/**
 * Lazy per-conversation backfill: posts this chat's recent history into its (already-created) conversation, and
 * `relayLive` posts the message that brought it about, `live`, at its place in it. What came after that message has an
 * event of its own, which also brings its file, unless the plugin was off in the meantime.
 *
 * Returns false when the history could not be read or a message is missing: the caller must retry later, never record
 * a completed import. A genuinely empty history is a successful no-op. The markers make a retry cheap: only the
 * messages that failed post again. `failures` receives the reasons, none when Chatwoot went away.
 */
export async function backfillHistory(
  deps: InboundDeps,
  sessionId: string,
  chatId: string,
  conversationId: number,
  live?: IncomingMessage,
  relayLive: () => Promise<void> = async () => {},
  failures: unknown[] = [],
): Promise<boolean> {
  const ordered = await fetchHistory(deps, sessionId, chatId).catch(() => null);
  if (!ordered) {
    failures.push('unreadable');
    await relayLive();
    return false;
  }
  return withHeldWindow(ordered, async window => {
    const replay = (part: IncomingMessage[]) =>
      replayHistory(deps, sessionId, conversationId, part, failures).catch(err => {
        deps.log('the history import of a chat stopped', err);
        return false;
      });
    if (!live) return replay(window);
    // The engine may not list the live message yet.
    const own = live.id ? window.findIndex(m => m.id === live.id) : -1;
    const at = own >= 0 ? own : window.findIndex(m => m.timestamp > live.timestamp);
    // An id-less live message cannot be told apart from id-less history, so these are all left out rather than
    // posting the live one twice.
    const others = (part: IncomingMessage[]) => part.filter(m => m.id !== live.id);
    const before = await replay(others(at < 0 ? window : window.slice(0, at)));
    await relayLive();
    const missed = others(at < 0 ? [] : window.slice(at)).filter(m => Date.now() - m.timestamp * 1000 > OWN_EVENT_MS);
    return (await replay(missed)) && before;
  });
}

// Between two passes of the bulk sweep, and between two tries of a chat that has failed twice.
export const IMPORT_PAUSE_MS = 5 * 60_000;

// One-time bulk sweep (opt-in): for every existing chat WITH history, create a Chatwoot conversation and
// backfill it. Sequential; a chat that fails is left to the next pass, for as many as MAX_BACKFILL_ATTEMPTS allows it.
// When Chatwoot or the engine is away, or the settings changed, the pass ends. Every message calls this, so the next one
// after a pause goes on with the chats that are missing. Runs once per session behind a durable marker.
export async function backfillAllChats(deps: InboundDeps, sessionId: string): Promise<void> {
  const sweepKey = JSON.stringify([deps.store.destination, sessionId]);
  const sweep = deps.sweeps.get(sweepKey) ?? { tries: new Map<string, number>(), nextAt: 0 };
  if (Date.now() < sweep.nextAt) return;
  // BEFORE the first await, so a concurrent call from a rapid second inbound sees it synchronously and bails.
  deps.sweeps.set(sweepKey, sweep);
  sweep.nextAt = Infinity;
  let over = false;
  try {
    over = await deps.store.isBulkBackfilled(sessionId);
    if (over) return;
    const chats = (await deps.engine.getChats(sessionId)) as ChatSummary[];
    // An empty list is what the engine returns while it is still warming up, and marking the sweep done
    // on it retires bulk backfill permanently for this session — the marker is durable. Leave it unset
    // so a later message tries again.
    if (!Array.isArray(chats) || chats.length === 0) {
      deps.log('chatwoot-adapter: no chats returned; leaving bulk backfill unmarked for a later attempt');
      return;
    }
    let waiting = false;
    for (const chat of chats) {
      if (chat.isGroup && !deps.relayGroups) continue;
      // The same exclusion the live relay makes, applied here too: the engine's chat list carries
      // followed channels and broadcast entries alongside real conversations, and neither adapter
      // filters them out. Without this the one-time sweep is a second door for exactly the junk
      // contacts and conversations shouldRelayInbound refuses, created in bulk on first enable.
      if (isBroadcastChat(chat.id)) continue;
      const tried = sweep.tries.get(chat.id) ?? 0;
      if (tried >= MAX_BACKFILL_ATTEMPTS) continue;
      const failures: unknown[] = [];
      let incomplete: string | null = chat.id;
      try {
        incomplete = await lockChat(deps, sessionId, chat.id, canonical => importChat(deps, sessionId, chat, canonical, failures));
      } catch (err) {
        over = UNSUPPORTED.test(errorText(err));
        if (over || isAway(err)) {
          deps.log(over ? 'no bulk backfill: the engine has no chat history to import' : 'bulk backfill stopped; the missing chats follow later', err);
          return;
        }
        deps.log('bulk backfill of a chat failed', err);
        failures.push(err);
      }
      // A chat that is complete, or has no history, is left out of the next passes.
      const tries = incomplete === null ? MAX_BACKFILL_ATTEMPTS : tried + attemptCost(failures);
      sweep.tries.set(chat.id, tries);
      if (tries < MAX_BACKFILL_ATTEMPTS) waiting = true;
      else if (incomplete !== null) deps.onBackfillExhausted(incomplete);
    }
    if (waiting) return;
    await deps.store.setBulkBackfilled(sessionId);
    over = true;
  } catch (err) {
    deps.log('bulk backfill sweep failed', err);
  } finally {
    if (!over) sweep.nextAt = Date.now() + IMPORT_PAUSE_MS;
  }
}

// One chat of the bulk sweep. Returns null, or when some of its history is not in Chatwoot yet, the id the chat is linked
// under; `failures` receives why.
async function importChat(
  deps: InboundDeps,
  sessionId: string,
  chat: ChatSummary,
  canonical: string | null,
  failures: unknown[],
): Promise<string | null> {
  const known = await findLink(deps, sessionId, chat.id, canonical);
  if (known && !importPending(known.link)) return null;
  // History is fetched BEFORE resolveConversation: null (fetch failed) and [] (no history) both skip, so neither
  // creates an empty Chatwoot conversation.
  const ordered = await fetchHistory(deps, sessionId, chat.id);
  if (!ordered) failures.push('unreadable');
  if (!ordered?.length) return ordered ? null : (known?.key ?? chat.id);
  return withHeldWindow(ordered, async window => {
    const { key, link } = await resolveConversation(deps, sessionId, chat.id, canonical, {
      // OpenWA 0.31.0: a Baileys privacy-id chat with no name of its own lists name '' and, when the
      // session can map the id, its phone digits. Title it by the phone, else by the id.
      name: chat.name || chat.phone || chat.id,
      isGroup: chat.isGroup,
      senderPhone: chat.phone,
    });
    if (!importPending(link)) return null;
    // Share the lazy path's marker, but only when every message actually posted.
    if (!(await replayHistory(deps, sessionId, link.conversationId, window, failures))) return key;
    await deps.store.patch(sessionId, key, { backfillDone: true });
    deps.onBackfillDone(key);
    return null;
  });
}
