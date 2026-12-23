import { test } from 'node:test';
import assert from 'node:assert/strict';
import { drainRetries, slimForRetry, RETRY_MAX_AGE_MS, RETRY_MAX_MEDIA_B64 } from './retry.ts';
import { MappingStore } from './mapping-store.ts';
import { KeyedAsyncLock } from './chat-lock.ts';
import type { PluginStorage, PluginMappingsCapability, IncomingMessage, PluginEngineReadCapability } from '../types/openwa';

// A wall-clock base for queue fixtures: drainRetries drops entries older than RETRY_MAX_AGE_MS.
const T0 = Date.now();

function fakeStorage(): PluginStorage {
  const m = new Map<string, unknown>();
  return {
    get: async <T>(k: string) => (m.has(k) ? (m.get(k) as T) : null),
    set: async (k: string, v: unknown) => void m.set(k, v),
    delete: async (k: string) => void m.delete(k),
    list: async () => [...m.keys()],
  };
}
const fakeMappings: PluginMappingsCapability = { upsert: async () => {}, get: async () => null, getByProvider: async () => null };
const msg = (id: string, chatId = 'c@wa'): IncomingMessage =>
  ({ id, from: 'x', to: 'y', chatId, body: 'hi', type: 'chat', timestamp: 0, fromMe: false, isGroup: false }) as IncomingMessage;

const engine = { canonicalChatId: async (_s: string, c: string) => c } as unknown as PluginEngineReadCapability;

function deps() {
  const logs: string[] = [];
  return { store: new MappingStore(fakeStorage(), fakeMappings), lock: new KeyedAsyncLock(), engine, log: (m: string) => logs.push(m), logs };
}

test('drain: a successful relay removes the entry and calls relay with (sessionId, chatId, msg)', async () => {
  const d = deps();
  await d.store.enqueueRetry({ sessionId: 'sess', chatId: 'c@wa', msg: msg('m1'), enqueuedAt: T0 + 1 }, 500);
  const calls: string[] = [];
  const r = await drainRetries(d, async (s, c, m) => void calls.push(`${s}:${c}:${m.id}`), 5);
  assert.deepEqual(calls, ['sess:c@wa:m1']);
  assert.equal(await d.store.countRetries(), 0);
  assert.equal(r.deadLettered, 0);
});

test('drain: a failing relay increments attempts and keeps the entry (below max)', async () => {
  const d = deps();
  await d.store.enqueueRetry({ sessionId: 'sess', chatId: 'c@wa', msg: msg('m1'), enqueuedAt: T0 + 1 }, 500);
  const r = await drainRetries(d, async () => { throw new Error('chatwoot down'); }, 5);
  assert.equal(await d.store.countRetries(), 1);
  assert.equal((await d.store.listRetries())[0].attempts, 1);
  assert.equal(r.deadLettered, 0);
});

test('drain: dead-letters (drops + logs + counts) once attempts reach maxAttempts', async () => {
  const d = deps();
  await d.store.enqueueRetry({ sessionId: 'sess', chatId: 'c@wa', msg: msg('m1'), enqueuedAt: T0 + 1 }, 500);
  await d.store.bumpRetryAttempts((await d.store.listRetries())[0].key, 4); // one below max=5
  const r = await drainRetries(d, async () => { throw new Error('chatwoot down'); }, 5);
  assert.equal(await d.store.countRetries(), 0); // dropped from the queue
  assert.equal(r.deadLettered, 1);
  assert.match(d.logs.join('\n'), /dead-lettered after 5 attempts/);
});

test('slimForRetry strips an oversized media blob (so it retries as a placeholder) but keeps small media', () => {
  const big = { ...msg('m1'), media: { mimetype: 'image/jpeg', data: 'A'.repeat(RETRY_MAX_MEDIA_B64 + 1) } } as IncomingMessage;
  const slimmed = slimForRetry(big);
  assert.equal(slimmed.media?.data, undefined);
  assert.equal(slimmed.media?.omitted, true);
  const small = { ...msg('m2'), media: { mimetype: 'image/jpeg', data: 'AAA' } } as IncomingMessage;
  assert.equal(slimForRetry(small).media?.data, 'AAA'); // small media kept for a faithful retry
  assert.equal(slimForRetry(msg('m3')).media, undefined); // no media → unchanged
});

test('slimForRetry never persists an order token, and keeps the order id the relay renders', () => {
  const order = { ...msg('m1'), type: 'order', order: { orderId: '1', token: 'SECRET' } } as IncomingMessage;
  assert.deepEqual(slimForRetry(order).order, { orderId: '1' });
  assert.equal(order.order?.token, 'SECRET', 'the input is not mutated');
});

