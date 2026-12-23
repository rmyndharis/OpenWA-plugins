import type { IncomingMessage } from '../types/openwa';
import { shouldRelayInbound } from './filters.ts';
import {
  chatNames, isRelayed, lockChat, refreshContact, relayMessage, relayOwn, replaceConversation, resolveConversation, type InboundDeps,
} from './relay.ts';
import { attemptCost, backfillHistory, IMPORT_PAUSE_MS, importPending, MAX_BACKFILL_ATTEMPTS } from './backfill.ts';
import { arrivalTime, isAway, MAX_PENDING_RETRIES, MAX_RETRY_ATTEMPTS, mustWait, relayWaiting, slimForRetry } from './retry.ts';
import type { RequestError } from './chatwoot-client.ts';
import type { StoredLink } from './mapping-store.ts';

export type { InboundDeps };

// The resolve + backfill + relay core that THROWS on failure. Runs under the chat's lock (lockChat), which
// also looked up `canonical`.
async function relayInbound(
  deps: InboundDeps,
  sessionId: string,
  msg: IncomingMessage,
  canonical: string | null,
  attempts?: number,
): Promise<void> {
  // For a second report of the message, and for an import, which leaves out what was relayed live. Neither is worth the
  // message when the marker cannot be stored.
  if (msg.id) await deps.store.markSeen('wa', msg.id, sessionId).catch(err => deps.log('a message could not be marked as seen', err));
  const contact = {
    name: msg.isGroup ? `Group ${msg.chatId}` : msg.contact?.pushName || msg.contact?.name || msg.senderPhone || msg.chatId,
    isGroup: msg.isGroup,
    senderPhone: msg.senderPhone,
  };
  let thread = await resolveConversation(deps, sessionId, msg.chatId, canonical, contact);
  if (!thread.isNew) await refreshContact(deps, sessionId, msg, thread.link, thread.key, canonical ?? msg.chatId);
  try {
    await relayWithHistory(deps, sessionId, msg, thread, attempts);
  } catch (err) {
    if (!(err as Partial<RequestError> | null)?.gone) throw err;
    thread = await replaceConversation(deps, sessionId, thread, canonical, contact);
    // The history went with the deleted conversation, so a new one gets it again under the same gate.
    await relayWithHistory(deps, sessionId, msg, thread);
  }
}

/**
 * Relays a message, unless the settings have changed since it was queued and exclude it now. `attempts` is for one that
 * waits in the queue: how often Chatwoot has refused it.
 */
export async function deliver(
  deps: InboundDeps,
  sessionId: string,
  msg: IncomingMessage,
  canonical: string | null,
  attempts?: number,
): Promise<void> {
  if (msg.isGroup && !deps.relayGroups) return;
  if (msg.fromMe && !deps.relayOwnMessages) return;
  try {
    await (msg.fromMe ? relayOwn : relayInbound)(deps, sessionId, msg, canonical, attempts);
  } catch (err) {
    deps.onRelayError(err);
    throw err;
  }
}

/**
 * Relays a message after the earlier ones of its chat, AT LEAST ONCE: it is stored first and deleted when Chatwoot has
 * it, so neither a failure nor a stop of the plugin loses it. What is left in the queue is retried by retry.ts.
 * `skip` tells whether it is one Chatwoot has already, an agent's reply.
 */
export async function relayQueued(deps: InboundDeps, sessionId: string, msg: IncomingMessage, skip: Promise<boolean> = Promise.resolve(false)): Promise<void> {
  // An oversized media blob is stripped so a huge value can't be rejected by the storage layer; a retry then posts a
  // placeholder.
  const entry = { sessionId, chatId: msg.chatId, msg: slimForRetry(msg), enqueuedAt: arrivalTime() };
  const held = skip.then(known => (known ? null : deps.store.holdRetry(entry, MAX_PENDING_RETRIES)));
  await lockChat(deps, sessionId, msg.chatId, async canonical => {
    const key = await held;
    if (await skip) return;
    let attempts = 0;
    try {
      // The marker is NOT the "relayed" signal: it says that a report of this message came before, whose own relay or
      // queue entry carries it. Scoped by session so two tenants' WA message ids can't collide in the shared plugin store.
      if (!(msg.id && (await deps.store.hasSeen('wa', msg.id, sessionId)))) {
        // One that failed on its own account (relayWaiting) does not hold up the others: only the drain tries it again.
        const names = await chatNames(deps, sessionId, msg.chatId, canonical);
        const { destination } = deps.store;
        for (const e of deps.store.waitingRetries()) {
          if (e.sessionId !== sessionId || !names.has(e.chatId) || e.attempts > 0 || e.destination !== destination) continue;
          await relayWaiting(deps, e.key, earlier => deliver(deps, sessionId, earlier.msg, canonical, earlier.attempts));
        }
        await deliver(deps, sessionId, msg, canonical).catch(err => {
          if (!mustWait(err)) attempts = 1;
          throw err;
        });
      }
      if (key) await deps.store.deleteRetry(key).catch(err => deps.log('deleteRetry after a successful relay failed', err));
      if (key) deps.store.releaseRetry(key);
    } catch (err) {
      deps.log('relay failed; queued for retry', err);
      deps.onRelayError(err);
      if (key) {
        deps.store.releaseRetry(key);
        if (attempts) await deps.store.bumpRetryAttempts(key, attempts).catch(e => deps.log('a failed attempt could not be counted', e));
        return;
      }
      const dropped = await deps.store.enqueueRetry({ ...entry, attempts }, MAX_PENDING_RETRIES).catch(e => {
        // The enqueue itself failed, so the message is gone. Report it: the retry queue cannot count an
        // entry that was never written, so this is invisible to healthCheck otherwise.
        deps.onInboundLost(e);
        return 0;
      });
      if (dropped) deps.log(`retry queue full; dropped the ${dropped} oldest pending message(s)`);
    }
  });
}

