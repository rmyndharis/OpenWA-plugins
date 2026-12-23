import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Adapter, { HOOK_PRIORITY } from './index.ts';
import type { PluginContext, HookHandler, WebhookHandler } from '../types/openwa';

function harness() {
  const hooks = new Map<string, HookHandler>();
  const routes = new Map<string, WebhookHandler>();
  const data = new Map<string, unknown>();
  const priorities: number[] = [];
  const warnings: string[] = [];
  let requests = 0;
  let storageWrites = 0;
  const ctx = {
    config: { baseUrl: 'https://rocket.example', sessionId: 'session-a' },
    storage: {
      list: async () => [...data.keys()],
      get: async (key: string) => structuredClone(data.get(key) ?? null),
      set: async (key: string, value: unknown) => {
        storageWrites++;
        data.set(key, structuredClone(value));
      },
    },
    logger: { error: () => {}, log: () => {}, warn: (line: string) => void warnings.push(line) },
    net: {
      fetch: async () => {
        requests++;
        // Deliberately unresolved networking must never keep the hook from returning.
        return new Promise(() => {});
      },
    },
    registerHook: (name: string, callback: HookHandler, priority: number) => {
      hooks.set(name, callback);
      priorities.push(priority);
    },
    registerWebhook: (name: string, callback: WebhookHandler) => {
      routes.set(name, callback);
    },
  } as unknown as PluginContext;
  const fire = (over: Record<string, unknown> = {}) =>
    hooks.get('message:received')!({
      event: 'message:received',
      source: 'Engine',
      sessionId: 'session-a',
      timestamp: new Date(),
      data: { id: 'wa1', chatId: '15550001111@c.us', fromMe: false, isGroup: false, type: 'text', body: 'hello' },
      ...over,
    });
  return { ctx, hooks, routes, fire, priorities, warnings, requests: () => requests, writes: () => storageWrites };
}

test('enable registers its hooks and verified ingress without network or engine calls', async () => {
  const h = harness();
  const plugin = new Adapter();
  await plugin.onEnable(h.ctx);
  try {
    const { hooks } = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'));
    assert.deepEqual([...h.hooks.keys()], hooks);
    assert.deepEqual([...h.routes.keys()], ['omnichannel']);
    assert.equal(h.priorities[0], HOOK_PRIORITY);
    assert.equal(h.requests(), 0);
  } finally {
    await plugin.onDisable();
  }
});

test('the inbound hook returns before a slow provider and does not claim the message', async () => {
  const h = harness();
  const plugin = new Adapter();
  await plugin.onEnable(h.ctx);
  try {
    const result = await h.fire();
    assert.equal(result.continue, true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.requests(), 1);
  } finally {
    await plugin.onDisable();
  }
});

test('the hook resolves the current session config rather than retaining the enable snapshot', async () => {
  const h = harness();
  const plugin = new Adapter();
  await plugin.onEnable(h.ctx);
  try {
    h.ctx.config = { baseUrl: 'https://other.example', sessionId: 'session-b' };
    await h.fire();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.writes(), 0, 'session-a is outside the new resolved binding');
    await h.fire({ sessionId: 'session-b' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.requests(), 1);
  } finally {
    await plugin.onDisable();
  }
});

test('disable marks health inactive and retires queued work', async () => {
  const h = harness();
  const plugin = new Adapter();
  await plugin.onEnable(h.ctx);
  await plugin.onDisable();
  assert.equal((await plugin.healthCheck()).healthy, false);
  await h.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.requests(), 0);
});

test('invalid config changes retire existing jobs and cannot report healthy', async () => {
  const h = harness();
  const plugin = new Adapter();
  await plugin.onEnable(h.ctx);
  try {
    h.ctx.config = { sessionId: 'session-a' };
    await assert.rejects(plugin.onConfigChange(h.ctx));
    assert.equal((await plugin.healthCheck()).healthy, false);
  } finally {
    await plugin.onDisable();
  }
});

