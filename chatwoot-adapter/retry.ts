import type { IncomingMessage } from '../types/openwa';
import type { MappingStore, QueuedMessage, RetryEntry } from './mapping-store.ts';
import type { RequestError } from './chatwoot-client.ts';
import { isBroadcastChat } from './filters.ts';
import { ChatUnresolved, lockChat, type InboundDeps } from './relay.ts';

// How often the retry queue is drained; how many times a message is retried before it's dead-lettered;
// and the max pending entries kept (older ones are dropped on overflow to bound ctx.storage).
export const RETRY_INTERVAL_MS = 30_000;
export const MAX_RETRY_ATTEMPTS = 5;
/** Messages that wait longer make the plugin unhealthy. */
export const RETRY_PATIENCE_MS = MAX_RETRY_ATTEMPTS * RETRY_INTERVAL_MS;
// An attempt counts only when Chatwoot refuses the message itself, so an entry waits through an outage (mustWait)
// and while no config resolves for its session (see the skip in drainRetries). Message content must not sit in storage
// for good, so an entry older than this is dropped like a dead letter, relayed or not.
export const RETRY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// Cap the media blob persisted per queued entry. A larger blob is stripped (retried as a placeholder)
// rather than stored, so a queued entry stays small enough to persist. ~200 KB base64 ≈ ~150 KB binary,
// which still covers a typical WhatsApp photo faithfully.
export const RETRY_MAX_MEDIA_B64 = 200_000;
// These two are a PAIR: the queue's worst case is MAX_PENDING_RETRIES × RETRY_MAX_MEDIA_B64, and it has to
// fit inside the host's 50 MiB per-plugin storage quota alongside the chat mappings and dedup buckets.
// 80 × 200 KB ≈ 16 MiB leaves room for both. Before raising either, redo that multiplication: overshooting
// the quota does not merely fill it, it makes `storage.set` REJECT, and a rejected enqueue is a message
// that was already marked seen and is now gone (see handleInbound). The pre-0.6.0 pairing was 500 ×
// 700 KB ≈ 350 MiB — seven times the whole quota, so a media backlog silently hit that wall at ~74 entries,
// far below the 500 the drop-oldest policy was written to defend.
export const MAX_PENDING_RETRIES = 80;

// Return a copy safe to persist in the retry queue: an oversized media blob is dropped (marked omitted)
// so the retry posts a type placeholder instead of failing to persist. Small media is kept for a faithful
// retry. An order's token, a single-order credential the relay never renders, is never stored. Pure.
export function slimForRetry(input: IncomingMessage): IncomingMessage {
  const msg = input.order?.token ? { ...input, order: { orderId: input.order.orderId } } : input;
  const media = msg.media;
  if (media?.data && media.data.length > RETRY_MAX_MEDIA_B64) {
    return { ...msg, media: { ...media, data: undefined, omitted: true } };
  }
  return msg;
}

let lastArrival = 0;
/** The time a message came in. No two are the same, so the queue can keep their order. */
export function arrivalTime(): number {
  const now = Date.now();
  // A burst runs a little ahead of the clock. More than a minute says that the clock was set back.
  return (lastArrival = now > lastArrival || lastArrival - now > 60_000 ? now : lastArrival + 1);
}

/**
 * Whether a message failed for a reason that is not its own: no answer from Chatwoot, one that says it cannot serve
 * anybody now, or a gateway that cannot name the chat. Such a message waits, and costs no attempt. A 404 of Chatwoot
 * itself (`gone`) does cost one: the replacement of a deleted conversation has failed as well by then, and each try
 * can make one more.
 */
export function mustWait(err: unknown): boolean {
  if (err instanceof ChatUnresolved) return true;
  const { status, gone } = (err ?? {}) as Partial<RequestError>;
  return status !== undefined && !gone && (status < 400 || status >= 500 || [401, 403, 404, 408, 429].includes(status));
}

/** Whether it failed because nothing gets through now, so that the next message would fail as well. */
export function isAway(err: unknown): boolean {
  const { reachable, status } = (err ?? {}) as Partial<RequestError>;
  return mustWait(err) && (!reachable || status === 429);
}

export interface DrainDeps extends Pick<InboundDeps, 'lock' | 'engine' | 'log'> {
  store: MappingStore;
}

/**
 * Tries a waiting message again, under the lock of its chat, and takes it out of the queue once Chatwoot has it or has
 * refused it `maxAttempts` times. Throws when Chatwoot is away, and then the later ones of its chat wait as well. One
 * that has to wait although Chatwoot answers, for a firewall that blocks its text or a file Chatwoot cannot store,
 * holds up no other: it counts as tried before, but is not given up. Returns whether it was given up.
 */
