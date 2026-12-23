import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PluginStorage, PluginMappingsCapability, IncomingMessage } from '../types/openwa';
import { hostMappings } from './fixtures/host-mappings.ts';
import { MappingStore, SEEN_MAX_PER_SHARD, SEEN_SHARDS, SEEN_TTL_MS, shardOf } from './mapping-store.ts';

// The store shards on `${scope}:${kind}:${id}`, so this finds a second message id that lands in the same
// bucket as `id` — the only way to exercise the on-write pruning deterministically.
function idInSameShardAs(kind: 'wa' | 'cw', id: string, scope: string): string {
  const target = shardOf(`${scope}:${kind}:${id}`);
  for (let i = 0; i < 100_000; i++) {
    const candidate = `collide-${i}`;
    if (shardOf(`${scope}:${kind}:${candidate}`) === target) return candidate;
  }
  throw new Error('no colliding id found');
}

const msg = (id: string, chatId = 'c@wa'): IncomingMessage =>
  ({ id, from: 'x', to: 'y', chatId, body: 'hi', type: 'chat', timestamp: 0, fromMe: false, isGroup: false }) as IncomingMessage;

function fakeStorage(): PluginStorage {
  const m = new Map<string, unknown>();
  return {
    get: async <T>(k: string) => (m.has(k) ? (m.get(k) as T) : null),
    set: async (k: string, v: unknown) => void m.set(k, v),
    delete: async (k: string) => void m.delete(k),
    list: async () => [...m.keys()],
  };
}
function fakeMappings(sink: unknown[] = []): PluginMappingsCapability {
  return {
    upsert: async (key, id) => void sink.push([key, id]),
    get: async () => null,
    getByProvider: async () => null,
  };
}
const accountA = { baseUrl: 'https://chat.example.com', accountId: 1, inboxId: 7 };
const accountB = { ...accountA, accountId: 2 };

test('link writes forward + a session-scoped reverse and mirrors ctx.mappings.upsert', async () => {
  const upserts: unknown[] = [];
  const store = new MappingStore(fakeStorage(), fakeMappings(upserts));
  await store.link('sess', 'c@wa', 'inst', { conversationId: 55, contactId: 9, sourceId: 'src' });
  assert.deepEqual(await store.getByChat('sess', 'c@wa'), { conversationId: 55, contactId: 9, sourceId: 'src' });
  // Scoped lookup for the owning session resolves; so does the unscoped/legacy lookup (back-compat).
  assert.deepEqual(await store.getByConversation(55, 'sess'), { sessionId: 'sess', chatId: 'c@wa' });
  assert.deepEqual(await store.getByConversation(55), { sessionId: 'sess', chatId: 'c@wa' });
  assert.deepEqual(upserts, [[{ sessionId: 'sess', chatId: 'c@wa', instanceId: 'inst' }, '55']]);
});

test('two tenants sharing a conversationId are isolated when looked up with their own session', async () => {
  const store = new MappingStore(fakeStorage(), hostMappings());
  const [a, b] = [store.forDestination(accountA), store.forDestination(accountB)];
  // Both Chatwoot accounts autoincrement to id 55; each session maps it to a different WA chat.
  await a.link('sessA', 'alice@wa', 'sessA', { conversationId: 55, contactId: 1, sourceId: 'a' });
  await b.link('sessB', 'bob@wa', 'sessB', { conversationId: 55, contactId: 2, sourceId: 'b' });
  for (const scope of [undefined, 'sessA']) assert.deepEqual(await a.getByConversation(55, scope), { sessionId: 'sessA', chatId: 'alice@wa' });
  for (const scope of [undefined, 'sessB']) assert.deepEqual(await b.getByConversation(55, scope), { sessionId: 'sessB', chatId: 'bob@wa' });
});

test('a scoped lookup never falls back to another session legacy mapping', async () => {
  const store = new MappingStore(fakeStorage(), fakeMappings());
  await store.link('sessA', 'alice@wa', 'instA', { conversationId: 55, contactId: 1, sourceId: 'a' });
  assert.equal(await store.getByConversation(55, 'sessB'), null);
  assert.deepEqual(await store.getByConversation(55, 'sessA'), { sessionId: 'sessA', chatId: 'alice@wa' });
});

test('hasSeen/markSeen: scoped markers isolate tenants; unscoped stays global', async () => {
  const store = new MappingStore(fakeStorage(), fakeMappings());
  assert.equal(await store.hasSeen('cw', '5', 'sessA'), false);
  await store.markSeen('cw', '5', 'sessA');
  assert.equal(await store.hasSeen('cw', '5', 'sessA'), true); // marked for A
  assert.equal(await store.hasSeen('cw', '5', 'sessB'), false); // NOT for B — no cross-tenant drop
  assert.equal(await store.hasSeen('wa', '5', 'sessA'), false); // different kind
});

test('patch merges over the existing forward doc', async () => {
  const store = new MappingStore(fakeStorage(), fakeMappings());
  await store.link('s', 'c', 'i', { conversationId: 1, contactId: 2, sourceId: 'x' });
  await store.patch('s', 'c', { handoverState: 'human' });
  assert.deepEqual(await store.getByChat('s', 'c'), { conversationId: 1, contactId: 2, sourceId: 'x', handoverState: 'human' });
});

// A storage whose reads yield to the event loop, as every real one does (each is a round trip to the
// host), so a merge computed outside the bucket lock is stale by the time it is written.
function yieldingStorage(): PluginStorage {
  const storage = fakeStorage();
  const get = storage.get.bind(storage);
  storage.get = (async (k: string) => {
    await new Promise(resolve => setImmediate(resolve));
    return get(k);
  }) as PluginStorage['get'];
  return storage;
}

test('two patches of one link that interleave keep both of their fields', async () => {
  const store = new MappingStore(yieldingStorage(), fakeMappings());
  await store.link('s', 'c', 'i', { conversationId: 1, contactId: 2, sourceId: 'x' });
  await Promise.all([store.patch('s', 'c', { name: 'Budi' }), store.patch('s', 'c', { handoverAt: 200 })]);
  const link = await store.getByChat('s', 'c');
  assert.equal(link?.name, 'Budi');
  assert.equal(link?.handoverAt, 200);
});

