import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage, PluginContext, WebhookRequest, ConversationSendEnvelope } from '../types/openwa';
import { Bridge, MAX_ATTEMPTS, MAX_CHATS, MAX_DEAD, DEAD_RETENTION_MS, expireStates, queueStatus } from './bridge.ts';
import { readConfig, stateKey } from './config.ts';
import { Outbox } from './outbox.ts';

const config = readConfig({ baseUrl: 'https://rocket.example', sessionId: 'session-a' });
const message = (id = 'wa-1'): IncomingMessage => ({
  id,
  chatId: '15550001111@c.us',
  from: '15550001111@c.us',
  to: 'me',
  body: 'hello',
  type: 'text',
  fromMe: false,
  isGroup: false,
  timestamp: 1,
});

function harness() {
  const rows = new Map<string, unknown>();
  const delivered = new Map<string, { _id: string; rid: string; msg: string }>();
  const posts: unknown[] = [];
  const sends: ConversationSendEnvelope[] = [];
  const requests: string[] = [];
  let time = 1;
  let offline = false;
  let ambiguous = false;
  let failCompletion = false;
  let refused = false;
  const ctx = {
    logger: { warn: () => {}, log: () => {} },
    storage: {
      list: async () => [...rows.keys()],
      get: async (key: string) => structuredClone(rows.get(key) ?? null),
      set: async (key: string, value: unknown) => {
        const state = value as { inboundSeen: string[] };
        if (failCompletion && state.inboundSeen.length) {
          failCompletion = false;
          throw new Error('storage full');
        }
        rows.set(key, structuredClone(value));
      },
    },
    conversations: {
      send: async (env: ConversationSendEnvelope) => {
        sends.push(env);
        return { messageId: 'sent' };
      },
    },
    net: {
      fetch: async (url: string, init?: { body?: string }) => {
        requests.push(url);
        if (offline) throw new Error('provider offline');
        if (refused) {
          const body = '{"success":false,"error":"error-invalid-department"}';
          return { ok: false, status: 400, statusText: 'Bad Request', headers: {}, body };
        }
        const path = new URL(url).pathname;
        const data = init?.body ? JSON.parse(init.body) : undefined;
        let result: unknown = { success: true };
        if (path.endsWith('/room')) result = { success: true, room: { _id: 'room-1' } };
        if (path.includes('/messages.history/')) result = { success: true, messages: [...delivered.values()] };
        if (path.endsWith('/message')) {
          posts.push(data);
          delivered.set(data._id, data);
          if (ambiguous) {
            ambiguous = false;
            throw new Error('response timed out after delivery');
          }
        }
        return { ok: true, status: 200, statusText: 'OK', headers: {}, body: JSON.stringify(result) };
      },
    },
  } as unknown as PluginContext;
  const outbox = new Outbox(ctx, () => time);
  const drains: Array<Promise<boolean>> = [];
  const make = (cfg = config, guard = () => {}) =>
    new Bridge(ctx, cfg, guard, () => time, undefined, undefined, (chatIds) => {
      for (const chatId of chatIds) drains.push(outbox.drain(stateKey(cfg), chatId));
    });
  /** Hands an agent reply over and waits until it is sent. */
  const answer = async (bridge: Bridge, reply: WebhookRequest) => {
    await bridge.webhook(reply);
    await Promise.all(drains);
  };
  const state = () =>
    structuredClone(rows.get(stateKey(config))) as {
      links: Array<{ chatId: string; token: string; roomId?: string }>;
      pending: unknown[];
      dead: unknown[];
      inboundSeen: string[];
    };
  const req = (over: Partial<WebhookRequest> = {}): WebhookRequest => ({
    verified: true,
    sessionId: config.sessionId,
    instanceId: 'main',
    method: 'POST',
    headers: {},
    query: {},
    body: JSON.stringify({
      type: 'Message',
      _id: 'room-1',
      visitor: { token: state().links[0].token },
      messages: [{ _id: 'reply-1', msg: 'agent answer', agentId: 'agent-1' }],
    }),
    rawBody: '',
    deliveryId: 'delivery-1',
    ...over,
  });
  return {
    ctx,
    make,
    answer,
    state,
    req,
    rows,
    posts,
    sends,
    requests,
    tick: () => {
      time += 100_000;
    },
    offline: (value: boolean) => {
      offline = value;
    },
    refused: (value: boolean) => {
      refused = value;
    },
    ambiguous: () => {
      ambiguous = true;
    },
    failCompletion: () => {
      failCompletion = true;
    },
  };
}

