import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import ChatwootAdapter from './index.ts';
import { MappingStore, destinationIdentity } from './mapping-store.ts';
import { MAX_PENDING_RETRIES, RETRY_INTERVAL_MS, RETRY_MAX_AGE_MS } from './retry.ts';
import type { PluginContext, WebhookHandler } from '../types/openwa';

// A wall-clock base for queue fixtures: drainRetries drops entries older than RETRY_MAX_AGE_MS.
const T0 = Date.now();

function fakeCtx(config: Record<string, unknown>) {
  const hooks: string[] = [];
  const routes: string[] = [];
  const cbs: Record<string, (h: unknown) => Promise<{ continue: boolean }>> = {};
  const priorities: Record<string, number | undefined> = {};
  let fetches = 0;
  const storageMap = new Map<string, unknown>();
  const ctx = {
    config,
    storage: {
      get: async (k: string) => (storageMap.has(k) ? storageMap.get(k) : null),
      set: async (k: string, v: unknown) => void storageMap.set(k, v),
      delete: async (k: string) => void storageMap.delete(k),
      list: async () => [...storageMap.keys()],
    },
    mappings: { upsert: async () => {}, get: async () => null, getByProvider: async () => null },
    net: { fetch: async () => { fetches++; return { ok: true, status: 200, headers: {}, body: '{}' }; } },
    conversations: { send: async () => ({}) },
    handover: { set: async () => ({}) },
    engine: { canonicalChatId: async (_s: string, c: string) => c },
    logger: { log: () => {}, debug: () => {}, warn: () => {}, error: () => {} },
    registerHook: (event: string, cb: (h: unknown) => Promise<{ continue: boolean }>, priority?: number) => {
      hooks.push(event);
      cbs[event] = cb;
      priorities[event] = priority;
    },
    registerWebhook: (route: string) => void routes.push(route),
  } as unknown as PluginContext;
  return { ctx, hooks, routes, cbs, fetches: () => fetches, storageMap, priorities };
}

const goodConfig = { baseUrl: 'https://chat.acme.com', apiToken: 'tok', accountId: 3, inboxId: 7 };

test('onEnable registers the message:received + message:sent + session:ready hooks and the chatwoot ingress route', async () => {
  const { ctx, hooks, routes } = fakeCtx(goodConfig);
  await new ChatwootAdapter().onEnable(ctx);
  assert.deepEqual(hooks, ['message:received', 'message:sent', 'session:ready']);
  assert.deepEqual(routes, ['chatwoot']);
});

// Observer band (PLUGIN-STANDARD.md "Co-installation"): must run before any responder, or a claiming
// responder (chat-flow, group-translate) silently ends the chain before the relay ever sees the message.
test('relays at observer priority on every hook', async () => {
  const { ctx, priorities } = fakeCtx(goodConfig);
  await new ChatwootAdapter().onEnable(ctx);
  assert.deepEqual(priorities, { 'message:received': 20, 'message:sent': 20, 'session:ready': 20 });
});

test('message:sent is registered even when relayOwnMessages=false (gate is per-event, not at enable)', async () => {
  const { ctx, hooks } = fakeCtx({ ...goodConfig, relayOwnMessages: false });
  await new ChatwootAdapter().onEnable(ctx);
  assert.ok(hooks.includes('message:sent'));
});

test('relayOwnMessages=false gates the message:sent handler off (no Chatwoot API call)', async () => {
  const { ctx, cbs, fetches } = fakeCtx({ ...goodConfig, relayOwnMessages: false });
  await new ChatwootAdapter().onEnable(ctx);
  const r = await cbs['message:sent']({
    sessionId: 'sess',
    source: 'Engine',
    data: { id: 'x', fromMe: true, chatId: 'c@wa', body: 'hi', type: 'chat', isGroup: false },
  });
  await new Promise(res => setImmediate(res)); // let any detached work settle (there should be none)
  assert.deepEqual(r, { continue: true });
  assert.equal(fetches(), 0);
});

test('onEnable rejects a baseUrl carrying a path (the address-bar copy-paste)', async () => {
  // `base()` appends /api/v1/accounts/<id> to this value, so a URL copied out of the Chatwoot dashboard
  // produces .../app/accounts/2/settings/inboxes/8/api/v1/... and 404s every single request — while enable
  // succeeds and healthCheck stays green until the retries burn out.
  for (const bad of [
    'https://chat.acme.com/app',
    'https://chat.acme.com/app/accounts/2/settings/inboxes/8',
    'https://chat.acme.com?foo=1',
    'https://chat.acme.com#inbox',
  ]) {
    const { ctx } = fakeCtx({ ...goodConfig, baseUrl: bad });
    await assert.rejects(new ChatwootAdapter().onEnable(ctx), /baseUrl must be the Chatwoot origin/);
  }
  // A bare origin, with or without the trailing slash `base()` already strips, stays valid.
  for (const ok of ['https://chat.acme.com', 'https://chat.acme.com/', 'https://chat.acme.com:8443']) {
    const { ctx } = fakeCtx({ ...goodConfig, baseUrl: ok });
    await new ChatwootAdapter().onEnable(ctx);
  }
});

test('healthCheck surfaces the last relay error, so the cause is visible without server logs', async () => {
  // The whole point of #63: the error exists and is logged, but the log only reaches container stdout.
  // The dashboard shows healthCheck's message, so the reason has to ride along with the counters.
  const { ctx, cbs } = fakeCtx(goodConfig);
  const adapter = new ChatwootAdapter();
  await adapter.onEnable(ctx);
  await cbs['message:received']({
    sessionId: 'sess',
    source: 'Engine',
    data: { id: 'm1', fromMe: false, chatId: '628123@c.us', body: 'hi', type: 'chat', isGroup: false },
  });
  // The hook fires the relay off-thread so a slow Chatwoot never blocks the WA pipeline — let it settle.
  for (let i = 0; i < 10; i++) await new Promise(res => setImmediate(res));
  const h = await adapter.healthCheck();
  assert.match(h.message ?? '', /last error: /);
  await adapter.onDisable();
});