test('a patch does not write back a link that is unlinked while it runs', async () => {
  const store = new MappingStore(yieldingStorage(), fakeMappings());
  await store.link('s', 'c', 'i', { conversationId: 1, contactId: 2, sourceId: 'x' });
  await Promise.all([store.patch('s', 'c', { name: 'Budi' }), store.unlinkByChatId('s', 'c')]);
  assert.equal(await store.getByChat('s', 'c'), null);
});

test('a patch limited to a conversation leaves a link that points at another one alone', async () => {
  const store = new MappingStore(fakeStorage(), fakeMappings());
  await store.link('s', 'c', 'i', { conversationId: 88, contactId: 2, sourceId: 'x' });
  await store.patch('s', 'c', { handoverAt: 900 }, 55);
  assert.equal((await store.getByChat('s', 'c'))?.handoverAt, undefined);
  await store.patch('s', 'c', { handoverAt: 900 }, 88);
  assert.equal((await store.getByChat('s', 'c'))?.handoverAt, 900);
});

test('an unlink limited to a conversation leaves a link that has moved on', async () => {
  const storage = fakeStorage();
  const store = new MappingStore(storage, fakeMappings());
  await store.link('s', 'c', 'i', { conversationId: 88, contactId: 2, sourceId: 'x' });
  await store.unlinkByChatId('s', 'c', 55);
  assert.equal((await store.getByChat('s', 'c'))?.conversationId, 88);
  await store.unlinkByChatId('s', 'c', 88);
  assert.equal(await store.getByChat('s', 'c'), null);
  await store.unlinkByChatId('s', 'never-linked', 88);

  // A mapping an earlier version stored under its own key is judged the same way.
  await storage.set('conv:s:old', { conversationId: 55, contactId: 2, sourceId: 'x' });
  await store.unlinkByChatId('s', 'old', 88);
  assert.equal((await store.getByChat('s', 'old'))?.conversationId, 55);
  await store.unlinkByChatId('s', 'old', 55);
  assert.equal(await store.getByChat('s', 'old'), null);
});

test('enqueueRetry persists an entry; listRetries returns it; deleteRetry removes it; countRetries counts', async () => {
  const store = new MappingStore(fakeStorage(), fakeMappings());
  const dropped = await store.enqueueRetry({ sessionId: 'sess', chatId: 'c@wa', msg: msg('m1'), enqueuedAt: 100 }, 500);
  assert.equal(dropped, 0);
  assert.equal(await store.countRetries(), 1);
  const [e] = await store.listRetries();
  assert.equal(e.msg.id, 'm1');
  assert.equal(e.attempts, 0);
  assert.equal(e.sessionId, 'sess');
  await store.deleteRetry(e.key);
  assert.equal(await store.countRetries(), 0);
});

test('enqueueRetry is a no-op for an already-queued message id (does not reset attempts)', async () => {
  const store = new MappingStore(fakeStorage(), fakeMappings());
  await store.enqueueRetry({ sessionId: 'sess', chatId: 'c@wa', msg: msg('m1'), enqueuedAt: 100 }, 500);
  const [e1] = await store.listRetries();
  await store.bumpRetryAttempts(e1.key, 3);
  await store.enqueueRetry({ sessionId: 'sess', chatId: 'c@wa', msg: msg('m1'), enqueuedAt: 200 }, 500); // duplicate id
  assert.equal(await store.countRetries(), 1);
  assert.equal((await store.listRetries())[0].attempts, 3); // not reset
});

test('bumpRetryAttempts updates the attempt count in place', async () => {
  const store = new MappingStore(fakeStorage(), fakeMappings());
  await store.enqueueRetry({ sessionId: 'sess', chatId: 'c@wa', msg: msg('m1'), enqueuedAt: 100 }, 500);
  const [e] = await store.listRetries();
  await store.bumpRetryAttempts(e.key, 2);
  assert.equal((await store.listRetries())[0].attempts, 2);
});

test('enqueueRetry drops the OLDEST entry (by enqueuedAt) when the queue is at capacity', async () => {
  const store = new MappingStore(fakeStorage(), fakeMappings());
  await store.enqueueRetry({ sessionId: 's', chatId: 'c', msg: msg('old'), enqueuedAt: 100 }, 2);
  await store.enqueueRetry({ sessionId: 's', chatId: 'c', msg: msg('mid'), enqueuedAt: 200 }, 2);
  const dropped = await store.enqueueRetry({ sessionId: 's', chatId: 'c', msg: msg('new'), enqueuedAt: 300 }, 2);
  assert.equal(dropped, 1); // how many were dropped, for the log line
  const ids = (await store.listRetries()).map(e => e.msg.id).sort();
  assert.deepEqual(ids, ['mid', 'new']);
});

test('markSeen round-trips through hasSeen, and scope+kind isolate markers', async () => {
  const store = new MappingStore(fakeStorage(), fakeMappings());
  await store.markSeen('wa', 'm1', 'sess', 1000);
  assert.equal(await store.hasSeen('wa', 'm1', 'sess'), true);
  assert.equal(await store.hasSeen('wa', 'm1', 'other-sess'), false); // another tenant
  assert.equal(await store.hasSeen('cw', 'm1', 'sess'), false); // the other marker kind
  assert.equal(await store.hasSeen('wa', 'm2', 'sess'), false);
});

// The property the sharding exists for. Before host 0.26.0 the host re-stats every storage key on EVERY write, so a key per
// message made each inbound message cost O(total markers) syscalls on the gateway's event loop.
test('marker storage stays bounded at SEEN_SHARDS keys no matter how many messages are seen', async () => {
  const storage = fakeStorage();
  const store = new MappingStore(storage, fakeMappings());
  for (let i = 0; i < 2000; i++) await store.markSeen('wa', `m${i}`, 'sess', 1000 + i);
  const keys = await storage.list();
  assert.ok(keys.length <= SEEN_SHARDS, `expected <= ${SEEN_SHARDS} keys, got ${keys.length}`);
  // Every one of them is still individually recallable.
  assert.equal(await store.hasSeen('wa', 'm0', 'sess'), true);
  assert.equal(await store.hasSeen('wa', 'm1999', 'sess'), true);
});