async function seeded() {
  const h = harness();
  const bridge = h.make();
  await bridge.enqueue(message());
  await bridge.pump();
  return { ...h, bridge };
}

test('persists work and visitor credentials before networking; dedups repeated hooks', async () => {
  const h = harness();
  const bridge = h.make();
  await Promise.all([bridge.enqueue(message()), bridge.enqueue(message())]);
  assert.equal(h.requests.length, 0);
  assert.equal(h.state().pending.length, 1);
  assert.match(h.state().links[0].token, /^[0-9a-f]{64}$/);
  await bridge.pump();
  assert.equal(h.posts.length, 1);
  assert.equal(h.state().pending.length, 0);
  await bridge.enqueue(message());
  await bridge.pump();
  assert.equal(h.posts.length, 1);
});

test('recovers pending work and visitor mapping in a new bridge after restart', async () => {
  const h = harness();
  await h.make().enqueue(message());
  const token = h.state().links[0].token;
  await h.make().pump();
  assert.equal(h.posts.length, 1);
  assert.equal(h.state().links[0].token, token);
});

test('reconciles an ambiguous successful HTTP send before reposting', async () => {
  const h = harness();
  const bridge = h.make();
  h.ambiguous();
  await bridge.enqueue(message());
  await bridge.pump();
  assert.equal(h.state().pending.length, 1);
  h.tick();
  await h.make().pump();
  assert.equal(h.posts.length, 1);
  assert.equal(h.state().pending.length, 0);
});

test('a failed completion write cannot erase the durable pending message', async () => {
  const h = harness();
  const bridge = h.make();
  h.failCompletion();
  await bridge.enqueue(message());
  await assert.rejects(bridge.pump(), /retained/);
  assert.equal(h.state().pending.length, 1);
  h.tick();
  await h.make().pump();
  assert.equal(h.posts.length, 1);
  assert.equal(h.state().pending.length, 0);
});

test('retains exhausted retries as dead letters and reports them', async () => {
  const h = harness();
  const bridge = h.make();
  h.refused(true);
  await bridge.enqueue(message());
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    await assert.rejects(bridge.pump());
    h.tick();
  }
  assert.deepEqual(await queueStatus(h.ctx.storage, stateKey(config), 1), { pending: 0, dead: 1 });
  await bridge.enqueue(message());
  assert.equal(h.state().pending.length, 0, 'duplicate hook must not rearm an exhausted message');
});

test('FIFO queue does not deliver a later message ahead of a failed one', async () => {
  const h = harness();
  const bridge = h.make();
  await bridge.enqueue(message('first'));
  await bridge.enqueue(message('second'));
  h.offline(true);
  await bridge.pump();
  h.offline(false);
  await bridge.pump();
  assert.equal(h.posts.length, 0);
  h.tick();
  await bridge.pump();
  await bridge.pump();
  assert.equal(h.posts.length, 2);
});

test('agent reply resolves the recipient from persisted mapping; concurrent retries send once', async () => {
  const h = await seeded();
  await Promise.all([h.answer(h.bridge, h.req()), h.answer(h.bridge, h.req())]);
  assert.equal(h.sends.length, 1);
  assert.equal(h.sends[0].chatId, message().chatId);
  assert.equal(h.sends[0].sessionId, config.sessionId);
  await h.answer(h.make(), h.req());
  assert.equal(h.sends.length, 1);
});