test('a reply for a room this session does not know is reported once per room, without degrading plugin health', async () => {
  const h = harness();
  const plugin = new Adapter();
  await plugin.onEnable(h.ctx);
  try {
    for (const [room, reply] of [['widget-room', 'r1'], ['widget-room', 'r2'], ['other-session-room', 'r3']]) {
      await h.routes.get('omnichannel')!({
        verified: true,
        sessionId: 'session-a',
        instanceId: 'support',
        method: 'POST',
        headers: {},
        query: {},
        deliveryId: reply,
        rawBody: '',
        body: JSON.stringify({
          type: 'Message',
          _id: room,
          visitor: { token: 'widget-token' },
          messages: [{ _id: reply, agentId: 'agent', msg: 'widget reply' }],
        }),
      });
    }
    assert.deepEqual(h.warnings.map((line) => /room (\S+) is no known chat/.exec(line)?.[1]), [
      'widget-room',
      'other-session-room',
    ]);
    assert.equal((await plugin.healthCheck()).healthy, true);
    assert.equal(h.writes(), 0);
  } finally {
    await plugin.onDisable();
  }
});

test('health names what queued texts wait for, turns bad while Rocket.Chat cannot be reached and recovers by itself', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000_000 });
  const h = harness();
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  let answer = async (path: string): Promise<{ status: number; body: object }> => {
    throw new Error(`getaddrinfo ENOTFOUND rocket.example ${path}`);
  };
  h.ctx.net.fetch = async (url) => {
    const { status, body } = await answer(new URL(url).pathname);
    return { ok: status === 200, status, statusText: '', headers: {}, body: JSON.stringify(body) };
  };
  const plugin = new Adapter();
  await plugin.onEnable(h.ctx);
  try {
    await h.fire();
    await settle();
    let health = await plugin.healthCheck();
    assert.equal(health.healthy, false);
    assert.match(health.message, /1 pending \(Rocket\.Chat cannot be reached\)/);

    answer = async (path) =>
      path.endsWith('/room')
        ? { status: 400, body: { success: false, errorType: 'no-agent-online' } }
        : { status: 200, body: { success: true } };
    t.mock.timers.tick(10_000);
    await settle();
    health = await plugin.healthCheck();
    assert.equal(health.healthy, true);
    assert.match(health.message, /1 pending \(no agent is online\)/);

    answer = async () => ({ status: 200, body: { success: true, room: { _id: 'room-1' } } });
    t.mock.timers.tick(60_000);
    await settle();
    health = await plugin.healthCheck();
    assert.equal(health.healthy, true);
    assert.match(health.message, /0 pending, 0 dead letter/);
  } finally {
    await plugin.onDisable();
  }
});

test('in-flight work from a retired config generation does not degrade replacement health', async () => {
  const h = harness();
  let releaseFetch!: () => void;
  const heldFetch = new Promise<void>((resolve) => {
    releaseFetch = resolve;
  });
  h.ctx.net.fetch = async () => {
    await heldFetch;
    return { ok: true, status: 200, statusText: 'OK', headers: {}, body: '{"success":true}' };
  };
  const plugin = new Adapter();
  await plugin.onEnable(h.ctx);
  try {
    await h.fire();
    await new Promise((resolve) => setImmediate(resolve));
    h.ctx.config = { baseUrl: 'https://other.example', sessionId: 'session-b' };
    await plugin.onConfigChange(h.ctx);
    releaseFetch();
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await plugin.healthCheck()).healthy, true);
  } finally {
    await plugin.onDisable();
  }
});