test('a bucket drops its own expired entries when it is next written', async () => {
  const store = new MappingStore(fakeStorage(), fakeMappings());
  await store.markSeen('wa', 'old', 'sess', 0);
  assert.equal(await store.hasSeen('wa', 'old', 'sess'), true);
  // Land a second marker in the SAME shard, one TTL later: writing the bucket ages 'old' out of it.
  const collide = idInSameShardAs('wa', 'old', 'sess');
  await store.markSeen('wa', collide, 'sess', SEEN_TTL_MS + 1);
  assert.equal(await store.hasSeen('wa', 'old', 'sess'), false);
  assert.equal(await store.hasSeen('wa', collide, 'sess'), true);
});

test('a busy bucket keeps only its newest markers, inside the TTL too', async () => {
  const storage = fakeStorage();
  const store = new MappingStore(storage, fakeMappings());
  const shard = shardOf('sess:wa:anchor');
  const ids: string[] = [];
  for (let i = 0; ids.length < SEEN_MAX_PER_SHARD + 10; i++) {
    if (shardOf(`sess:wa:busy-${i}`) === shard) ids.push(`busy-${i}`);
  }
  // Inside the TTL throughout: only the count can bound this bucket.
  for (const [i, id] of ids.entries()) await store.markSeen('wa', id, 'sess', 1000 + i);
  const bucket = (await storage.get<Record<string, number>>(`seenb:s${shard}`))!;
  assert.equal(Object.keys(bucket).length, SEEN_MAX_PER_SHARD);
  assert.equal(await store.hasSeen('wa', ids[ids.length - 1], 'sess'), true, 'the newest marker is kept');
  assert.equal(await store.hasSeen('wa', ids[10], 'sess'), true, 'the oldest marker inside the cap is kept');
  assert.equal(await store.hasSeen('wa', ids[9], 'sess'), false, 'the oldest markers past the cap are dropped');
});

// A marker written by <=0.5.7 lives in its own `seen:` key. Missing it on upgrade would re-post an inbound
// message, and via the 'cw' marker would send a Chatwoot reply to the recipient a second time.
test('the newest 2,000 markers that could not be stored are kept in memory', async () => {
  const full = async () => { throw new Error('quota exceeded'); };
  const store = new MappingStore({ ...fakeStorage(), set: full }, fakeMappings());
  for (let i = 0; i <= 2000; i++) await assert.rejects(store.markSeen('cw', `r${i}`, 'sess', 1000), /quota/);
  const seen = await Promise.all(['r0', 'r1', 'r2000'].map(id => store.hasSeen('cw', id, 'sess')));
  assert.deepEqual(seen, [false, true, true]);
});

test('a pre-0.6.0 per-message marker is still honoured after the upgrade', async () => {
  const storage = fakeStorage();
  const store = new MappingStore(storage, fakeMappings());
  await storage.set('seen:sess:wa:legacy', { t: 1000 });
  assert.equal(await store.hasSeen('wa', 'legacy', 'sess'), true);
});


test('pruneSeen adopts a legacy marker (stamps a timestamp, does not delete)', async () => {
  const storage = fakeStorage();
  const store = new MappingStore(storage, fakeMappings());
  await storage.set('seen:sess:wa:legacy', 1); // pre-0.5.2 bare marker
  const { pruned, adopted } = await store.pruneSeen(9000, 1000);
  assert.equal(pruned, 0);
  assert.equal(adopted, 1);
  assert.equal(await store.hasSeen('wa', 'legacy', 'sess'), true); // still present
  assert.deepEqual(await storage.get('seen:sess:wa:legacy'), { t: 9000 }); // now timestamped
});

test('pruneSeen leaves non-legacy keys untouched', async () => {
  const storage = fakeStorage();
  const store = new MappingStore(storage, fakeMappings());
  await store.link('sess', 'c@wa', 'inst', { conversationId: 1, contactId: 2, sourceId: 'x' });
  await store.enqueueRetry({ sessionId: 'sess', chatId: 'c@wa', msg: msg('r1'), enqueuedAt: 0 }, 500);
  await storage.set('seen:sess:wa:old', { t: 0 }); // pre-0.6.0 marker, expired
  await store.markSeen('wa', 'current', 'sess', 9000); // 0.6.0 bucket entry
  const { pruned } = await store.pruneSeen(10_000, 1000);
  assert.equal(pruned, 1); // only the legacy marker
  assert.equal(await store.hasSeen('wa', 'current', 'sess'), true); // bucket survives the prune
  assert.equal(await store.countRetries(), 1); // retry untouched
  assert.deepEqual(await store.getByChat('sess', 'c@wa'), { conversationId: 1, contactId: 2, sourceId: 'x' });
});

// The bug this guards: pruneSeen adopts any `seen:`-prefixed value that has no numeric `.t` by OVERWRITING
// it with `{ t: now }`. A bucket is a plain id->timestamp map with no `.t`, so if buckets shared the `seen:`
// prefix the hourly prune would erase every marker in them.
test('pruneSeen cannot corrupt a marker bucket', async () => {
  const storage = fakeStorage();
  const store = new MappingStore(storage, fakeMappings());
  for (let i = 0; i < 50; i++) await store.markSeen('wa', `m${i}`, 'sess', 1000);
  const { pruned, adopted } = await store.pruneSeen(2000, 1000);
  assert.equal(pruned, 0);
  assert.equal(adopted, 0);
  for (let i = 0; i < 50; i++) assert.equal(await store.hasSeen('wa', `m${i}`, 'sess'), true);
});

// Regression: markSeen is a read-modify-write over a SHARED bucket, and every await in it is an IPC
// round-trip. Two marks that hash to the same bucket — an inbound on one chat and the echo marker for a
// different conversation — used to interleave, and the later write dropped the earlier marker. Losing a
// 'cw' marker re-sends an agent's reply to the contact. The per-chat locks cannot help: a shard is
// shared across chats. The pre-0.6.0 one-key-per-marker scheme had no such window.
function slowStorage(): PluginStorage {
  const m = new Map<string, unknown>();
  const tick = () => new Promise(r => setTimeout(r, 1));
  return {
    get: async <T>(k: string) => { await tick(); return (m.has(k) ? (m.get(k) as T) : null); },
    set: async (k, v) => { await tick(); m.set(k, JSON.parse(JSON.stringify(v))); },
    delete: async k => { await tick(); m.delete(k); },
    list: async (p = '') => [...m.keys()].filter(k => k.startsWith(p)),
  };
}