test('unverified, unscoped, foreign-session and wrong-visitor deliveries cannot send', async () => {
  const h = await seeded();
  for (const over of [{ verified: false }, { sessionId: undefined }, { sessionId: 'other' }]) {
    await assert.rejects(h.bridge.webhook(h.req(over)));
  }
  const body = JSON.parse(h.req().body);
  body.visitor.token = 'wrong';
  await assert.doesNotReject(h.answer(h.bridge, h.req({ body: JSON.stringify(body) })));
  assert.equal(h.sends.length, 0);
});

test('same provider room id cannot leak across destinations or sessions', async () => {
  const h = await seeded();
  for (const cfg of [
    { ...config, baseUrl: 'https://other.example' },
    { ...config, sessionId: 'other' },
    { ...config, department: 'other' },
  ]) {
    await assert.doesNotReject(h.answer(h.make(cfg), h.req({ sessionId: cfg.sessionId })));
  }
  assert.equal(h.sends.length, 0);
});

test('a config-generation fence prevents queued work from using a retired destination', async () => {
  const h = harness();
  let active = true;
  const bridge = h.make(config, () => {
    if (!active) throw new Error('configuration changed');
  });
  await bridge.enqueue(message());
  active = false;
  await assert.rejects(bridge.pump());
  assert.equal(h.requests.length, 0);
  assert.equal(h.state().pending.length, 1);
});

test('transcript and visitor webhook echoes never create WhatsApp replies', async () => {
  const h = await seeded();
  const body = JSON.parse(h.req().body);
  body.type = 'LivechatSession';
  await h.answer(h.bridge, h.req({ body: JSON.stringify(body) }));
  body.type = 'Message';
  delete body.messages[0].agentId;
  await h.answer(h.bridge, h.req({ body: JSON.stringify(body) }));
  assert.equal(h.sends.length, 0);
});

test('identical WhatsApp IDs in different chats do not suppress one another', async () => {
  const h = harness();
  const bridge = h.make();
  await bridge.enqueue(message());
  await bridge.enqueue({ ...message(), chatId: '15550002222@c.us' });
  assert.equal(h.state().pending.length, 2);
  await bridge.pump();
  await bridge.pump();
  assert.equal(h.posts.length, 2);
  assert.equal(h.state().inboundSeen.length, 2);
});

test('dead letters do not consume live capacity and can be cleared idempotently', async () => {
  const h = await seeded();
  const state = h.state();
  state.dead = Array.from({ length: MAX_DEAD }, (_, i) => ({
    id: `dead-${i}`,
    chatId: message().chatId,
    text: 'old',
    name: 'test',
    attempts: 5,
    nextAt: 0,
    failedAt: 1,
  }));
  h.rows.set(stateKey(config), state);
  await h.bridge.enqueue(message('new'));
  assert.equal(h.state().pending.length, 1);
  assert.equal((await h.bridge.maintenance('clear', 'clear-1')).cleared, MAX_DEAD);
  assert.equal((await h.bridge.maintenance('clear', 'clear-1')).cleared, 0);
  assert.equal(h.state().links.length, 1);
});

test('dead letters can be replayed after restart without resetting on repeated saves', async () => {
  const h = harness();
  const bridge = h.make();
  h.refused(true);
  await bridge.enqueue(message());
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    await assert.rejects(bridge.pump());
    h.tick();
  }
  const restored = h.make();
  assert.equal((await restored.maintenance('replay', 'retry-1')).replayed, 1);
  assert.equal((await restored.maintenance('replay', 'retry-1')).replayed, 0);
  h.refused(false);
  await restored.pump();
  assert.equal(h.posts.length, 1);
});