// WhatsApp → Chatwoot, for what the contacts write.
export async function handleInbound(
  deps: InboundDeps,
  sessionId: string,
  source: string,
  msg: IncomingMessage,
): Promise<void> {
  if (shouldRelayInbound(msg, source, deps.relayGroups)) await relayQueued(deps, sessionId, msg);
}

// The import marker is bookkeeping; the message is the product. A rejected write must cost at most one
// redundant import on the next message. Unguarded it threw past relayMessage, so a perfectly relayable
// message became a retry-queue entry whose drain re-ran the whole 30 s import behind it. Mirrors refreshContact.
async function recordBackfill(
  deps: InboundDeps,
  sessionId: string,
  key: string,
  patch: { backfillDone?: boolean; backfillAttempts?: number },
): Promise<void> {
  try {
    await deps.store.patch(sessionId, key, patch);
  } catch (err) {
    deps.log('backfill marker write failed', err);
  }
}

// Posts a message, and when the link of its chat says that is still to be done, imports the chat's history around it
// and records the outcome. The thread then reads chronologically, and the message's quote resolves against a
// just-posted source_id.
//
// The trigger is the stored marker, NOT "the conversation was just created". The old derivation could
// only ever fire once: a failed fetch left the conversation in place, so every later message saw
// created=false and the chat never got its history.
async function relayWithHistory(deps: InboundDeps, sessionId: string, msg: IncomingMessage, { key, link }: StoredLink, attempts?: number): Promise<void> {
  // Asked first, because reading the history takes long and is in vain while Chatwoot is away.
  if (attempts !== undefined && (await isRelayed(deps, sessionId, link.conversationId, msg, true))) return;
  const relay = () => relayMessage(deps, sessionId, link.conversationId, msg, 'incoming');
  if (!(deps.backfillLimit > 0 && importPending(link))) return relay();
  const pause = JSON.stringify([deps.store.destination, sessionId, link.conversationId]);
  const last = deps.importPauses.get(pause) ?? { until: 0, stuck: false };
  const paused = Date.now() < last.until;
  // A message in the pause goes out alone. When Chatwoot did not take that of the last try either, one that waited shows,
  // once it gets through, that messages are taken again, and brings the history after it.
  if (paused && (attempts === undefined || !last.stuck)) return relay();
  // The last tries of a message Chatwoot goes on refusing come before the history, which each would read again.
  const first = paused || attempts === MAX_RETRY_ATTEMPTS - 1;
  if (first) await relay();
  let failure: { err: unknown } | undefined;
  const missing: unknown[] = [];
  const complete = await backfillHistory(
    deps, sessionId, msg.chatId, link.conversationId, msg,
    async () => {
      if (!first) await relay().catch(err => void (failure = { err }));
    },
    missing,
  );
  if (complete) {
    await recordBackfill(deps, sessionId, key, { backfillDone: true });
    deps.onBackfillDone(key);
  } else if (!isAway(failure?.err)) {
    // While Chatwoot does not take the new message either, the import loses no attempt, as the message loses none.
    const stuck = mustWait(failure?.err);
    if (!stuck) {
      const next = (link.backfillAttempts ?? 0) + attemptCost(missing);
      await recordBackfill(deps, sessionId, key, { backfillAttempts: next });
      if (next >= MAX_BACKFILL_ATTEMPTS) deps.onBackfillExhausted(key);
    }
    // The next message brings the second try, so that a short failure leaves the thread in order. More of them in a row
    // would hold up every message of the chat.
    const again = link.backfillAttempts || deps.importPauses.has(pause);
    deps.importPauses.set(pause, { until: again ? Date.now() + IMPORT_PAUSE_MS : 0, stuck });
  }
  if (failure) throw failure.err;
}