// A message whose id the engine could not read arrives with id ''. It used to be dropped without a trace.
test('a text message with no readable id is relayed', async () => {
  const h = harness();
  const plugin = new Adapter();
  await plugin.onEnable(h.ctx);
  try {
    const noId = (body: string) => ({ data: { id: '', chatId: '15550001111@c.us', fromMe: false, isGroup: false, type: 'text', body, timestamp: 1700000000 } });
    await h.fire(noId('hello'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.requests(), 1);
  } finally {
    await plugin.onDisable();
  }
});

test('malformed omnichannel webhook payload is ignored without triggering retry or unhealthy state', async () => {
  const h = harness();
  const plugin = new Adapter();
  await plugin.onEnable(h.ctx);
  try {
    await assert.doesNotReject(
      Promise.resolve(
        h.routes.get('omnichannel')!({
          verified: true,
          sessionId: 'session-a',
          instanceId: 'support',
          method: 'POST',
          headers: {},
          query: {},
          deliveryId: 'bad-json',
          rawBody: '{not json',
          body: '{not json',
        }),
      ),
    );
    assert.equal((await plugin.healthCheck()).healthy, true);
  } finally {
    await plugin.onDisable();
  }
});

test('the first timer tick after enable empties a namespace unused for 30 days, configured or not, but its chat mappings', async (t) => {
  const { ctx } = harness();
  const links = [{ chatId: '15550001111@c.us', token: 'tok' }];
  const rows = new Map<string, unknown>([
    [
      'rocket-v1:retired',
      {
        version: 1,
        links,
        pending: [],
        dead: [],
        inboundSeen: [JSON.stringify(['15550001111@c.us', 'wa-1'])],
        outboundSeen: [],
        savedAt: Date.now() - 31 * 24 * 60 * 60 * 1000,
      },
    ],
  ]);
  const warnings: string[] = [];
  Object.assign(ctx, {
    storage: {
      get: async (k: string) => structuredClone(rows.get(k) ?? null),
      set: async (k: string, v: unknown) => void rows.set(k, structuredClone(v)),
      delete: async (k: string) => void rows.delete(k),
      list: async (prefix = '') => [...rows.keys()].filter((k) => k.startsWith(prefix)),
    },
    logger: { error: () => {}, log: () => {}, warn: (m: string) => warnings.push(m) },
  });
  t.mock.timers.enable({ apis: ['setInterval'] });
  const adapter = new Adapter();
  await adapter.onEnable(ctx);
  t.mock.timers.tick(10_000);
  for (let i = 0; i < 10; i++) await new Promise((res) => setImmediate(res));
  const retired = rows.get('rocket-v1:retired') as { links: unknown; inboundSeen: unknown[] };
  assert.deepEqual(retired.links, links);
  assert.deepEqual(retired.inboundSeen, []);
  assert.deepEqual(warnings, [
    'Rocket.Chat retention cleared queued messages and delivery history in 1 namespace(s) unused for 30 days',
  ]);
  await adapter.onDisable();
});

test('changing a session override destination evicts that session old bridge from timer pumps', async (t) => {
  const { ctx, fire } = harness();
  let liveConfig: Record<string, unknown> = { ...ctx.config };
  Object.defineProperty(ctx, 'config', { get: () => liveConfig, configurable: true });
  const fetchedUrls: string[] = [];
  ctx.net.fetch = async (url) => {
    fetchedUrls.push(url);
    return { ok: false, status: 503, statusText: 'Service Unavailable', headers: {}, body: '' };
  };
  t.mock.timers.enable({ apis: ['setInterval'] });
  const adapter = new Adapter();
  await adapter.onEnable(ctx);

  // Enqueue one failing message on origin A
  await fire({
    data: { id: 'm1', chatId: '15550001111@c.us', from: '15550001111@c.us', to: 'me', body: 'hi', type: 'text', fromMe: false, isGroup: false, timestamp: 1 },
  });
  for (let i = 0; i < 10; i++) await new Promise((res) => setImmediate(res));
  assert.ok(fetchedUrls.some((u) => u.startsWith('https://rocket.example/')));

  // Session switches to origin B; old bridge for session-a is evicted
  fetchedUrls.length = 0;
  liveConfig = { ...liveConfig, baseUrl: 'https://rocket-b.example' };
  await fire({
    data: { id: 'm2', chatId: '15550001111@c.us', from: '15550001111@c.us', to: 'me', body: 'hi2', type: 'text', fromMe: false, isGroup: false, timestamp: 2 },
  });
  for (let i = 0; i < 10; i++) await new Promise((res) => setImmediate(res));
  assert.ok(fetchedUrls.some((u) => u.startsWith('https://rocket-b.example/')));
  fetchedUrls.length = 0;

  // Timer tick only pumps origin B, never retired origin A
  t.mock.timers.tick(60_000);
  for (let i = 0; i < 10; i++) await new Promise((res) => setImmediate(res));
  assert.equal(fetchedUrls.some((u) => u.startsWith('https://rocket.example/')), false);
  await adapter.onDisable();
});

