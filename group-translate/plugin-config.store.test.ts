import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { PluginConfigStore } from './plugin-config.store';
import type { GroupState, ParticipantState } from './core/ports';

function makeStorage() {
  const data = new Map<string, unknown>();
  const calls: Record<string, unknown[][]> = { get: [], set: [], delete: [], list: [] };
  return {
    get: async (k: string) => {
      calls.get.push([k]);
      return data.has(k) ? (data.get(k) as unknown) : null;
    },
    set: async (k: string, v: unknown) => {
      calls.set.push([k, v]);
      data.set(k, v);
    },
    delete: async (k: string) => {
      calls.delete.push([k]);
      data.delete(k);
    },
    list: async () => {
      calls.list.push([]);
      return [...data.keys()];
    },
    calls,
  };
}

test('returns a default inactive state for an unknown group', async () => {
  const store = new PluginConfigStore(makeStorage() as never);
  const state = await store.load('s', 'g@g.us');
  assert.equal(state.sessionId, 's');
  assert.equal(state.chatId, 'g@g.us');
  assert.equal(state.active, false);
  assert.equal(state.announced, false);
  assert.deepEqual(state.participants, {});
  assert.deepEqual(state.delegatedControllers, []);
});

test('round-trips a saved state under a per-group key', async () => {
  const storage = makeStorage();
  const store = new PluginConfigStore(storage as never);
  const state: GroupState = {
    sessionId: 's',
    chatId: 'g@g.us',
    active: true,
    participants: { '111@lid': { lang: 'en', source: 'pinned', enabled: true, samples: 1, updatedAt: 'x' } },
    delegatedControllers: ['222@lid'],
    announced: true,
  };
  await store.save(state);
  assert.deepEqual(storage.calls.set[0], ['group:s:g@g.us', state]);
  assert.deepEqual(await store.load('s', 'g@g.us'), state);
});

const DAY = 24 * 60 * 60 * 1000;
const member = (over: Partial<ParticipantState> = {}): ParticipantState =>
  ({ lang: 'es', source: 'learned', enabled: true, samples: 3, updatedAt: '', ...over });
const group = (chatId: string, participants: Record<string, ParticipantState>): GroupState =>
  ({ sessionId: 's', chatId, active: true, participants, delegatedControllers: [], announced: false });

test('save drops a learned member silent for 90 days and keeps every choice someone made', async () => {
  const store = new PluginConfigStore(makeStorage() as never);
  const now = Date.now();
  const ago = (ms: number) => new Date(now - ms).toISOString();
  await store.save(group('g@g.us', {
    'quiet@c.us': member({ seenAt: ago(91 * DAY), pushName: 'Quiet' }),
    'recent@c.us': member({ seenAt: ago(89 * DAY) }),
    'pinned@c.us': member({ source: 'pinned', seenAt: ago(400 * DAY) }),
    'ignored@c.us': member({ enabled: false, seenAt: ago(400 * DAY) }),
    'older@c.us': member({ updatedAt: ago(400 * DAY) }), // stored before members carried seenAt
  }));
  const saved = (await store.load('s', 'g@g.us')).participants;
  assert.deepEqual(Object.keys(saved).sort(), ['ignored@c.us', 'older@c.us', 'pinned@c.us', 'recent@c.us']);
  assert.ok(Date.parse(saved['older@c.us'].seenAt!) >= now, 'an entry from before starts its 90 days now');
});

test('sweep applies the same expiry to every stored group and rewrites only those it changed', async () => {
  const storage = makeStorage();
  const store = new PluginConfigStore(storage as never);
  await storage.set('group:s:a@g.us', group('a@g.us', { 'x@c.us': member({ seenAt: new Date(Date.now() - 91 * DAY).toISOString() }) }));
  await storage.set('group:s:b@g.us', group('b@g.us', { 'y@c.us': member({ seenAt: new Date().toISOString() }) }));
  storage.calls.set.length = 0;
  await store.sweep();
  assert.deepEqual((await store.load('s', 'a@g.us')).participants, {});
  assert.deepEqual(Object.keys((await store.load('s', 'b@g.us')).participants), ['y@c.us']);
  assert.deepEqual(storage.calls.set.map((c) => c[0]), ['group:s:a@g.us']);
});

test('sweep runs each group under the lock its messages take', async () => {
  const storage = makeStorage();
  const store = new PluginConfigStore(storage as never);
  await storage.set('group:s:a@g.us', group('a@g.us', { 'x@c.us': member({ seenAt: new Date(Date.now() - 91 * DAY).toISOString() }) }));
  const locked: string[] = [];
  await store.sweep(Date.now(), async (key, fn) => {
    locked.push(key);
    await fn();
  });
  assert.deepEqual(locked, ['s:a@g.us']);
  assert.deepEqual((await store.load('s', 'a@g.us')).participants, {});
});


test('a message in more groups than the host takes calls at once loads the state of each', async () => {
  let open = 0;
  const storage = {
    get: async (key: string) => {
      if (open >= 32) throw new Error('capability call rejected: too many concurrent capability calls (limit 32)');
      open++;
      await new Promise(resolve => setImmediate(resolve));
      open--;
      return { chatId: key };
    },
  };
  const store = new PluginConfigStore(storage as never);
  const chats = Array.from({ length: 40 }, (_, i) => `g${i}@g.us`);
  const states = await Promise.all(chats.map(chatId => store.load('s1', chatId)));
  assert.deepEqual(states.map(state => state.chatId), chats.map(chatId => `group:s1:${chatId}`));
});