test('of two sessions that link one conversation at the same moment, one gets it', async () => {
  const store = new MappingStore(slowStorage(), hostMappings());
  const links = await Promise.all([
    store.link('sessA', 'alice@wa', 'sessA', { conversationId: 42, contactId: 1, sourceId: 'a' }),
    store.link('sessB', 'bob@wa', 'sessB', { conversationId: 42, contactId: 2, sourceId: 'b' }),
  ]);
  assert.deepEqual(links.map(l => l?.key ?? null), ['alice@wa', null]);
  assert.deepEqual(await store.getByConversation(42), { sessionId: 'sessA', chatId: 'alice@wa' });
  assert.equal(await store.getByConversation(42, 'sessB'), null);
});

test('concurrent enqueues enforce one shared retry capacity', async () => {
  const store = new MappingStore(slowStorage(), fakeMappings());
  await Promise.all(Array.from({ length: 8 }, (_, i) => store.enqueueRetry({
    sessionId: `s${i}`, chatId: 'c@wa', msg: msg(`m${i}`), enqueuedAt: i,
  }, 2)));
  assert.equal(await store.countRetries(), 2);
  assert.deepEqual((await store.listRetries()).map(e => e.msg.id).sort(), ['m6', 'm7']);
});

test('destination views isolate mappings, markers, history flags and queued message IDs', async () => {
  const store = new MappingStore(fakeStorage(), fakeMappings());
  const config = { baseUrl: 'https://chat.example.com', accountId: 3, inboxId: 7 };
  const first = store.forDestination(config);
  await first.link('sess', 'c@wa', 'sess', { conversationId: 55, contactId: 17, sourceId: 'old' });
  await first.markSeen('wa', 'm1', 'sess');
  await first.markSeen('cw', '9', 'sess');
  await first.setBulkBackfilled('sess');
  await first.enqueueRetry({ sessionId: 'sess', chatId: 'c@wa', msg: msg('m1'), enqueuedAt: 1 }, 80);
  for (const changed of [
    { ...config, baseUrl: 'https://other.example.com' },
    { ...config, accountId: 4 },
    { ...config, inboxId: 8 },
  ]) {
    const next = store.forDestination(changed);
    assert.equal(await next.getByChat('sess', 'c@wa'), null);
    assert.equal(await next.getByConversation(55, 'sess'), null);
    assert.equal(await next.hasSeen('wa', 'm1', 'sess'), false);
    assert.equal(await next.hasSeen('cw', '9', 'sess'), false);
    assert.equal(await next.isBulkBackfilled('sess'), false);
    await next.enqueueRetry({ sessionId: 'sess', chatId: 'c@wa', msg: msg('m1'), enqueuedAt: 2 }, 80);
  }
  assert.equal(await store.countRetries(), 4);
  assert.equal(new Set((await store.listRetries()).map(e => e.destination)).size, 4);
  assert.equal((await store.forDestination({ ...config, baseUrl: 'https://CHAT.example.com:443/' }).getByChat('sess', 'c@wa'))?.conversationId, 55);
});

test('destination views share capacity and bucket locks', async () => {
  const store = new MappingStore(slowStorage(), fakeMappings());
  await Promise.all(Array.from({ length: 8 }, async (_, i) => {
    const view = store.forDestination({ baseUrl: 'https://chat.example.com', accountId: i, inboxId: 7 });
    await view.enqueueRetry({ sessionId: 's', chatId: 'c@wa', msg: msg(`m${i}`), enqueuedAt: i }, 2);
  }));
  assert.equal(await store.countRetries(), 2);
});

test('unknown legacy rows are preserved without treating them as destination-qualified', async () => {
  const storage = fakeStorage();
  const store = new MappingStore(storage, fakeMappings());
  await store.link('sess', 'c@wa', 'sess', { conversationId: 55, contactId: 17, sourceId: 'legacy' });
  await store.markSeen('wa', 'm1', 'sess');
  await store.setBulkBackfilled('sess');
  const view = store.forDestination({ baseUrl: 'https://chat.example.com', accountId: 3, inboxId: 7 });
  assert.equal(await view.getByChat('sess', 'c@wa'), null);
  assert.equal(await view.getByConversation(55, 'sess'), null);
  assert.equal(await view.hasSeen('wa', 'm1', 'sess'), false);
  assert.equal(await view.isBulkBackfilled('sess'), false);
  assert.equal((await store.getByChat('sess', 'c@wa'))?.contactId, 17);
});

test('concurrent markSeen into the SAME bucket keeps both markers', async () => {
  const store = new MappingStore(slowStorage(), fakeMappings());
  const scope = 'sess';
  const waId = 'ABCDEF123';
  const target = shardOf(`${scope}:wa:${waId}`);
  let cwId = '';
  for (let i = 1; i < 500_000; i++) {
    if (shardOf(`${scope}:cw:${i}`) === target) { cwId = String(i); break; }
  }
  assert.ok(cwId, 'expected to find an id sharing the shard');

  await Promise.all([store.markSeen('wa', waId, scope), store.markSeen('cw', cwId, scope)]);

  assert.equal(await store.hasSeen('wa', waId, scope), true, 'wa marker lost — an inbound would re-post');
  assert.equal(await store.hasSeen('cw', cwId, scope), true, 'cw marker lost — an agent reply would re-send');
});

// Regression: the legacy-marker fallback must never retire itself. It was gated on a flag that pruneSeen
// cleared whenever its listing came back empty — and the host's list() resolves [] on a read error, so one
// transient failure permanently stopped consulting pre-0.6.0 markers. Missing a 'cw' marker re-sends a
// Chatwoot agent's reply to the contact: a duplicate the customer sees.
test('a failed prune listing does not stop pre-0.6.0 markers being honoured', async () => {
  const storage = fakeStorage();
  const store = new MappingStore(storage, fakeMappings());
  await storage.set('seen:sess:cw:4242', { t: 1000 });   // written by <=0.5.7
  await store.pruneSeen(2000, 1000);                     // a pass whose listing yields nothing useful
  assert.equal(await store.hasSeen('cw', '4242', 'sess'), true,
    'the legacy marker must still be found after a prune that saw an empty listing');
});