test('drain: a successful relay whose deleteRetry throws is NOT re-posted or bumped (treated as delivered)', async () => {
  let posts = 0;
  let bumps = 0;
  const entry = { key: 'retry:sess:m1', sessionId: 'sess', chatId: 'c@wa', msg: msg('m1'), attempts: 0, enqueuedAt: T0 + 1 };
  const store = {
    syncRetries: async () => {},
    waitingRetries: () => [entry],
    getRetry: async () => entry,
    deleteRetry: async () => { throw new Error('storage delete failed'); },
    bumpRetryAttempts: async () => void bumps++,
  } as unknown as MappingStore;
  const logs: string[] = [];
  const r = await drainRetries({ store, lock: new KeyedAsyncLock(), engine, log: (m: string) => logs.push(m) }, async () => void posts++, 5);
  assert.equal(posts, 1); // relayed once
  assert.equal(bumps, 0); // a delete failure after a successful post must NOT bump attempts / re-post
  assert.equal(r.deadLettered, 0);
  assert.match(logs.join('\n'), /deleteRetry after a successful relay failed/);
});

test('drain: processes multiple entries independently (one succeeds, one fails)', async () => {
  const d = deps();
  await d.store.enqueueRetry({ sessionId: 'sess', chatId: 'a@wa', msg: msg('ok', 'a@wa'), enqueuedAt: T0 + 1 }, 500);
  await d.store.enqueueRetry({ sessionId: 'sess', chatId: 'b@wa', msg: msg('bad', 'b@wa'), enqueuedAt: T0 + 2 }, 500);
  await drainRetries(d, async (_s, _c, m) => { if (m.id === 'bad') throw new Error('down'); }, 5);
  const ids = (await d.store.listRetries()).map(e => e.msg.id);
  assert.deepEqual(ids, ['bad']); // 'ok' relayed + removed; 'bad' remains for retry
});

test('drain: a channel entry queued by an earlier version is dropped, never relayed', async () => {
  // The drain calls relayInbound directly, so it does not pass through shouldRelayInbound. Live
  // inbound now refuses channel chats before enqueueing, but an entry an earlier version queued is
  // still here, and relaying it would mint the Chatwoot contact and conversation the exclusion exists
  // to prevent. It must also be deleted, not skipped: it can never become relayable, and skipping
  // parks it forever without ever dead-lettering.
  const d = deps();
  await d.store.enqueueRetry({ sessionId: 'sess', chatId: '120363000000000000@newsletter', msg: msg('m1'), enqueuedAt: T0 + 1 }, 500);
  await d.store.enqueueRetry({ sessionId: 'sess', chatId: '628111@c.us', msg: msg('m2'), enqueuedAt: T0 + 1 }, 500);

  const calls: string[] = [];
  await drainRetries(d, async (s, c, m) => void calls.push(`${s}:${c}:${m.id}`), 5);
  assert.deepEqual(calls, ['sess:628111@c.us:m2'], 'only the real chat is relayed');

  // And the channel entry is gone, so it cannot come back on the next tick.
  const left = await d.store.listRetries();
  assert.equal(left.length, 0, `the queue must be empty, got ${JSON.stringify(left)}`);
});

test('drain: an entry older than RETRY_MAX_AGE_MS is dropped and counted, even one canRelay passes over', async () => {
  const d = deps();
  const now = 100 * 24 * 60 * 60 * 1000;
  await d.store.enqueueRetry({ sessionId: 'gone', chatId: 'c@wa', msg: msg('old'), enqueuedAt: now - RETRY_MAX_AGE_MS - 1 }, 500);
  await d.store.enqueueRetry({ sessionId: 'gone', chatId: 'c@wa', msg: msg('new'), enqueuedAt: now - RETRY_MAX_AGE_MS }, 500);
  const calls: string[] = [];
  // The session no longer dispatches, so its entries are never relayed and never reach maxAttempts.
  const r = await drainRetries(d, async (_s, _c, m) => void calls.push(m.id), 5, () => false, now);
  assert.deepEqual(calls, []);
  assert.equal(r.deadLettered, 1);
  assert.deepEqual((await d.store.listRetries()).map((e) => e.msg.id), ['new']);
  assert.match(d.logs.join('\n'), /dropped after 7 days in the retry queue/);
  assert.doesNotMatch(d.logs.join('\n'), /c@wa/, 'no chat id in the log line');
});

test('drain: a queued HD dual-upload copy (hdCopyOf) is dropped, never relayed', async () => {
  const d = deps();
  await d.store.enqueueRetry(
    { sessionId: 'sess', chatId: '628111@c.us', msg: { ...msg('m1-hd', '628111@c.us'), type: 'image', hdCopyOf: 'm1' }, enqueuedAt: T0 + 1 },
    500,
  );
  await d.store.enqueueRetry({ sessionId: 'sess', chatId: '628111@c.us', msg: msg('m2', '628111@c.us'), enqueuedAt: T0 + 2 }, 500);

  const calls: string[] = [];
  const r = await drainRetries(d, async (s, c, m) => void calls.push(`${s}:${c}:${m.id}`), 5);
  assert.deepEqual(calls, ['sess:628111@c.us:m2']);
  assert.equal(r.deadLettered, 0);
  assert.equal((await d.store.listRetries()).length, 0);
});