test('LRU eviction removes inactive mappings but protects pending contacts', async () => {
  const h = await seeded();
  const state = h.state();
  state.links = Array.from({ length: MAX_CHATS }, (_, i) => ({
    chatId: `${15550000000 + i}@c.us`,
    token: `token-${i}`,
    lastUsedAt: i,
  }));
  state.pending = [
    { id: 'protected', chatId: state.links[0].chatId, text: 'pending', name: 'test', attempts: 0, nextAt: 0 },
  ];
  h.rows.set(stateKey(config), state);
  await h.bridge.enqueue(message('new-contact'));
  assert.equal(h.state().links.length, MAX_CHATS);
  assert.ok(h.state().links.some((l) => l.chatId === state.links[0].chatId));
  assert.ok(!h.state().links.some((l) => l.chatId === state.links[1].chatId));
});

test('a burst is drained without a ten-second gap between lines', async () => {
  const h = harness();
  const bridge = h.make();
  for (let i = 0; i < 3; i++) await bridge.enqueue(message(`burst-${i}`));
  await bridge.pump();
  assert.equal(h.posts.length, 3);
});

test('old dead letters expire without discarding pending work', async () => {
  const h = await seeded();
  const state = h.state();
  state.dead = [
    {
      id: 'expired',
      chatId: message().chatId,
      text: 'old',
      name: 'test',
      attempts: 5,
      nextAt: 0,
      failedAt: -DEAD_RETENTION_MS,
    },
  ];
  h.rows.set(stateKey(config), state);
  await h.bridge.enqueue(message('new'));
  assert.equal(h.state().dead.length, 0);
  assert.equal(h.state().pending.length, 1);
});

test('slow Rocket.Chat I/O cannot block an agent reply or a storage enqueue', async () => {
  const h = await seeded();
  const original = h.ctx.net.fetch;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  h.ctx.net.fetch = async (url, init) => {
    await held;
    return original(url, init);
  };
  await h.bridge.enqueue(message('blocked'));
  const pumping = h.bridge.pump();
  await new Promise((resolve) => setImmediate(resolve));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all([h.answer(h.bridge, h.req()), h.bridge.enqueue(message('another'))]),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('global state lock held by network')), 500);
      }),
    ]);
    assert.equal(h.sends.length, 1);
  } finally {
    clearTimeout(timer);
    release();
    await pumping;
  }
});

test('one failing chat does not hold back another customer', async () => {
  const h = harness();
  const original = h.ctx.net.fetch;
  h.ctx.net.fetch = async (url, init) => {
    if (typeof init?.body === 'string' && JSON.parse(init.body).visitor?.name === 'blocked')
      throw new Error('no agent');
    return original(url, init);
  };
  const bridge = h.make();
  await bridge.enqueue({ ...message('bad'), contact: { pushName: 'blocked' } });
  await bridge.enqueue({ ...message('good'), chatId: '15550002222@c.us' });
  await bridge.pump();
  assert.equal(h.posts.length, 1);
  assert.equal(h.state().pending.length, 1);
});

test('phone extraction never turns a privacy id into a telephone number', async () => {
  const { phoneFromChat } = await import('./bridge.ts');
  assert.equal(phoneFromChat('15550001111:2@s.whatsapp.net'), '+15550001111');
  assert.equal(phoneFromChat('15550001111@c.us'), '+15550001111');
  assert.equal(phoneFromChat('15550001111@lid'), undefined);
  assert.equal(phoneFromChat('15550001111@g.us'), undefined);
});

test('dead-letter count retention is bounded independently of live slots', async () => {
  const h = await seeded();
  const state = h.state();
  state.dead = Array.from({ length: MAX_DEAD + 20 }, (_, i) => ({
    id: `old-${i}`,
    chatId: message().chatId,
    text: 'old',
    name: 'test',
    attempts: 5,
    nextAt: 0,
    failedAt: 1,
  }));
  h.rows.set(stateKey(config), state);
  await h.bridge.enqueue(message('fresh'));
  assert.equal(h.state().dead.length, MAX_DEAD);
  assert.equal(h.state().pending.length, 1);
});