test('a conversation that two sessions shared since an earlier version has one owner, whoever asks first', async () => {
  // Up to 0.9.31 the second session was linked to the open conversation of the first, and the key a delivery without a
  // session scope uses was marked unusable for good.
  for (const first of ['sess-A', 'sess-B']) {
    const storage = fakeStorage();
    for (const [session, chatId] of [['sess-A', '628111@c.us'], ['sess-B', '628111@c.us']]) {
      await storage.set(`conv:${session}:${chatId}`, { conversationId: 42, contactId: 1, sourceId: 'a' });
      await storage.set(`wa:${session}:42`, { sessionId: session, chatId });
    }
    await storage.set('wa:42', { ambiguous: true });
    const store = new MappingStore(storage, hostMappings());
    const other = first === 'sess-A' ? 'sess-B' : 'sess-A';

    assert.deepEqual(await store.getByConversation(42, first), { sessionId: first, chatId: '628111@c.us' });
    assert.equal(await store.getByConversation(42, other), null);
    assert.deepEqual(await store.getByConversation(42), { sessionId: first, chatId: '628111@c.us' });
    // Also after a restart of the plugin.
    assert.equal(await new MappingStore(storage, hostMappings()).getByConversation(42, other), null);
  }
});

test('unlinking one account leaves the same conversation id of another account linked', async () => {
  const store = new MappingStore(fakeStorage(), hostMappings());
  const [a, b] = [store.forDestination(accountA), store.forDestination(accountB)];
  await a.link('sess-A', '628111@c.us', 'sess-A', { conversationId: 42, contactId: 1, sourceId: 'a' });
  await b.link('sess-B', '628222@c.us', 'sess-B', { conversationId: 42, contactId: 2, sourceId: 'b' });

  await a.unlinkByChatId('sess-A', '628111@c.us');
  await a.unlinkByConversationId('sess-A', 42);

  assert.equal(await a.getByConversation(42, 'sess-A'), null);
  assert.deepEqual(await b.getByConversation(42, 'sess-B'), { sessionId: 'sess-B', chatId: '628222@c.us' });
});

test('a reverse mapping written before scoping still resolves', async () => {
  // Back-compat: data already on disk uses the unscoped key. It must keep resolving, otherwise an
  // upgrade silently breaks every existing conversation.
  const storage = fakeStorage();
  await storage.set('wa:77', { sessionId: 'sess-old', chatId: '628999@c.us' });
  const store = new MappingStore(storage, fakeMappings());

  assert.deepEqual(await store.getByConversation(77, 'sess-old'), { sessionId: 'sess-old', chatId: '628999@c.us' });
  assert.deepEqual(await store.getByConversation(77), { sessionId: 'sess-old', chatId: '628999@c.us' });
});

test('a conversation another session has cannot be linked, unless the gateway knows that session is gone', async () => {
  const deleted: string[] = [];
  const store = new MappingStore(fakeStorage(), hostMappings(deleted));
  await store.link('old', '628111@c.us', 'old', { conversationId: 42, contactId: 1, sourceId: 'a', backfillDone: false });
  const link = { conversationId: 42, contactId: 1, sourceId: 'a', backfillDone: false };

  assert.equal(await store.link('new', '628111@c.us', 'new', link), null);
  assert.equal(await store.getByChat('new', '628111@c.us'), null);
  assert.deepEqual(await store.getByConversation(42), { sessionId: 'old', chatId: '628111@c.us' });

  deleted.push('old');
  // The thread has its history already, so it is not imported again.
  assert.deepEqual(await store.link('new', '628111@c.us', 'new', link), { key: '628111@c.us', link: { ...link, backfillDone: true } });
  assert.deepEqual(await store.getByConversation(42), { sessionId: 'new', chatId: '628111@c.us' });
  assert.equal(await store.getByChat('old', '628111@c.us'), null);
});

// ── Mapping storage is sharded, for the same reason the dedup markers are ────────────────────────────

test('mapping key count stays constant however many chats are relayed', async () => {
  // The host re-measures its quota on EVERY set by stat-ing every key of the plugin, synchronously, on
  // the gateway event loop. Three unpruned keys per chat made every write in the whole plugin O(chats),
  // and it only got worse the longer the install ran.
  const storage = fakeStorage();
  const store = new MappingStore(storage, fakeMappings());
  for (let i = 0; i < 400; i++) {
    await store.link('sess', `chat${i}@wa`, 'inst', { conversationId: i + 1, contactId: i, sourceId: `s${i}` });
  }
  const keys = await storage.list();
  const standalone = keys.filter(k => k.startsWith('conv:') || /^wa:/.test(k));
  assert.equal(standalone.length, 0, 'no per-chat standalone key survives a write');
  assert.ok(keys.length <= SEEN_SHARDS, `bucket count is bounded, got ${keys.length} keys for 400 chats`);
  // and every one of them still resolves
  assert.equal((await store.getByChat('sess', 'chat399@wa'))?.conversationId, 400);
  assert.deepEqual(await store.getByConversation(400, 'sess'), { sessionId: 'sess', chatId: 'chat399@wa' });
});

test('a mapping written by an earlier version still resolves, then is retired on its next write', async () => {
  // Upgrade path. Bucket entries are keyed by the SAME string the standalone key used, so there is no
  // migration pass: the same lookup finds either. Orphaning one would re-create that chat's Chatwoot
  // conversation and split its thread, which is the one outcome this must never have.
  const storage = fakeStorage();
  const store = new MappingStore(storage, fakeMappings());
  await storage.set('conv:sess:old@wa', { conversationId: 55, contactId: 9, sourceId: 'src' });

  assert.equal((await store.getByChat('sess', 'old@wa'))?.conversationId, 55, 'the pre-upgrade key resolves');

  await store.patch('sess', 'old@wa', { name: 'Budi' });
  const after = await store.getByChat('sess', 'old@wa');
  assert.equal(after?.conversationId, 55, 'the merge kept the existing document');
  assert.equal(after?.name, 'Budi');
  assert.equal(await storage.get('conv:sess:old@wa'), null, 'the standalone key is retired once rewritten');
});

test('unlinking removes both copies, so a retired standalone key cannot resurrect a mapping', async () => {
  const storage = fakeStorage();
  const store = new MappingStore(storage, fakeMappings());
  await storage.set('conv:sess:z@wa', { conversationId: 77, contactId: 1, sourceId: 's' });
  await store.unlinkByChatId('sess', 'z@wa');
  assert.equal(await store.getByChat('sess', 'z@wa'), null, 'the fallback must not read back an unlinked mapping');
});