test('healthCheck reports the pending retry backlog (healthy — pending is transient)', async () => {
  const { ctx, storageMap } = fakeCtx(goodConfig);
  storageMap.set('retry:sess:m1', { sessionId: 'sess', chatId: 'c@wa', msg: { id: 'm1' }, attempts: 1, enqueuedAt: T0 + 1 });
  const adapter = new ChatwootAdapter();
  await adapter.onEnable(ctx);
  const h = await adapter.healthCheck();
  assert.equal(h.healthy, true);
  assert.match(h.message ?? '', /1 message\(s\) pending retry/);
  await adapter.onDisable();
});

test('healthCheck is UNHEALTHY when the retry queue is saturated (at capacity → dropping oldest)', async () => {
  const { ctx, storageMap } = fakeCtx(goodConfig);
  for (let i = 0; i < MAX_PENDING_RETRIES; i++) {
    storageMap.set(`retry:sess:m${i}`, { sessionId: 'sess', chatId: 'c', msg: { id: `m${i}` }, attempts: 1, enqueuedAt: T0 + i });
  }
  const adapter = new ChatwootAdapter();
  await adapter.onEnable(ctx);
  const h = await adapter.healthCheck();
  assert.equal(h.healthy, false); // active data loss must not read as healthy
  assert.match(h.message ?? '', /queue full, dropping oldest/);
  await adapter.onDisable();
});

test('healthCheck says so when the retry queue cannot be read', async () => {
  const { ctx } = fakeCtx(goodConfig);
  ctx.storage.list = async () => { throw new Error('EIO: i/o error'); }; // OpenWA 0.41.4 and later
  const adapter = new ChatwootAdapter();
  await adapter.onEnable(ctx);
  const h = await adapter.healthCheck();
  assert.equal(h.healthy, false);
  assert.match(h.message ?? '', /could not be read.*EIO/);
  await adapter.onDisable();
});

test('healthCheck is healthy with an empty queue; onDisable/onUnload run cleanly (timer cleared)', async () => {
  const { ctx } = fakeCtx(goodConfig);
  const adapter = new ChatwootAdapter();
  await adapter.onEnable(ctx);
  assert.deepEqual(await adapter.healthCheck(), { healthy: true, message: undefined });
  await adapter.onDisable();
  await adapter.onUnload();
});