test('LID visitors receive only a resolved phone JID, including on existing mappings', async () => {
  const h = harness();
  const visitors: Record<string, unknown>[] = [];
  const fetch = h.ctx.net.fetch;
  h.ctx.net.fetch = async (url, init) => {
    if (url.endsWith('/visitor')) visitors.push(JSON.parse(init!.body as string).visitor);
    return fetch(url, init);
  };
  let canonical = '991234567890@lid';
  let contact: unknown = { id: '15550001111@c.us', number: '991234567890' };
  h.ctx.engine = {
    canonicalChatId: async () => canonical,
    getContactById: async () => contact,
  } as unknown as PluginContext['engine'];
  const bridge = h.make();
  const msg = (id: string) => ({ ...message(id), chatId: '991234567890@lid', from: '991234567890@lid' });
  await bridge.enqueue(msg('first'));
  await bridge.pump();
  assert.equal(visitors[0].phone, '+15550001111');
  contact = { id: '991234567890@lid', number: '991234567890' };
  await bridge.enqueue(msg('unresolved'));
  await bridge.pump();
  assert.equal(visitors.length, 1, 'nothing new to tell');
  canonical = '15550002222@s.whatsapp.net';
  await bridge.enqueue(msg('cached'));
  await bridge.pump();
  assert.equal(visitors[1].phone, '+15550002222');
  h.ctx.engine.canonicalChatId = async () => { throw new Error('lookup unavailable'); };
  await bridge.enqueue(msg('lookup-failed'));
  await bridge.pump();
  assert.equal(visitors.length, 2);
  assert.equal(h.posts.length, 4);
});

test('a stalled LID lookup does not block delivery indefinitely', async () => {
  const h = harness();
  h.ctx.engine = {
    canonicalChatId: async () => new Promise<string>(() => {}),
  } as unknown as PluginContext['engine'];
  const bridge = h.make();
  await bridge.enqueue({ ...message(), chatId: '991234567890@lid' });
  await bridge.pump();
  assert.equal(h.posts.length, 1);
});

test('staggered live arrivals across chats do not block behind a slow chat', async () => {
  const h = harness();
  const original = h.ctx.net.fetch;
  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  h.ctx.net.fetch = async (url, init) => {
    if (typeof init?.body === 'string') {
      const parsed = JSON.parse(init.body) as { visitor?: { name?: string } };
      if (parsed.visitor?.name === 'slow-customer') await slowGate;
    }
    return original(url, init);
  };
  const bridge = h.make();
  await bridge.enqueue({ ...message('slow-1'), contact: { pushName: 'slow-customer' } });
  const firstPump = bridge.pump();
  await new Promise((resolve) => setImmediate(resolve));

  await bridge.enqueue({
    ...message('fast-1'),
    chatId: '15550002222@c.us',
    from: '15550002222@c.us',
    contact: { pushName: 'fast-customer' },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      bridge.pump(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('live arrival blocked behind slow chat')), 500);
      }),
    ]);
    assert.equal(h.posts.length, 1);
  } finally {
    clearTimeout(timer);
    releaseSlow();
    await firstPump;
  }
  assert.equal(h.posts.length, 2);
});