test('two chats sharing a bucket do not erase each other', async () => {
  // A bucket is a read-modify-write shared across chats, and the per-chat locks cannot serialize it
  // because they are keyed by chat. Interleaving would drop one chat's mapping entirely.
  const storage = fakeStorage();
  const store = new MappingStore(storage, fakeMappings());
  const target = shardOf('conv:sess:a@wa');
  let partner = '';
  for (let i = 0; i < 100_000 && !partner; i++) {
    if (shardOf(`conv:sess:p${i}@wa`) === target) partner = `p${i}@wa`;
  }
  assert.ok(partner, 'expected a colliding chat id');

  await Promise.all([
    store.link('sess', 'a@wa', 'inst', { conversationId: 1, contactId: 1, sourceId: 'a' }),
    store.link('sess', partner, 'inst', { conversationId: 2, contactId: 2, sourceId: 'b' }),
  ]);

  assert.equal((await store.getByChat('sess', 'a@wa'))?.conversationId, 1);
  assert.equal((await store.getByChat('sess', partner))?.conversationId, 2);
});

test('an interrupted link leaves the chat unlinked, not half-linked', async () => {
  // The forward key is what ensureConversation short-circuits on, so it must be the LAST write. When
  // it went first, a worker restart or a storage quota rejection before the reverse write left a chat
  // that looked linked but resolved no conversation: inbound kept relaying while every agent reply
  // was dropped, permanently, because nothing re-links a chat whose forward key is present.
  const inner = fakeStorage();
  let failAfter = Infinity;
  const flaky: PluginStorage = {
    ...inner,
    set: async (k: string, v: unknown) => {
      if (failAfter-- <= 0) throw new Error('storage quota exceeded');
      return inner.set(k, v);
    },
  };
  const store = new MappingStore(flaky, fakeMappings());
  const link = { conversationId: 42, contactId: 7, sourceId: 's', name: 'n', backfillDone: false };

  // Fail on the very first write, then on each later one, and assert the same invariant every time:
  // a chat is never reported as linked unless its conversation also resolves back.
  for (let stopAt = 0; stopAt < 4; stopAt++) {
    failAfter = stopAt;
    await store.link('s1', 'c@wa', 'inst', link).catch(() => undefined);
    const fwd = await store.getByChat('s1', 'c@wa');
    if (fwd) {
      assert.ok(
        await store.getByConversation(42, 's1'),
        `link reported at write ${stopAt} but the conversation does not resolve back`,
      );
    }
  }

  // And a complete run links both ways.
  failAfter = Infinity;
  await store.link('s1', 'c@wa', 'inst', link);
  assert.equal((await store.getByChat('s1', 'c@wa'))?.conversationId, 42);
  assert.deepEqual(await store.getByConversation(42, 's1'), { sessionId: 's1', chatId: 'c@wa' });
});


test('an eviction failure rolls back the new queue entry and preserves the older message', async () => {
  const inner = fakeStorage();
  let failed = false;
  const store = new MappingStore({ ...inner, delete: async key => {
    if (!failed && key === 'retry:s:m1') { failed = true; throw new Error('delete failed'); }
    await inner.delete(key);
  } }, fakeMappings());
  await store.enqueueRetry({ sessionId: 's', chatId: 'c', msg: msg('m1'), enqueuedAt: 1 }, 1);
  await assert.rejects(store.enqueueRetry({ sessionId: 's', chatId: 'c', msg: msg('m2'), enqueuedAt: 2 }, 1), /delete failed/);
  assert.deepEqual((await store.listRetries()).map(e => e.msg.id), ['m1']);
  await store.enqueueRetry({ sessionId: 's', chatId: 'c', msg: msg('m3'), enqueuedAt: 3 }, 1);
  assert.deepEqual((await store.listRetries()).map(e => e.msg.id), ['m3']);
});


test('enqueue trims an older oversized queue to its current capacity', async () => {
  const storage = fakeStorage();
  for (let i = 1; i <= 4; i++) await storage.set(`retry:s:m${i}`, { sessionId: 's', chatId: 'c', msg: msg(`m${i}`), enqueuedAt: i, attempts: 2 });
  const store = new MappingStore(storage, fakeMappings());
  await store.enqueueRetry({ sessionId: 's', chatId: 'c', msg: msg('m5'), enqueuedAt: 5 }, 2);
  assert.deepEqual((await store.listRetries()).map(e => e.msg.id), ['m4', 'm5']);
});

test('a failed multi-entry eviction restores messages removed before the failure', async () => {
  const inner = fakeStorage();
  for (let i = 1; i <= 3; i++) await inner.set(`retry:s:m${i}`, { sessionId: 's', chatId: 'c', msg: msg(`m${i}`), enqueuedAt: i, attempts: 2 });
  const store = new MappingStore({ ...inner, delete: async key => {
    if (key === 'retry:s:m2') throw new Error('delete failed');
    await inner.delete(key);
  } }, fakeMappings());
  await assert.rejects(store.enqueueRetry({ sessionId: 's', chatId: 'c', msg: msg('m4'), enqueuedAt: 4 }, 2), /delete failed/);
  const entries = await store.listRetries();
  assert.deepEqual(entries.map(e => e.msg.id).sort(), ['m1', 'm2', 'm3']);
  assert.equal(entries.every(e => e.attempts === 2), true);
});

test('retry and bulk-backfill keys stay within OpenWA 0.28.0 184-byte storage key limit', async () => {
  const inner = fakeStorage();
  const capped: PluginStorage = {
    ...inner,
    set: async (k: string, v: unknown) => {
      assert.ok(Buffer.byteLength(k, 'utf8') <= 184, `storage key exceeded 184 bytes (${Buffer.byteLength(k, 'utf8')}): ${k}`);
      return inner.set(k, v);
    },
  };
  const store = new MappingStore(capped, fakeMappings()).forDestination({
    baseUrl: 'https://chatwoot-customer-support-production.example.com',
    accountId: 12345,
    inboxId: 67890,
  });
  const longSessionId = 's'.repeat(128);
  const longMsgId = 'false_120363012345678901@g.us_3EB0123456789ABCDEF0123456789ABC_123456789012345@lid';
  await store.setBulkBackfilled(longSessionId);
  assert.equal(await store.isBulkBackfilled(longSessionId), true);
  await store.enqueueRetry({ sessionId: longSessionId, chatId: '120363012345678901@g.us', msg: msg(longMsgId), enqueuedAt: 10 }, 80);
  const retries = await store.listRetries();
  assert.equal(retries.length, 1);
  assert.equal(retries[0].msg.id, longMsgId);
});