// A drain attempt used to leave the dead link alone, because each of them would have made one more conversation nobody
// was linked to. The new conversation is linked before anything is posted into it, so the next attempt finds it.
test('the retry drain moves a message whose conversation was deleted to a new one', async (t) => {
  // relayOwnMessages off so the message:sent dispatch below captures this session's resolved config
  // without relaying anything: the drain re-posts only for sessions the plugin has actually seen an
  // event for, because that dispatch is the only place a per-session config resolves.
  const { ctx, storageMap, cbs } = fakeCtx({ ...goodConfig, relayOwnMessages: false });
  // A stale mapping: Chatwoot conversation 55 is gone (operator deleted it out of band) but the mapping
  // still points at it.
  storageMap.set(`${destinationIdentity(goodConfig)}:conv:sess:c@wa`, { conversationId: 55, contactId: 9, sourceId: 'src' });
  // Queued as if an earlier live relay against it already failed once.
  storageMap.set('retry:sess:m1', {
    destination: destinationIdentity(goodConfig),
    sessionId: 'sess',
    chatId: 'c@wa',
    msg: { id: 'm1', from: 'x', to: 'y', chatId: 'c@wa', body: 'hi', type: 'chat', timestamp: 0, fromMe: false, isGroup: false },
    attempts: 0,
    enqueuedAt: T0 + 1,
  });
  // A minimal Chatwoot double: the stale conversation is gone, a contact search and a fresh conversation work.
  const calls: string[] = [];
  ctx.net.fetch = (async (url: string, init?: { method?: string }) => {
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url}`);
    if (url.includes('/contacts/search')) {
      return {
        ok: true, status: 200, headers: {},
        body: JSON.stringify({ payload: [{ id: 9, identifier: 'c@wa', contact_inboxes: [{ inbox: { id: 7 }, source_id: 'src' }] }] }),
      };
    }
    if (/\/contacts\/\d+\/conversations$/.test(url)) return { ok: true, status: 200, headers: {}, body: JSON.stringify({ payload: [] }) };
    if (method === 'POST' && url.endsWith('/conversations')) return { ok: true, status: 200, headers: {}, body: JSON.stringify({ id: 200 }) };
    if (method === 'POST' && url.endsWith('/conversations/55/messages')) return { ok: false, status: 404, headers: {}, body: '{"error":"Resource could not be found"}' };
    return { ok: true, status: 200, headers: {}, body: '{}' };
  }) as typeof ctx.net.fetch;

  // Fake the retry timer so the drain runs synchronously under test control instead of after a real 30s wait.
  t.mock.timers.enable({ apis: ['setInterval'] });
  const adapter = new ChatwootAdapter();
  await adapter.onEnable(ctx);
  // One event for this session, so its config is resolved and captured the way production does.
  await cbs['message:sent']({
    source: 'Engine', sessionId: 'sess', timestamp: new Date(),
    data: { id: 'seen', from: 'me', to: 'x', chatId: 'other@wa', body: 'x', type: 'chat', timestamp: 0, fromMe: true, isGroup: false },
  });
  t.mock.timers.tick(RETRY_INTERVAL_MS);
  // The drain's own work (storage + the fetch double above) all settles on real promises; flush them.
  for (let i = 0; i < 5; i++) await new Promise(res => setImmediate(res));

  assert.deepEqual(calls.filter(c => c.startsWith('POST')).map(c => c.replace(/^.*\/accounts\/\d+/, '')), [
    '/conversations/55/messages', '/conversations', '/conversations/200/messages',
  ]);
  assert.equal(storageMap.has('retry:sess:m1'), false);

  await adapter.onDisable();
});

test('the retry drain never re-posts one session\'s message with another session\'s Chatwoot account', async (t) => {
  // ctx.config resolves the firing session's slice only inside a hook or webhook dispatch; on the retry
  // timer it falls back to the base slice, and no capability resolves another session's config. The
  // drain used to re-post every queued entry with that base slice, so on the multi-tenant shape this
  // plugin advertises, tenant B's customer message went to tenant A's helpdesk with tenant A's token,
  // and for a chat with no mapping yet it minted the conversation there and stored the mapping for good.
  const { ctx, storageMap, cbs } = fakeCtx({ ...goodConfig, relayOwnMessages: false });
  // Queued for a session this worker has never dispatched an event for.
  storageMap.set('retry:tenantB:m1', {
    destination: destinationIdentity(goodConfig),
    sessionId: 'tenantB',
    chatId: 'c@wa',
    msg: { id: 'm1', from: 'x', to: 'y', chatId: 'c@wa', body: 'hi', type: 'chat', timestamp: 0, fromMe: false, isGroup: false },
    attempts: 0,
    enqueuedAt: T0 + 1,
  });
  const calls: string[] = [];
  ctx.net.fetch = (async (url: string, init?: { method?: string }) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    return { ok: true, status: 200, headers: {}, body: '{}' };
  }) as typeof ctx.net.fetch;

  t.mock.timers.enable({ apis: ['setInterval'] });
  const adapter = new ChatwootAdapter();
  await adapter.onEnable(ctx);
  t.mock.timers.tick(RETRY_INTERVAL_MS);
  await new Promise(res => setImmediate(res));
  await new Promise(res => setImmediate(res));

  assert.deepEqual(calls, [], 'nothing may be posted for a session whose own config cannot be resolved');
  const held = storageMap.get('retry:tenantB:m1') as { attempts: number } | undefined;
  assert.ok(held, 'the entry is kept, not delivered and not dropped');
  assert.equal(held?.attempts, 0, 'and not counted as a failed attempt: a retry could never have fixed this');

  // Once that session dispatches an event, its slice is captured and the entry drains normally.
  await cbs['message:sent']({
    source: 'Engine', sessionId: 'tenantB', timestamp: new Date(),
    data: { id: 'seen', from: 'me', to: 'x', chatId: 'other@wa', body: 'x', type: 'chat', timestamp: 0, fromMe: true, isGroup: false },
  });
  t.mock.timers.tick(RETRY_INTERVAL_MS);
  await new Promise(res => setImmediate(res));
  await new Promise(res => setImmediate(res));
  assert.ok(calls.length > 0, 'a known session drains as before');

  await adapter.onDisable();
});

test('onEnable throws on missing / invalid config', async () => {
  const { ctx } = fakeCtx({ baseUrl: 'https://x' }); // missing apiToken, accountId, inboxId
  await assert.rejects(new ChatwootAdapter().onEnable(ctx), /missing\/invalid config/);
});

test('onEnable rejects a non-https or credentialed baseUrl (fail fast, not per-message)', async () => {
  // The host net allowlist only admits an https, credential-free host, so these would otherwise enable
  // "healthy" and then silently fail every inbound relay.
  await assert.rejects(new ChatwootAdapter().onEnable(fakeCtx({ ...goodConfig, baseUrl: 'http://chat.acme.com' }).ctx), /https/);
  await assert.rejects(new ChatwootAdapter().onEnable(fakeCtx({ ...goodConfig, baseUrl: 'https://user:pw@chat.acme.com' }).ctx), /credential/);
  await assert.rejects(new ChatwootAdapter().onEnable(fakeCtx({ ...goodConfig, baseUrl: 'not a url' }).ctx), /valid URL/);
});

test('healthCheck reports chats whose history import gave up', async () => {
  const plugin = new ChatwootAdapter();
  await plugin.onEnable(fakeCtx(goodConfig).ctx);
  // Driving this through the real path needs a hook registration plus three consecutive failing
  // backfills, which inbound.test.ts already covers; this cast pins only the healthCheck wiring.
  (plugin as unknown as { backfillExhausted: Set<string> }).backfillExhausted.add('s1 c@c.us');
  const health = await plugin.healthCheck();
  assert.match(health.message ?? '', /1 chat\(s\) gave up on history import/);
  // A gave-up history import doesn't touch the live relay, so it must not flip the health verdict.
  assert.equal(health.healthy, true);
});

test('an invalid per-session config in message:received or message:sent warns and returns {continue:true} without throwing', async () => {
  let live: Record<string, unknown> = { ...goodConfig };
  const warnings: string[] = [];
  const { ctx, cbs } = fakeCtx(goodConfig);
  Object.defineProperty(ctx, 'config', { get: () => live });
  ctx.logger.warn = (m: string) => warnings.push(m);
  const plugin = new ChatwootAdapter();
  await plugin.onEnable(ctx);

  live = { ...goodConfig, baseUrl: 'http://insecure.example.com' };
  const r1 = await cbs['message:received']({
    sessionId: 'sess',
    source: 'Engine',
    data: { id: 'm1', fromMe: false, chatId: '628123@c.us', body: 'hi', type: 'chat', isGroup: false },
  });
  const r2 = await cbs['message:sent']({
    sessionId: 'sess',
    source: 'Engine',
    data: { id: 'm2', fromMe: true, chatId: '628123@c.us', body: 'hi', type: 'chat', isGroup: false },
  });
  assert.deepEqual(r1, { continue: true });
  assert.deepEqual(r2, { continue: true });
  assert.equal(warnings.length, 2);
  await plugin.onDisable();
});

test('wildcard sessionId="*" on chatwoot ingress routes outbound reply without polluting sessionConfigs', async () => {
  let webhookCb: WebhookHandler | undefined;
  const sent: unknown[] = [];
  const { ctx } = fakeCtx(goodConfig);
  ctx.registerWebhook = (_route, cb) => {
    webhookCb = cb;
  };
  ctx.conversations.send = async (env) => {
    sent.push(env);
    return { messageId: 'WA_1', timestamp: 0 };
  };
  const plugin = new ChatwootAdapter();
  await plugin.onEnable(ctx);

  await new MappingStore(ctx.storage, ctx.mappings)
    .forDestination(goodConfig)
    .link('sess', '628123@c.us', 'sess', { conversationId: 55, contactId: 1, sourceId: 'src' });

  const rawBody = JSON.stringify({
    event: 'message_created',
    message_type: 'outgoing',
    private: false,
    id: 91,
    content: 'hello from wildcard',
    account: { id: 3 },
    inbox: { id: 7 },
    conversation: { id: 55 },
  });
  const res = await webhookCb!({
    instanceId: 'inst',
    method: 'POST',
    sessionId: '*',
    body: rawBody,
    rawBody,
    verified: true,
    deliveryId: 'd1',
    headers: {},
    query: {},
  });
  assert.deepEqual(res, { status: 200 });
  assert.deepEqual(sent, [{ sessionId: 'sess', chatId: '628123@c.us', type: 'text', text: 'hello from wildcard' }]);
  const sessionConfigs = (plugin as unknown as { sessionConfigs: Map<string, unknown> }).sessionConfigs;
  assert.equal(sessionConfigs.has('*'), false, 'must not store wildcard literal in sessionConfigs');
  await plugin.onDisable();
});

// A Chatwoot double for the 404 recovery: conversation 55 is gone, the contact still exists, and a
// replacement conversation (200) can be created.
function rebuildingChatwoot(calls: string[]) {
  return (async (url: string, init?: { method?: string }) => {
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url}`);
    if (url.includes('/contacts/search')) {
      return {
        ok: true, status: 200, headers: {},
        body: JSON.stringify({ payload: [{ id: 9, identifier: 'c@wa', contact_inboxes: [{ inbox: { id: 7 }, source_id: 'src' }] }] }),
      };
    }
    if (/\/contacts\/\d+\/conversations$/.test(url)) return { ok: true, status: 200, headers: {}, body: JSON.stringify({ payload: [] }) };
    if (method === 'POST' && url.endsWith('/conversations')) return { ok: true, status: 200, headers: {}, body: JSON.stringify({ id: 200 }) };
    if (method === 'POST' && url.endsWith('/conversations/55/messages')) return { ok: false, status: 404, headers: {}, body: '{"error":"Resource could not be found"}' };
    return { ok: true, status: 200, headers: {}, body: JSON.stringify({ id: 1 }) };
  }) as PluginContext['net']['fetch'];
}

