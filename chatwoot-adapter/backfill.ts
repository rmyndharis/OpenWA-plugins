import type { ChatSummary, IncomingMessage } from '../types/openwa';
import { relayMessage, ensureConversation, resolvePhone, historyScope, type InboundDeps } from './relay.ts';
import { isBroadcastChat } from './filters.ts';

// Media is inlined only for a read small enough to plausibly fit the host's 30 s per-capability budget.
// Above it the host downloads every blob serially (one Puppeteer round trip each, each separately bounded
// at 30 s) and the whole call times out with the history discarded. There is no cursor on getChatHistory,
// so a larger window is read without media and its newest messages are read once more with it. Older media
// messages relay as placeholderFor() lines, so the conversation's shape survives.
const BACKFILL_MEDIA_MAX_LIMIT = 25;
const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'voice', 'document', 'sticker']);

// Fetch a chat's recent history oldest->newest. Returns `null` when the FETCH FAILED — a capability
// timeout, or an engine without history support (Baileys rejects) — and `[]` when the chat genuinely has
// no history. Callers MUST NOT treat the two alike: consuming a done-marker on a failure loses that
// chat's history permanently, which is exactly the bug this signature exists to prevent.
async function fetchHistory(deps: InboundDeps, sessionId: string, chatId: string): Promise<IncomingMessage[] | null> {
  const inline = deps.backfillLimit <= BACKFILL_MEDIA_MAX_LIMIT;
  try {
    const history = await deps.engine.getChatHistory(sessionId, chatId, deps.backfillLimit, inline);
    // OpenWA 0.34.0 (Baileys): drop HD dual-upload copies here so both lazy backfill and bulk sweep
    // ignore them (and bulk sweep never creates an empty conversation for a window with only HD copies).
    const ordered = history.filter(m => !m.hdCopyOf).sort((a, b) => a.timestamp - b.timestamp);
    return inline || !deps.relayMedia ? ordered : await withRecentMedia(deps, sessionId, chatId, ordered);
  } catch (err) {
    deps.log('history fetch failed', err);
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

// Replay history using destination-conversation delivery markers, so replacing a deleted thread
// imports its context again. One failed post is logged and skipped without aborting the rest. Delivery
// markers land only after a successful post so a transient error stays retryable rather than a
// silent drop. Returns whether every attempted message actually posted — a caller that ignores this and
// records a completed import anyway would durably lose the messages a down Chatwoot rejected, which is
// the exact silent-loss bug this whole marker exists to remove. The caller holds the per-chat lock.
async function replayHistory(
  deps: InboundDeps,
  sessionId: string,
  conversationId: number,
  ordered: IncomingMessage[],
  excludeMessageId?: string,
): Promise<boolean> {
  let allPosted = true;
  for (const msg of ordered) {
    // An id-less live message cannot be told apart from id-less history, so excluding `''` skips them
    // all rather than posting the live one twice. An empty id is never a dedup key.
    const identifiable = Boolean(msg.id);
    if (msg.id === excludeMessageId) continue;
    if (identifiable && (await deps.store.hasSeen('wa', msg.id, historyScope(sessionId, conversationId)))) continue;
    try {
      await relayMessage(deps, sessionId, conversationId, msg, msg.fromMe ? 'outgoing' : 'incoming');
      if (identifiable) await deps.store.markSeen('wa', msg.id, sessionId);
    } catch (err) {
      deps.log('a history message could not be posted', err);
      allPosted = false;
    }
  }
  return allPosted;
}

// Lazy per-conversation backfill: fetch + replay this chat's history into its (already-created)
// conversation. Returns false when the fetch failed OR when any message failed to post — either way the
// caller must retry later, never record a completed import. A genuinely empty history (nothing to post)
// is a successful no-op. markSeen dedup makes a retry cheap: only the messages that failed post again.
export async function backfillHistory(
  deps: InboundDeps,
  sessionId: string,
  chatId: string,
  conversationId: number,
  excludeMessageId?: string,
): Promise<boolean> {
  const ordered = await fetchHistory(deps, sessionId, chatId);
  if (ordered === null) return false;
  return replayHistory(deps, sessionId, conversationId, ordered, excludeMessageId);
}

// In-memory guard so rapid successive inbounds can't launch the one-time sweep twice for a session.
const bulkInFlight = new Set<string>();

// One-time bulk sweep (opt-in): for every existing chat WITH history, create a Chatwoot conversation and
// backfill it. History is fetched BEFORE ensureConversation, so a chat with no fetchable history (or an
// engine without history support) never creates an empty conversation. Sequential and best-effort — a
// per-chat failure never aborts the sweep. Runs once per session behind a durable marker + the in-flight
// guard.
export async function backfillAllChats(deps: InboundDeps, sessionId: string): Promise<void> {
  // Add to the in-flight set BEFORE the first await, so a concurrent call from a rapid second inbound
  // sees it synchronously and bails — otherwise both could pass the durable-marker check and double-sweep.
  const sweepKey = JSON.stringify([deps.store.destination, sessionId]);
  if (bulkInFlight.has(sweepKey)) return;
  bulkInFlight.add(sweepKey);
  try {
    if (await deps.store.isBulkBackfilled(sessionId)) return;
    const chats = (await deps.engine.getChats(sessionId)) as ChatSummary[];
    // An empty list is what the engine returns while it is still warming up, and marking the sweep done
    // on it retires bulk backfill permanently for this session — the marker is durable. Leave it unset
    // so the next enable tries again.
    if (!Array.isArray(chats) || chats.length === 0) {
      deps.log('chatwoot-adapter: no chats returned; leaving bulk backfill unmarked for a later attempt');
      return;
    }
    for (const chat of chats) {
      if (chat.isGroup && !deps.relayGroups) continue;
      // The same exclusion the live relay makes, applied here too: the engine's chat list carries
      // followed channels and broadcast entries alongside real conversations, and neither adapter
      // filters them out. Without this the one-time sweep is a second door for exactly the junk
      // contacts and conversations shouldRelayInbound refuses, created in bulk on first enable.
      if (isBroadcastChat(chat.id)) continue;
      await deps.lock.run(`${sessionId}:${chat.id}`, async () => {
        try {
          const ordered = await fetchHistory(deps, sessionId, chat.id);
          // null (fetch failed) and [] (no history) both skip: never create an empty Chatwoot
          // conversation, and never post a partial import. A failed chat is picked up later by the lazy
          // path, which counts its own attempts.
          if (!ordered?.length) return;
          // chat.id is already the neutral JID on this path (anti-corruption layer), so the phone can be
          // resolved from it without an engine call. Groups skip (no MSISDN); a cold @lid stays no-phone.
          const conversationId = await ensureConversation(deps, sessionId, chat.id, {
            // OpenWA 0.31.0: a Baileys privacy-id chat with no name of its own lists name '' and, when the
            // session can map the id, its phone digits. Title it by the phone, else by the id.
            name: chat.name || chat.phone || chat.id,
            phone: resolvePhone({ isGroup: chat.isGroup, senderPhone: chat.phone }, chat.id),
          });
          const allPosted = await replayHistory(deps, sessionId, conversationId, ordered);
          // Share the lazy path's marker — but only when every message actually posted. A sweep that hit a
          // down Chatwoot partway through must not record a completed import, or the unposted messages are
          // lost for good instead of being picked up (and counted) by the lazy path's own retry budget.
          if (allPosted) await deps.store.patch(sessionId, chat.id, { backfillDone: true });
        } catch (err) {
          deps.log('bulk backfill of a chat failed', err);
        }
      });
    }
    await deps.store.setBulkBackfilled(sessionId);
  } catch (err) {
    deps.log('bulk backfill sweep failed', err);
  } finally {
    bulkInFlight.delete(sweepKey);
  }
}