test('enqueueRetry preserves distinct entries when msg.id is empty', async () => {
  const store = new MappingStore(fakeStorage(), fakeMappings());
  await store.enqueueRetry({ sessionId: 's', chatId: 'c1@c.us', msg: { ...msg(''), body: 'one' }, enqueuedAt: 10 }, 10);
  await store.enqueueRetry({ sessionId: 's', chatId: 'c1@c.us', msg: { ...msg(''), body: 'two' }, enqueuedAt: 11 }, 10);
  const retries = await store.listRetries();
  assert.equal(retries.length, 2, 'two id-less failures must not collide on a single empty retry key');
  assert.deepEqual(retries.map(r => r.msg.body).sort(), ['one', 'two']);
});

test('pruneSeen expires markers in buckets nobody writes to any more, and keeps the fresh ones', async () => {
  const storage = fakeStorage();
  const store = new MappingStore(storage, fakeMappings());
  for (let i = 0; i < 50; i++) await store.markSeen('wa', `old${i}`, 'sess', 1000);
  for (let i = 0; i < 50; i++) await store.markSeen('wa', `new${i}`, 'sess', 3000);
  const { pruned } = await store.pruneSeen(3500, 1000);
  assert.equal(pruned, 50);
  for (let i = 0; i < 50; i++) {
    assert.equal(await store.hasSeen('wa', `old${i}`, 'sess'), false, `old${i}`);
    assert.equal(await store.hasSeen('wa', `new${i}`, 'sess'), true, `new${i}`);
  }
  for (const k of (await storage.list('seenb:')).filter(k => k.startsWith('seenb:'))) {
    assert.ok(Object.keys((await storage.get<object>(k)) ?? {}).length > 0, `${k} is kept empty`);
  }
});

test('a message another node of the gateway is relaying is left to it for a minute', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const storage = fakeStorage();
  const [here, there] = [new MappingStore(storage, fakeMappings()), new MappingStore(storage, fakeMappings())];
  t.mock.timers.tick(5000);
  await there.holdRetry({ sessionId: 's', chatId: 'c@wa', msg: msg('m1'), enqueuedAt: Date.now() }, 80);
  t.mock.timers.tick(30_000);
  assert.equal(await here.countRetries(), 0);
  t.mock.timers.tick(30_000);
  assert.equal(await here.countRetries(), 1); // the other node has stopped
});

test('expireRetries deletes queued messages past the age limit, whatever their session', async () => {
  const store = new MappingStore(fakeStorage(), fakeMappings());
  await store.enqueueRetry({ sessionId: 'a', chatId: 'c', msg: msg('old'), enqueuedAt: 0 }, 500);
  await store.enqueueRetry({ sessionId: 'b', chatId: 'c', msg: msg('new'), enqueuedAt: 9000 }, 500);
  assert.equal(await store.expireRetries(10_000, 5000), 1);
  assert.deepEqual((await store.listRetries()).map(e => e.msg.id), ['new']);
});

test("linking a contact's other id to its conversation answers with the id that has it", async () => {
  const store = new MappingStore(fakeStorage(), hostMappings());
  const link = { conversationId: 55, contactId: 1, sourceId: 'a' };
  await store.link('sess', '628111@c.us', 'sess', link);
  assert.deepEqual(await store.link('sess', '99@lid', 'sess', { ...link, phoneId: '628111@c.us' }), { key: '628111@c.us', link });
  assert.equal(await store.getByChat('sess', '99@lid'), null);
  assert.deepEqual(await store.getByConversation(55, 'sess'), { sessionId: 'sess', chatId: '628111@c.us' });
  // Two numbers are two chats, whatever Chatwoot has merged.
  assert.equal(await store.link('sess', '628222@c.us', 'sess', link), null);
  assert.equal(await store.link('sess', '98@lid', 'sess', { ...link, phoneId: '628222@c.us' }), null);
});

test('destination-scoped hasSeen skips legacy unscoped storage reads on a bucket miss', async () => {
  const gets: string[] = [];
  const inner = fakeStorage();
  const storage: PluginStorage = {
    ...inner,
    get: async <T>(k: string) => {
      gets.push(k);
      return inner.get<T>(k);
    },
  };
  const store = new MappingStore(storage, fakeMappings()).forDestination({
    baseUrl: 'https://chat.example.com',
    accountId: 3,
    inboxId: 7,
  });
  assert.equal(await store.hasSeen('wa', 'unseen-1', 'sess'), false);
  assert.equal(gets.length, 1);
  assert.ok(gets[0].startsWith('seenb:'));
});

// ── A read that failed is not an empty answer ─────────────────────────────────────────────────────────

// How the host reports a failed read: null up to OpenWA 0.41.3, a rejection from 0.41.4.
function failingStorage(how: 'null' | 'reject') {
  const inner = fakeStorage();
  const state = { failing: false };
  const storage: PluginStorage = {
    ...inner,
    get: async <T>(k: string) => {
      if (!state.failing) return inner.get<T>(k);
      if (how === 'reject') throw new Error('EMFILE: too many open files');
      return null;
    },
  };
  return { storage, inner, state };
}

function chatInSameBucketAs(chatId: string): string {
  for (let i = 0; i < 100_000; i++) {
    if (shardOf(`conv:sess:p${i}@wa`) === shardOf(`conv:sess:${chatId}`)) return `p${i}@wa`;
  }
  throw new Error('no colliding chat found');
}