const inboundHook = {
  source: 'Engine', sessionId: 'sess', timestamp: new Date(),
  data: { id: 'live1', from: 'c@wa', to: 'y', chatId: 'c@wa', body: 'hi', type: 'chat', timestamp: 0, fromMe: false, isGroup: false },
};

// The relay is fired off the hook, so wait for it on the event loop instead of on a timer.
async function settle(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await new Promise(res => setImmediate(res));
}

test('a live inbound that rebuilds a deleted conversation hands the chat back to the bots', async () => {
  const { ctx, storageMap, cbs } = fakeCtx(goodConfig);
  storageMap.set(`${destinationIdentity(goodConfig)}:conv:sess:c@wa`, { conversationId: 55, contactId: 9, sourceId: 'src', handoverState: 'human' });
  const calls: string[] = [];
  ctx.net.fetch = rebuildingChatwoot(calls);
  const handovers: unknown[] = [];
  ctx.handover.set = (async (key: unknown, state: unknown) => void handovers.push([key, state])) as typeof ctx.handover.set;

  const adapter = new ChatwootAdapter();
  await adapter.onEnable(ctx);
  await cbs['message:received'](inboundHook);
  await settle(() => calls.some(c => c.endsWith('/conversations/200/messages')));

  assert.ok(calls.some(c => c.endsWith('/conversations/200/messages')), 'the message lands in the replacement conversation');
  assert.deepEqual(handovers, [[{ sessionId: 'sess', chatId: 'c@wa', instanceId: 'sess' }, 'bot']]);
  await adapter.onDisable();
});