test('expireStates empties a namespace nothing wrote for 30 days but its chat mappings, drops dead letters past 7 days, and leaves what it cannot read', async () => {
  const day = 24 * 60 * 60 * 1000;
  const now = 100 * day;
  const base = { version: 1, links: [], pending: [], inboundSeen: [], outboundSeen: [], outbound: [], outboundDead: [] };
  const dead = (id: string, failedAt: number) => ({ id, chatId: 'c@c.us', text: 't', name: 'n', attempts: 5, nextAt: 0, failedAt });
  const links = [{ chatId: 'c@c.us', token: 'tok', roomId: 'room-1' }];
  const rows = new Map<string, unknown>([
    [
      'rocket-v1:old',
      { ...base, links, pending: [dead('p', 0)], dead: [], inboundSeen: ['i'], outboundSeen: ['o'], savedAt: now - 31 * day },
    ],
    ['rocket-v1:quiet', { ...base, links, dead: [], savedAt: now - 31 * day }],
    ['rocket-v1:live', { ...base, dead: [dead('a', now - 8 * day), dead('b', now - day)], savedAt: now - 3_600_000 }],
    ['rocket-v1:legacy', { ...base, dead: [] }],
    ['rocket-v1:future', { version: 2 }],
  ]);
  const writes: string[] = [];
  const storage = {
    get: async (k: string) => structuredClone(rows.get(k) ?? null),
    set: async (k: string, v: unknown) => void (writes.push(k), rows.set(k, structuredClone(v))),
    delete: async (k: string) => void rows.delete(k),
    list: async (prefix = '') => [...rows.keys()].filter((k) => k.startsWith(prefix)),
  } as unknown as PluginContext['storage'];
  assert.deepEqual(await expireStates(storage, now), { dead: 1, idle: 1 });
  assert.deepEqual(rows.get('rocket-v1:old'), {
    ...base,
    links,
    dead: [],
    savedAt: now - 31 * day,
  });
  assert.equal(writes.includes('rocket-v1:quiet'), false, 'a namespace with nothing left to clear is not rewritten');
  const live = rows.get('rocket-v1:live') as { dead: Array<{ id: string }>; savedAt: number };
  assert.deepEqual(live.dead.map((d) => d.id), ['b']);
  assert.equal(live.savedAt, now - 3_600_000, 'the sweep does not count as activity');
  assert.equal((rows.get('rocket-v1:legacy') as { savedAt: number }).savedAt, now);
  assert.deepEqual(rows.get('rocket-v1:future'), { version: 2 });
});

test('an agent reply to a room quiet for more than 30 days still reaches WhatsApp after the retention sweep', async () => {
  const h = await seeded();
  const reply = h.req();
  const storage = {
    ...h.ctx.storage,
    list: async (prefix = '') => [...h.rows.keys()].filter((k) => k.startsWith(prefix)),
  } as PluginContext['storage'];
  assert.deepEqual(await expireStates(storage, 31 * 24 * 60 * 60 * 1000 + 2), { dead: 0, idle: 1 });
  await h.answer(h.bridge, reply);
  assert.equal(h.sends.length, 1);
  assert.equal(h.sends[0].chatId, message().chatId);
});

test('every bridge write records when its namespace was last written', async () => {
  const h = harness();
  await h.make().enqueue(message());
  assert.equal((h.rows.get(stateKey(config)) as { savedAt: number }).savedAt, 1);
});

test('expireStates stamps failedAt on legacy dead letters so inactive namespaces expire them after 7 days', async () => {
  const day = 24 * 60 * 60 * 1000;
  const t0 = 1_700_000_000_000;
  const rows = new Map<string, unknown>([
    [
      'rocket-v1:inactive',
      {
        version: 1,
        links: [],
        pending: [],
        dead: [{ id: 'legacy-dead', chatId: '15550001111@c.us', text: 'hi', name: 'A', attempts: 5, nextAt: 0 }],
        inboundSeen: [],
        outboundSeen: [],
        savedAt: t0 - day,
      },
    ],
  ]);
  const storage = {
    get: async (k: string) => structuredClone(rows.get(k) ?? null),
    set: async (k: string, v: unknown) => void rows.set(k, structuredClone(v)),
    delete: async (k: string) => void rows.delete(k),
    list: async (prefix = '') => [...rows.keys()].filter((k) => k.startsWith(prefix)),
  } as unknown as PluginContext['storage'];

  assert.deepEqual(await expireStates(storage, t0), { dead: 0, idle: 0 });
  const stamped = rows.get('rocket-v1:inactive') as { dead: Array<{ failedAt?: number }> };
  assert.equal(stamped.dead[0].failedAt, t0);

  assert.deepEqual(await expireStates(storage, t0 + 8 * day), { dead: 1, idle: 0 });
  const pruned = rows.get('rocket-v1:inactive') as { dead: unknown[] };
  assert.deepEqual(pruned.dead, []);
});