export async function relayWaiting(
  deps: Pick<DrainDeps, 'store' | 'log'>,
  key: string,
  relay: (entry: RetryEntry) => Promise<void>,
  maxAttempts = MAX_RETRY_ATTEMPTS,
): Promise<boolean> {
  const e = await deps.store.getRetry(key);
  if (!e) return false; // relayed meanwhile
  try {
    // The live relay refuses these chats and copies before they are queued, but a version from before that can have left
    // one here, and relaying it would make the very contact and conversation the exclusion prevents. It is dropped
    // rather than kept, because it can never become relayable.
    if (!isBroadcastChat(e.chatId) && !e.msg.hdCopyOf) await relay(e);
  } catch (err) {
    // Without an id nobody can tell whether Chatwoot has the message from an earlier post, so its posts stay limited.
    const waits = mustWait(err) && (e.msg.id || err instanceof ChatUnresolved);
    if (waits && isAway(err)) throw err;
    const attempts = Math.min(e.attempts + 1, waits ? maxAttempts - 1 : maxAttempts);
    if (attempts < maxAttempts) {
      await deps.store.bumpRetryAttempts(key, attempts);
      return false;
    }
    deps.log(`message dead-lettered after ${attempts} attempts`, err);
    await deps.store.deleteRetry(key);
    return true;
  }
  // Delete OUTSIDE the try: a storage.delete failure after a SUCCESSFUL post must not be caught as a
  // relay failure (which would bump attempts). The next pass finds the message relayed and only deletes it.
  await deps.store.deleteRetry(key).catch(err => deps.log('deleteRetry after a successful relay failed', err));
  return false;
}

// Drain the retry queue, oldest message first: re-relay each queued message under its per-chat lock (so it
// serializes with a concurrent live one of the same chat). When Chatwoot is away for one, the later ones of its chat
// wait until the next pass. After a second such chat the pass leaves out the session. The
// next one starts with other chats, so two that Chatwoot always fails on do not keep the rest.
// `relay` re-posts the message and throws on failure. Returns how many were dead-lettered this run, for the plugin
// health check. `canRelay` gates an entry before any of that: see the note at the skip below.
export async function drainRetries(
  deps: DrainDeps,
  relay: (sessionId: string, chatId: string, msg: IncomingMessage, canonical: string | null, attempts: number) => Promise<void>,
  maxAttempts: number,
  canRelay: (sessionId: string, destination?: string) => boolean = () => true,
  nowMs: number = Date.now(),
): Promise<{ deadLettered: number }> {
  await deps.store.syncRetries();
  let deadLettered = 0;
  const failing = new Set<string>(); // sessions with one chat that waits
  const skipped = new Set<string>(); // chats, as `session chat`, and sessions
  const chatOf = (e: QueuedMessage): string => `${e.sessionId} ${e.chatId}`;
  const failures = new Map<string, number>();
  const waiting = deps.store.waitingRetries();
  for (const e of waiting) failures.set(chatOf(e), Math.max(failures.get(chatOf(e)) ?? 0, e.failures));
  for (const queued of waiting.sort((a, b) => failures.get(chatOf(a))! - failures.get(chatOf(b))!)) {
    const { key, sessionId, chatId, destination, enqueuedAt } = queued;
    // Before the canRelay skip: the entries that sit longest are the ones it passes over. An entry without
    // a usable enqueuedAt cannot show its age, so it goes too.
    if (!(nowMs - enqueuedAt <= RETRY_MAX_AGE_MS)) {
      deps.log(`message dropped after ${RETRY_MAX_AGE_MS / 86_400_000} days in the retry queue`);
      await deps.store.deleteRetry(key);
      deadLettered++;
      continue;
    }
    // ctx.storage is plugin-GLOBAL, so this queue holds EVERY session's entries while the tick that
    // drains it runs outside any hook dispatch, the one place a per-session config resolves. An entry
    // whose session the caller cannot resolve a config for is left exactly as it is: not relayed (that
    // would post it to whichever Chatwoot the base config names) and not bumped (the message cannot fix
    // the condition, and maxAttempts ticks of that would dead-letter it). It drains on a later tick,
    // once that session has dispatched a hook again.
    const chat = chatOf(queued);
    if (skipped.has(sessionId) || skipped.has(chat) || !canRelay(sessionId, destination)) continue;
    try {
      await lockChat(deps, sessionId, chatId, async canonical => {
        if (!canRelay(sessionId, destination)) return;
        if (await relayWaiting(deps, key, e => relay(e.sessionId, e.chatId, e.msg, canonical, e.attempts), maxAttempts)) deadLettered++;
      });
    } catch (err) {
      if (!mustWait(err)) deps.log('a queued message could not be tried again', err);
      skipped.add(chat);
      queued.failures++;
      if (err instanceof ChatUnresolved) continue;
      if (failing.has(sessionId)) skipped.add(sessionId);
      failing.add(sessionId);
    }
  }
  return { deadLettered };
}