test('a rebuild that outlives a destination change does not touch handover', async () => {
  const { ctx, storageMap, cbs } = fakeCtx({ ...goodConfig, relayOwnMessages: false });
  storageMap.set(`${destinationIdentity(goodConfig)}:conv:sess:c@wa`, { conversationId: 55, contactId: 9, sourceId: 'src', handoverState: 'human' });
  const calls: string[] = [];
  ctx.net.fetch = rebuildingChatwoot(calls);
  const handovers: unknown[] = [];
  ctx.handover.set = (async (key: unknown, state: unknown) => void handovers.push([key, state])) as typeof ctx.handover.set;
  // The host row already points at the replacement, so the store has no reason to re-check the
  // destination before the reset; the session's config moves to another inbox while the link is written.
  let linked = false;
  ctx.mappings.get = (async () =>
    linked ? { providerConversationId: `${destinationIdentity(goodConfig)}:200`, handoverState: 'human' } : null) as typeof ctx.mappings.get;
  ctx.mappings.upsert = (async (_key: unknown, providerConversationId: string) => {
    if (!providerConversationId.endsWith(':200')) return;
    linked = true;
    (ctx as { config: unknown }).config = { ...goodConfig, inboxId: 8, relayOwnMessages: false };
    await cbs['message:sent']({ ...inboundHook, data: { ...inboundHook.data, id: 'own1', fromMe: true } });
  }) as typeof ctx.mappings.upsert;

  const adapter = new ChatwootAdapter();
  await adapter.onEnable(ctx);
  await cbs['message:received'](inboundHook);
  await settle(() => [...storageMap.keys()].some(k => k.startsWith('retry:')));

  assert.ok(linked, 'the rebuild reached the link');
  assert.deepEqual(handovers, []);
  await adapter.onDisable();
});

test('an idle plugin still drops a message queued for more than 7 days, on its first sweep', async (t) => {
  const { ctx, storageMap } = fakeCtx(goodConfig);
  storageMap.set('retry:sess:m1', {
    destination: destinationIdentity(goodConfig),
    sessionId: 'sess',
    chatId: 'c@wa',
    msg: { id: 'm1', from: 'x', to: 'y', chatId: 'c@wa', body: 'hi', type: 'chat', timestamp: 0, fromMe: false, isGroup: false },
    attempts: 0,
    enqueuedAt: Date.now() - RETRY_MAX_AGE_MS - 60_000,
  });
  t.mock.timers.enable({ apis: ['setInterval'] });
  const adapter = new ChatwootAdapter();
  await adapter.onEnable(ctx);
  // No session has dispatched since enable, so the drain skips this tick; the sweep must not.
  t.mock.timers.tick(RETRY_INTERVAL_MS);
  for (let i = 0; i < 10; i++) await new Promise(res => setImmediate(res));
  assert.equal(storageMap.has('retry:sess:m1'), false);
  assert.match((await adapter.healthCheck()).message ?? '', /1 dead-lettered/);
  await adapter.onDisable();
});

test('onEnable allows an empty/default-only base config for per-session multi-tenant installs', async () => {
  const { ctx, hooks, routes } = fakeCtx({ relayGroups: true, relayMedia: true, relayOwnMessages: true });
  const adapter = new ChatwootAdapter();
  await adapter.onEnable(ctx);
  assert.deepEqual(hooks, ['message:received', 'message:sent', 'session:ready']);
  assert.deepEqual(routes, ['chatwoot']);
  await adapter.onDisable();
});

test('retry drain evicts a cached session config on host allowlist or session-activation refusal', async (t) => {
  const { ctx, storageMap, cbs } = fakeCtx({ ...goodConfig, relayOwnMessages: false });
  storageMap.set('retry:sess:m1', {
    destination: destinationIdentity(goodConfig),
    sessionId: 'sess',
    chatId: 'c@wa',
    msg: { id: 'm1', from: 'x', to: 'y', chatId: 'c@wa', body: 'hi', type: 'chat', timestamp: 0, fromMe: false, isGroup: false },
    attempts: 0,
    enqueuedAt: T0 + 1,
  });
  let calls = 0;
  ctx.net.fetch = (async () => {
    calls++;
    throw new Error('Plugin chatwoot-adapter may not fetch https://chat.acme.com/api/v1/accounts/3/contacts/search');
  }) as typeof ctx.net.fetch;

  t.mock.timers.enable({ apis: ['setInterval'] });
  const adapter = new ChatwootAdapter();
  await adapter.onEnable(ctx);
  await cbs['message:sent']({
    source: 'Engine', sessionId: 'sess', timestamp: new Date(),
    data: { id: 'seen', from: 'me', to: 'x', chatId: 'other@wa', body: 'x', type: 'chat', timestamp: 0, fromMe: true, isGroup: false },
  });
  t.mock.timers.tick(RETRY_INTERVAL_MS);
  for (let i = 0; i < 10; i++) await new Promise(res => setImmediate(res));
  assert.equal(calls, 1);

  // Next ticks leave the message alone until a fresh dispatch repopulates the session config.
  t.mock.timers.tick(RETRY_INTERVAL_MS);
  for (let i = 0; i < 10; i++) await new Promise(res => setImmediate(res));
  assert.equal(calls, 1);
  assert.equal((storageMap.get('retry:sess:m1') as { attempts: number })?.attempts, 0);
  await adapter.onDisable();
});

test('outbound Chatwoot fetches are capped at 8 concurrent in-flight requests across chats', async () => {
  const { ctx, cbs } = fakeCtx(goodConfig);
  let active = 0;
  let peak = 0;
  const releases: Array<() => void> = [];
  ctx.net.fetch = (async (url: string) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise<void>(resolve => releases.push(resolve));
    active--;
    if (url.includes('/contacts/search')) {
      return { ok: true, status: 200, headers: {}, body: JSON.stringify({ payload: [{ id: 1, identifier: 'x', contact_inboxes: [{ inbox: { id: 7 }, source_id: 's' }] }] }) };
    }
    return { ok: true, status: 200, headers: {}, body: JSON.stringify({ id: 1, payload: [] }) };
  }) as typeof ctx.net.fetch;

  const adapter = new ChatwootAdapter();
  await adapter.onEnable(ctx);
  for (let i = 0; i < 12; i++) {
    await cbs['message:received']({
      sessionId: 'sess',
      source: 'Engine',
      data: { id: `m${i}`, from: `c${i}@c.us`, to: 'me', chatId: `c${i}@c.us`, body: 'hi', type: 'chat', timestamp: 0, fromMe: false, isGroup: false },
    });
  }
  for (let i = 0; i < 10; i++) await new Promise(res => setImmediate(res));
  assert.equal(peak, 8);
  while (releases.length) {
    const fn = releases.shift()!;
    fn();
    await new Promise(res => setImmediate(res));
  }
  await adapter.onDisable();
});

