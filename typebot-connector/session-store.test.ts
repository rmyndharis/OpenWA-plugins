import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PluginStorage } from '../types/openwa';
import type { SessionState } from './typebot-types.ts';
import { SessionStore } from './session-store.ts';

function fakeStorage(): PluginStorage {
  const m = new Map<string, unknown>();
  return {
    get: async <T>(k: string) => (m.has(k) ? (m.get(k) as T) : null),
    set: async (k, v) => void m.set(k, v),
    delete: async k => void m.delete(k),
    list: async (p = '') => [...m.keys()].filter(k => k.startsWith(p)),
  };
}

test('set then get round-trips; clear removes', async () => {
  const store = new SessionStore(fakeStorage());
  const state: SessionState = { sessionId: 'S', awaiting: { kind: 'text', blockId: 'b', attachmentsEnabled: false }, lastActivity: 5 };
  assert.equal(await store.get('k'), null);
  await store.set('k', state);
  assert.deepEqual(await store.get('k'), state);
  await store.clear('k');
  assert.equal(await store.get('k'), null);
});

// A completed flow clears its own row; an abandoned one would otherwise sit there for the life of the
// install, and the host (before 0.26.0) stats every stored key on every write, so it taxes every later turn.
test('prune drops a row nobody has answered for seven days, on any WhatsApp session', async () => {
  const DAY = 24 * 60 * 60 * 1000;
  const storage = fakeStorage();
  const store = new SessionStore(storage);
  const st = (lastActivity: number, keepMs?: number): SessionState =>
    ({ sessionId: 'S', awaiting: { kind: 'text', blockId: 'b', attachmentsEnabled: false }, lastActivity, keepMs });
  await store.set('gone:62811@c.us', st(0));
  await store.set('live:62822@c.us', st(DAY));
  await store.set('gone:62833@c.us', st(0, 7 * DAY));
  await store.set('live:62844@c.us', st(0, 14 * DAY)); // its session waits 14 days for an answer
  await storage.set('manifest', { not: 'a session' }); // a package-owned stem a bare list() can surface
  assert.equal(await store.prune(7 * DAY + 1), 2);
  assert.deepEqual((await storage.list()).sort(), ['manifest', 'sess:live:62822@c.us', 'sess:live:62844@c.us']);
});

test('session keys stay within OpenWA 0.28.0 184-byte storage key limit and are still pruned', async () => {
  const inner = fakeStorage();
  const capped: PluginStorage = {
    ...inner,
    set: async (k, v) => {
      assert.ok(Buffer.byteLength(k, 'utf8') <= 184, `storage key exceeded 184 bytes (${Buffer.byteLength(k, 'utf8')}): ${k}`);
      return inner.set(k, v);
    },
  };
  const store = new SessionStore(capped);
  const longSession = 's'.repeat(128);
  const key = `${longSession}:120363012345678901-1600000000@g.us:123456789012345@lid`;
  const state: SessionState = { sessionId: 'S', awaiting: { kind: 'text', blockId: 'b', attachmentsEnabled: false }, lastActivity: 0 };
  await store.set(key, state);
  assert.deepEqual(await store.get(key), state);
  assert.equal(await store.prune(8 * 24 * 60 * 60 * 1000), 1);
  assert.equal(await store.get(key), null);
});