for (const how of ['null', 'reject'] as const) {
  test(`a link written while reads fail (${how}) does not erase the other links of its bucket`, async () => {
    const { storage, state } = failingStorage(how);
    const store = new MappingStore(storage, fakeMappings());
    await store.link('sess', 'a@wa', 'inst', { conversationId: 1, contactId: 1, sourceId: 'a' });
    state.failing = true;
    await store.link('sess', chatInSameBucketAs('a@wa'), 'inst', { conversationId: 2, contactId: 2, sourceId: 'b' }).catch(() => undefined);
    state.failing = false;
    assert.equal((await store.getByChat('sess', 'a@wa'))?.conversationId, 1);
  });

  test(`a marker written while reads fail (${how}) does not erase the other markers of its bucket`, async () => {
    const { storage, state } = failingStorage(how);
    const store = new MappingStore(storage, fakeMappings());
    await store.markSeen('cw', '700', 'sess');
    state.failing = true;
    await store.markSeen('cw', idInSameShardAs('cw', '700', 'sess'), 'sess').catch(() => undefined);
    state.failing = false;
    assert.equal(await store.hasSeen('cw', '700', 'sess'), true);
  });

  test(`a lookup while reads fail (${how}) fails instead of saying that nothing is there`, async () => {
    const { storage, state } = failingStorage(how);
    const before = new MappingStore(storage, fakeMappings());
    await before.link('sess', 'a@wa', 'inst', { conversationId: 1, contactId: 1, sourceId: 'a' });
    await before.markSeen('cw', '700', 'sess');
    await before.setBulkBackfilled('sess');
    // The store that wrote them, and one that has not read anything yet, as after a restart.
    for (const store of [before, new MappingStore(storage, fakeMappings())]) {
      state.failing = true;
      await assert.rejects(store.getByChat('sess', 'a@wa'));
      await assert.rejects(store.getByConversation(1, 'sess'));
      await assert.rejects(store.getByConversation(1));
      await assert.rejects(store.hasSeen('cw', '700', 'sess'));
      await assert.rejects(store.isBulkBackfilled('sess'));
      await assert.rejects(store.patch('sess', 'a@wa', { name: 'Budi' }));
      await assert.rejects(store.unlinkByChatId('sess', 'a@wa'));
      state.failing = false;
      assert.equal((await store.getByChat('sess', 'a@wa'))?.conversationId, 1);
      assert.equal(await store.getByChat('sess', 'never@wa'), null, 'a chat that was never linked is still just unknown');
      assert.equal(await store.hasSeen('cw', '701', 'sess'), false);
    }
  });
}

test('one failed read that works a moment later is not an error', async () => {
  const inner = fakeStorage();
  let failNext = false;
  const store = new MappingStore({
    ...inner,
    get: async <T>(k: string) => {
      if (!failNext) return inner.get<T>(k);
      failNext = false;
      return null;
    },
  }, fakeMappings());
  await store.link('sess', 'a@wa', 'inst', { conversationId: 1, contactId: 1, sourceId: 'a' });
  failNext = true;
  assert.equal((await store.getByChat('sess', 'a@wa'))?.conversationId, 1);
});

test('a stored key that somebody else deleted reads as missing, not as a failure', async () => {
  const storage = fakeStorage();
  const store = new MappingStore(storage, fakeMappings());
  await store.link('sess', 'a@wa', 'inst', { conversationId: 1, contactId: 1, sourceId: 'a' });
  await store.markSeen('wa', 'm1', 'sess');
  for (const key of await storage.list()) if (key.startsWith('mapb:')) await storage.delete(key);
  assert.equal(await store.getByChat('sess', 'a@wa'), null);
});

test('the storage is listed once, not for every chat and marker it does not hold', async () => {
  const inner = fakeStorage();
  let lists = 0;
  const store = new MappingStore({ ...inner, list: async p => { lists++; return inner.list(p); } }, fakeMappings());
  await store.link('sess', 'a@wa', 'inst', { conversationId: 1, contactId: 1, sourceId: 'a' });
  lists = 0;
  await Promise.all(Array.from({ length: 50 }, (_, i) => store.getByChat('sess', `new${i}@wa`)));
  for (let i = 0; i < 50; i++) await store.hasSeen('wa', `new${i}`, 'sess');
  assert.ok(lists <= 1, `${lists} listings`);
});

test('the numbers of the sessions are kept, the thousand newest of them', async () => {
  const inner = fakeStorage();
  let writes = 0;
  const store = new MappingStore({ ...inner, set: async (k, v) => { writes++; return inner.set(k, v); } }, fakeMappings());
  await Promise.all(['a', 'b', 'c'].map((session, i) => store.noteNumber(session, i === 1 ? '62888' : '62899')));
  assert.deepEqual([await store.sameNumber('a'), await store.sameNumber('b'), await store.sameNumber('unknown')], [['c'], [], []]);
  await store.noteNumber('a', '62899'); // connected again
  assert.equal(writes, 3);
  for (let i = 0; i < 1000; i++) await store.noteNumber(`s${i}`, '62877');
  assert.deepEqual([(await store.sameNumber('c')).length, (await store.sameNumber('s0')).length], [0, 999]);
});

test('whether a session is gone is answered alike for every session that asks', async () => {
  const deleted: string[] = [];
  const rows: Parameters<typeof hostMappings>[1] = [];
  const store = new MappingStore(fakeStorage(), hostMappings(deleted, rows)).forDestination(accountA);
  await store.link('old', '628111@c.us', 'old', { conversationId: 42, contactId: 1, sourceId: 'a' });
  const [chat] = await store.linkedChats(() => true);
  const known = { sessionId: 'old', chatId: '628111@c.us' }; // an earlier thread: which conversation the chat has now is not said
  for (const asker of ['a', 'b']) assert.deepEqual([await store.sessionGone(chat, asker), await store.sessionGone(known, asker)], [false, false]);
  deleted.push('old');
  for (const asker of ['a', 'b', 'a']) assert.deepEqual([await store.sessionGone(chat, asker), await store.sessionGone(known, asker)], [true, true]);
  rows.length = 0; // the gateway removes the rows of a deleted session some time later
  assert.equal(await store.sessionGone(chat, 'b'), true);
});

test('a link whose conversation the gateway has given to another chat counts as none', async () => {
  const rows: NonNullable<Parameters<typeof hostMappings>[1]> = [];
  const store = new MappingStore(fakeStorage(), hostMappings([], rows)).forDestination(accountA);
  await store.link('s1', '628111@c.us', 's1', { conversationId: 42, contactId: 1, sourceId: 'a' });
  rows[0].sessionId = 's2';
  assert.equal(await store.getByChat('s1', '628111@c.us').catch((err: Error) => err.message), null);
  // The chat can be linked again, to a conversation of its own.
  await store.link('s1', '628111@c.us', 's1', { conversationId: 43, contactId: 1, sourceId: 'a' });
  assert.equal((await store.getByChat('s1', '628111@c.us'))?.conversationId, 43);
});