for (const scope of ['sess', undefined]) {
  test(`a reply that takes longer than the host waits for its delivery is sent once and not mirrored back (${scope ? 'an instance for one session' : 'an instance for all sessions'})`, async () => {
    const { ctx, cbs } = fakeCtx({});
    // The host answers every call made inside a delivery with an error once the delivery's time is up, while the call
    // goes on, and shows the settings of the instance only inside a dispatch.
    const dispatch = new AsyncLocalStorage<{ deadline: Promise<never> }>();
    const never = { deadline: new Promise<never>(() => {}) };
    const cut = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => (...args: A): Promise<R> =>
      Promise.race([call(...args), (dispatch.getStore() ?? never).deadline]);
    Object.defineProperty(ctx, 'config', { get: () => (dispatch.getStore() ? goodConfig : {}) });
    const { get, set } = ctx.storage;
    Object.assign(ctx.storage, { get: cut(get), set: cut(set) });
    let typed!: () => void;
    const typing = new Promise<void>(resolve => (typed = resolve));
    let sends = 0;
    ctx.conversations = {
      send: cut(async () => {
        await typing;
        return { messageId: `WA${++sends}` };
      }),
    };
    const posted: string[] = [];
    ctx.net = {
      fetch: async (url: string, init?: { method?: string }) => {
        if (init?.method === 'POST') posted.push(url);
        return { ok: true, status: 200, headers: {}, body: '{"id":1}' };
      },
    } as unknown as PluginContext['net'];
    let deliver!: WebhookHandler;
    ctx.registerWebhook = (_route, handler) => void (deliver = handler);
    const adapter = new ChatwootAdapter();
    await adapter.onEnable(ctx);
    await new MappingStore(ctx.storage, ctx.mappings).forDestination(goodConfig)
      .link('sess', '62811@c.us', 'sess', { conversationId: 55, contactId: 1, sourceId: 's', name: 'Rina' });

    const rawBody = JSON.stringify({
      event: 'message_created', message_type: 'outgoing', private: false, id: 5, content: 'A long answer.', inbox: { id: 7 }, conversation: { id: 55 },
    });
    const request = {
      instanceId: 'i', ...(scope ? { sessionId: scope } : {}), method: 'POST', headers: {}, query: {}, body: rawBody, rawBody, verified: true, deliveryId: 'd',
    };
    let expire!: (err: Error) => void;
    const deadline = new Promise<never>((_resolve, reject) => (expire = reject));
    deadline.catch(() => undefined);
    const settle = async () => { for (let i = 0; i < 40; i++) await new Promise(resolve => setImmediate(resolve)); };
    void dispatch.run({ deadline }, () => Promise.resolve(deliver(request)).catch(() => undefined));
    await settle();
    expire(new Error('webhook dispatch timed out after 5000ms'));
    await settle();
    typed();
    await settle();
    await dispatch.run(never, () => cbs['message:sent']({
      sessionId: 'sess', source: 'Engine', data: { id: 'WA1', fromMe: true, chatId: '62811@c.us', body: 'A long answer.', type: 'text', isGroup: false },
    }));
    await settle();
    assert.equal(sends, 1);
    assert.deepEqual(posted, [], 'the reply stands in Chatwoot already');
    assert.deepEqual(await dispatch.run(never, () => deliver(request)), { status: 200 });
    assert.equal(sends, 1, 'the repeated delivery sent the reply again');
    await adapter.onDisable();
  });
}

test('healthCheck names agent replies that did not reach WhatsApp until they do', async () => {
  const { ctx } = fakeCtx(goodConfig);
  let error: Error | null = new Error('WhatsApp reports recipient 6281234567890@c.us is not registered');
  ctx.conversations = { send: async () => { if (error) throw error; return { messageId: 'WA1' }; } };
  let deliver!: WebhookHandler;
  ctx.registerWebhook = (_route, handler) => void (deliver = handler);
  const adapter = new ChatwootAdapter();
  await adapter.onEnable(ctx);
  await new MappingStore(ctx.storage, ctx.mappings).forDestination(goodConfig)
    .link('sess', '6281234567890@c.us', 'sess', { conversationId: 55, contactId: 1, sourceId: 's' });
  const rawBody = JSON.stringify({ event: 'message_created', message_type: 'outgoing', private: false, id: 5, content: 'hi', inbox: { id: 7 }, conversation: { id: 55 } });
  const request = { instanceId: 'i', sessionId: 'sess', method: 'POST', headers: {}, query: {}, body: rawBody, rawBody, verified: true, deliveryId: 'd' };
  await assert.rejects(async () => deliver(request));
  await assert.rejects(async () => deliver(request));
  assert.deepEqual(await adapter.healthCheck(), {
    healthy: false,
    message: '1 agent reply(s) not delivered to WhatsApp; last error: WhatsApp reports recipient ***7890@c.us is not registered',
  });
  error = null;
  await deliver(request);
  assert.deepEqual(await adapter.healthCheck(), { healthy: true, message: undefined });
  await adapter.onDisable();
});

test('healthCheck names a session whose settings nothing can be relayed with, until they are right', async () => {
  const { ctx, cbs } = fakeCtx(goodConfig);
  let deliver!: WebhookHandler;
  ctx.registerWebhook = (_route, handler) => void (deliver = handler);
  const adapter = new ChatwootAdapter();
  await adapter.onEnable(ctx);
  const event = (sessionId: string) => ({
    sessionId, source: 'Engine', data: { id: `m-${sessionId}`, fromMe: false, chatId: '62811@c.us', body: 'hi', type: 'text', isGroup: false },
  });
  // What the gateway makes of an override that names another Chatwoot and no token for it.
  Object.assign(ctx, { config: { ...goodConfig, baseUrl: 'https://other.acme.com', apiToken: undefined } });
  await cbs['message:received'](event('s2'));
  const broken = await adapter.healthCheck();
  assert.equal(broken.healthy, false);
  assert.match(broken.message ?? '', /s2.*missing\/invalid config: apiToken/);
  const request = { instanceId: 'i', sessionId: 's4', method: 'POST', headers: {}, query: {}, body: '{}', rawBody: '{}', verified: true, deliveryId: 'd' };
  await assert.rejects(async () => deliver(request), /missing\/invalid config: apiToken/);
  assert.match((await adapter.healthCheck()).message ?? '', /s2.*s4/);

  Object.assign(ctx, { config: goodConfig });
  await deliver(request);
  await cbs['session:ready']({ sessionId: 's2', source: 'Engine', data: {} });
  // A session nobody gave a Chatwoot is not meant to relay.
  Object.assign(ctx, { config: { relayGroups: true } });
  await cbs['message:received'](event('s3'));
  assert.deepEqual(await adapter.healthCheck(), { healthy: true, message: undefined });
  await adapter.onDisable();
});

for (const [field, value] of [['accountId', null], ['inboxId', ''], ['inboxId', 0]] as const) {
  test(`an ${field} of ${JSON.stringify(value)} is a missing one for a session, and stops no session that has its own`, async () => {
    const { ctx, cbs } = fakeCtx({ ...goodConfig, [field]: value });
    let deliver!: WebhookHandler;
    ctx.registerWebhook = (_route, handler) => void (deliver = handler);
    const requests: string[] = [];
    Object.assign(ctx.net, { fetch: async (url: string) => (requests.push(url), { ok: false, status: 404, headers: {}, body: '' }) });
    const adapter = new ChatwootAdapter();
    await adapter.onEnable(ctx);
    await cbs['message:received']({
      sessionId: 's1', source: 'Engine', data: { id: 'm1', fromMe: false, chatId: '62811@c.us', body: 'hi', type: 'text', isGroup: false },
    });
    await new Promise(r => setTimeout(r, 10));
    const health = await adapter.healthCheck();
    assert.equal(health.healthy, false);
    assert.match(health.message ?? '', new RegExp(`nothing is relayed for session s1: .*missing/invalid config: ${field}`));
    assert.deepEqual(requests, []);
    const reply = { event: 'message_created', id: 5, message_type: 'outgoing', private: false, content: 'hello', inbox: { id: 7 }, conversation: { id: 9 } };
    const rawBody = JSON.stringify(reply);
    const request = { instanceId: 'i', sessionId: 's1', method: 'POST', headers: {}, query: {}, body: rawBody, rawBody, verified: true, deliveryId: 'd' };
    await assert.rejects(async () => deliver(request), new RegExp(`missing/invalid config: ${field}`));

    Object.assign(ctx, { config: goodConfig });
    await cbs['session:ready']({ sessionId: 's1', source: 'Engine', data: {} });
    assert.deepEqual(await adapter.healthCheck(), { healthy: true, message: undefined });
    await adapter.onDisable();
  });
}

test('no log line, health text or failed delivery carries the WhatsApp id in an error of the host', async () => {
  const { ctx, cbs } = fakeCtx(goodConfig);
  const told: string[] = [];
  const phone = '6281234567890';
  const failing = (text: string) => async () => { throw new Error(text); };
  const { set } = ctx.storage;
  let full = false;
  Object.assign(ctx.storage, { set: (k: string, v: unknown) => (full ? failing(`the entry of ${phone}@c.us could not be written`)() : set(k, v)) });
  const answer = (method: string, url: string) => {
    if (method === 'GET') return { payload: [] };
    return url.endsWith('/contacts') ? { payload: { contact: { id: 1, contact_inboxes: [{ inbox: { id: 7 }, source_id: 's' }] } } } : { id: 9 };
  };
  Object.assign(ctx, {
    net: { fetch: async (url: string, init?: { method?: string }) => ({ ok: true, status: 200, headers: {}, body: JSON.stringify(answer(init?.method ?? 'GET', url)) }) },
    logger: {
      log: () => {}, debug: () => {}, warn: (m: string) => void told.push(m),
      error: (m: string, e?: unknown) => void told.push(`${m} | ${e instanceof Error ? e.message : String(e)}`),
    },
    handover: { set: failing(`no conversation mapping for session sess / chat ${phone}@c.us`) },
    conversations: { send: failing(`Message false_${phone}@c.us_3EB0AAAA not found`) },
  });
  let deliver!: WebhookHandler;
  ctx.registerWebhook = (_route, handler) => void (deliver = handler);
  const adapter = new ChatwootAdapter();
  await adapter.onEnable(ctx);
  await new MappingStore(ctx.storage, ctx.mappings).forDestination(goodConfig)
    .link('sess', `${phone}@c.us`, 'sess', { conversationId: 55, contactId: 1, sourceId: 's' });
  const send = async (event: Record<string, unknown>) => {
    const rawBody = JSON.stringify({ inbox: { id: 7 }, ...event });
    try {
      await deliver({ instanceId: 'i', sessionId: 'sess', method: 'POST', headers: {}, query: {}, body: rawBody, rawBody, verified: true, deliveryId: 'd' });
    } catch (err) {
      told.push(`the host stores: ${(err as Error).message}`);
    }
  };
  await send({
    event: 'message_created', message_type: 'outgoing', private: false, id: 5, content: 'hi', conversation: { id: 55 },
    content_attributes: { in_reply_to_external_id: `false_${phone}@c.us_3EB0AAAA` },
  });
  await send({ event: 'conversation_updated', id: 55, changed_attributes: [{ assignee_id: { previous_value: null, current_value: 4 } }] });
  full = true;
  await cbs['message:received']({ sessionId: 'sess', source: 'Engine', data: { id: 'm1', fromMe: false, chatId: '62811@c.us', body: 'hi', type: 'text', isGroup: false } });
  for (let i = 0; i < 40; i++) await new Promise(resolve => setImmediate(resolve));
  told.push((await adapter.healthCheck()).message ?? '');
  for (const about of [/quote target/, /outbound failed/, /the host stores: Message/, /the host stores: no conversation mapping/, /LOST: /, /last error/]) {
    assert.ok(told.some(line => about.test(line)), `nothing told about ${about}:\n${told.join('\n')}`);
  }
  assert.deepEqual(told.filter(line => line.includes(phone)), []);
  await adapter.onDisable();
});

for (const [name, setting, chatId] of [
  ['relayOwnMessages is off', { relayOwnMessages: false }, '62811@c.us'],
  ['the chat is a group and relayGroups is off', { relayGroups: false }, '12036@g.us'],
] as const) {
  test(`a reply that went out although its send ended with a timeout is not sent again when ${name}`, async () => {
    const { ctx, cbs } = fakeCtx({ ...goodConfig, ...setting });
    let sends = 0;
    ctx.conversations = {
      send: async () => {
        if (++sends > 1) return { messageId: 'WA2' };
        throw new Error("capability 'conversation.send' timed out after 120000ms");
      },
    };
    const posted: string[] = [];
    ctx.net = {
      fetch: async (url: string, init?: { method?: string }) => {
        if (init?.method === 'POST') posted.push(url);
        return { ok: true, status: 200, headers: {}, body: '{"id":1}' };
      },
    } as unknown as PluginContext['net'];
    let deliver!: WebhookHandler;
    ctx.registerWebhook = (_route, handler) => void (deliver = handler);
    const adapter = new ChatwootAdapter();
    await adapter.onEnable(ctx);
    await new MappingStore(ctx.storage, ctx.mappings).forDestination(goodConfig)
      .link('sess', chatId, 'sess', { conversationId: 55, contactId: 1, sourceId: 's' });
    const rawBody = JSON.stringify({ event: 'message_created', message_type: 'outgoing', private: false, id: 5, content: 'hi', inbox: { id: 7 }, conversation: { id: 55 } });
    const request = { instanceId: 'i', sessionId: 'sess', method: 'POST', headers: {}, query: {}, body: rawBody, rawBody, verified: true, deliveryId: 'd' };
    await assert.rejects(async () => deliver(request), /timed out/);
    await cbs['message:sent']({
      sessionId: 'sess', source: 'Engine', data: { id: 'WA1', fromMe: true, chatId, body: 'hi', type: 'text', isGroup: chatId.endsWith('@g.us') },
    });
    for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(await deliver(request), { status: 200 });
    assert.equal(sends, 1);
    assert.deepEqual(posted, [], 'the mirror into Chatwoot stays off');
    await adapter.onDisable();
  });
}

test('a backlog of many chats at once stays within the 32 calls the host takes from a plugin, and all of it arrives', async () => {
  const { ctx, cbs } = fakeCtx({ ...goodConfig, backfillLimit: 5 });
  let open = 0;
  let most = 0;
  const counted = <T extends object>(capability: T): T =>
    Object.fromEntries(
      Object.entries(capability as Record<string, (...args: unknown[]) => Promise<unknown>>).map(([name, call]) => [
        name,
        async (...args: unknown[]) => {
          most = Math.max(most, ++open);
          try {
            await new Promise(resolve => setImmediate(resolve));
            return await call(...args);
          } finally {
            open--;
          }
        },
      ]),
    ) as T;
  let ids = 100;
  const posted: string[] = [];
  const engine = { ...ctx.engine, getChatHistory: async () => [], getContactById: async () => null };
  const fetch = async (url: string, init?: { method?: string; body?: string }) => {
    let body: unknown = { payload: [] };
    if (url.endsWith('/messages')) posted.push(JSON.parse(init!.body!).content);
    if (url.endsWith('/contacts')) body = { payload: { contact: { id: ++ids, contact_inboxes: [{ inbox: { id: 7 }, source_id: 's' }] } } };
    else if (init?.method === 'POST') body = { id: ++ids };
    return { ok: true, status: 200, headers: {}, body: JSON.stringify(body) };
  };
  Object.assign(ctx, {
    storage: counted(ctx.storage), mappings: counted(ctx.mappings), handover: counted(ctx.handover), engine: counted(engine), net: counted({ fetch }),
  });
  const adapter = new ChatwootAdapter();
  await adapter.onEnable(ctx);
  await Promise.all(Array.from({ length: 60 }, (_, i) => cbs['message:received']({
    sessionId: 'sess', source: 'Engine',
    data: { id: `b${i}`, chatId: `62811${i}@c.us`, body: `message ${i}`, type: 'chat', fromMe: false, isGroup: false },
  })));
  for (let i = 0; i < 5000 && posted.length < 60; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(posted.length, 60);
  assert.ok(most <= 32, `${most} calls were open at once`);
  await adapter.onDisable();
});
