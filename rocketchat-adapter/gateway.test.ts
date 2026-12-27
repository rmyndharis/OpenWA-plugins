import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { ConversationSendEnvelope, HookHandler, IncomingMessage, PluginContext, WebhookHandler, WebhookRequest } from '../types/openwa';
import Plugin from './index.ts';
import { agentReply, BUDI, text, Workspace } from './fake-workspace.ts';

// The whole plugin between stand-ins for OpenWA and Rocket.Chat.

const QUIET = 'Sends are paused during quiet hours (22:00-7:00 Asia/Jakarta)';
const STOPPED = 'Session session-a has no active engine';
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const turn = () => new Promise((resolve) => setImmediate(resolve));

/** Of an error only the text reaches the plugin. A webhook that fails is dispatched again, five times a minute apart. */
async function gateway(workspace: Workspace, opts: { rows?: Map<string, any>; config?: object } = {}) {
  const rows = opts.rows ?? new Map<string, any>();
  const sent: Array<[chatId: string, text: string]> = [];
  const logs: string[] = [];
  /** What happens at a send or a write; it may throw. */
  const on: { send?: (envelope: ConversationSendEnvelope) => unknown; write?: () => unknown; unreadable?: boolean } = {};
  let calls = 0;
  let tries = 0;
  const hooks = new Map<string, HookHandler>();
  let route!: WebhookHandler;
  const call = async <T>(run: () => T | Promise<T>): Promise<T> => {
    calls++;
    await turn();
    return run();
  };
  const base = { baseUrl: 'https://rocket.example', sessionId: 'session-a', ...opts.config };
  const ctx = {
    config: base,
    logger: { log() {}, warn: (line: string) => logs.push(line), error: (line: string) => logs.push(line) },
    storage: {
      get: (key: string) => call(() => structuredClone((!on.unreadable && rows.get(key)) || null)),
      set: (key: string, value: unknown) =>
        call(async () => {
          await on.write?.();
          rows.set(key, JSON.parse(JSON.stringify(value)));
        }),
      list: (prefix = '') => call(() => [...rows.keys()].filter((key) => key.startsWith(prefix))),
    },
    engine: { canonicalChatId: async (_: string, id: string) => id, getContactById: async () => null },
    conversations: {
      send: (envelope: ConversationSendEnvelope) =>
        call(async () => {
          tries++;
          await on.send?.(envelope);
          sent.push([envelope.chatId!, envelope.text!]);
        }),
    },
    net: { fetch: (url: string, init?: { body?: unknown }) => call(() => workspace.fetch(url, init)) },
    registerHook: (event: string, handler: HookHandler) => void hooks.set(event, handler),
    registerWebhook: (_: string, handler: WebhookHandler) => void (route = handler),
  } as unknown as PluginContext & { config: Record<string, unknown> };
  const plugin = new Plugin();
  await plugin.onEnable(ctx);
  /** Waits until the plugin has made no call for ten turns of the event loop in a row, timers of 0 ms included. */
  const settle = async () => {
    for (let seen = -1, quiet = 0; quiet < 10; quiet = calls === seen ? quiet + 1 : 0) {
      seen = calls;
      await (quiet ? turn() : wait(2));
    }
  };
  /** `own` is a session with settings of its own, which hold for as long as its message is dispatched. */
  const dispatch = async (event: 'message:received' | 'session:ready', data: unknown, own?: { sessionId: string }) => {
    ctx.config = { ...base, ...own };
    const { sessionId } = own ?? base;
    const handled = hooks.get(event)!({ event, sessionId, source: 'Engine', timestamp: new Date(), data });
    ctx.config = base;
    await handled;
    await settle();
  };
  const receive = (message: IncomingMessage, own?: { sessionId: string }) => dispatch('message:received', message, own);
  const failed: Array<{ req: WebhookRequest; left: number }> = [];
  /** An agent answers in the newest room. Resolves once the plugin has taken the webhook. */
  const answer = async (id: string, msg: string, room = workspace.rooms.at(-1)!) => {
    const req = agentReply(room._id, (room.visitor as { token: string }).token, id, msg);
    await Promise.resolve(route(req)).catch(() => failed.push({ req, left: 5 }));
  };
  const minutes = async (count: number) => {
    for (let i = 0; i < count * 6; i++) {
      mock.timers.tick(10_000);
      await settle();
      if (i % 6) continue;
      for (const delivery of failed.splice(0)) {
        await Promise.resolve(route(delivery.req)).catch(() => delivery.left-- > 1 && failed.push(delivery));
      }
    }
  };
  const texts = () => sent.map(([, body]) => body);
  return { plugin, ctx, rows, sent, texts, logs, on, settle, dispatch, receive, answer, minutes, tries: () => tries };
}
type Gateway = Awaited<ReturnType<typeof gateway>>;

/** Runs `body` with the clock and the intervals of the plugin in hand, and one relayed text of Budi. */
const conversation = (name: string, body: (g: Gateway, workspace: Workspace) => Promise<void>) =>
  test(name, async () => {
    mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
    try {
      const workspace = new Workspace();
      const g = await gateway(workspace);
      await g.receive(text('m1', 'Where is my order?'));
      await body(g, workspace);
      await g.plugin.onDisable();
    } finally {
      mock.timers.reset();
    }
  });

const refusing = (reason: string) => () => {
  throw new Error(reason);
};

/** A send that stays open until `end` is called. */
const held = (g: Gateway) => {
  let end!: () => void;
  g.on.send = () => new Promise<void>((resolve) => { end = resolve; });
  return () => end();
};

conversation('a reply refused during quiet hours goes out when they end, and health names what it waits for', async (g) => {
  g.on.send = refusing(QUIET);
  await g.answer('r1', 'It arrives tomorrow.');
  await g.settle();
  await g.minutes(60);
  assert.deepEqual(g.texts(), []);
  assert.ok(g.tries() < 80, `${g.tries()} tries in an hour`);
  assert.deepEqual(g.logs, [`Rocket.Chat agent replies wait and are tried again for a day: ${QUIET}`]);
  assert.deepEqual(await g.plugin.healthCheck(), {
    healthy: true,
    message: 'Enabled; 1 pending (WhatsApp does not take a reply now), 0 dead letter(s); provider connectivity requires a live test',
  });
  g.on.send = undefined;
  await g.minutes(1);
  assert.deepEqual(g.sent, [[BUDI, 'It arrives tomorrow.']]);
  assert.match((await g.plugin.healthCheck()).message, /; 0 pending, 0 dead/);
});

conversation('the next reply brings the ones that wait before it along at once', async (g) => {
  g.on.send = refusing(QUIET);
  await g.answer('r1', 'one');
  await g.settle();
  g.on.send = undefined;
  await g.answer('r2', 'two');
  await g.settle();
  assert.deepEqual(g.texts(), ['one', 'two']);
});

conversation('lines of an agent arrive in the order they were written, and no webhook waits for its send', async (g) => {
  const lines = ['Good morning!', 'I have found your order.', 'It arrives tomorrow.'];
  const end = held(g);
  await Promise.all(lines.map((line, i) => g.answer(`r${i}`, line)));
  await g.settle();
  assert.deepEqual(g.texts(), [], 'the webhooks are answered before the first send is over');
  await g.answer('r4', 'Anything else?');
  for (let i = 0; i < 4; i++) {
    end();
    await g.settle();
  }
  assert.deepEqual(g.texts(), [...lines, 'Anything else?']);
  assert.equal(g.tries(), 4);
  assert.equal((await g.plugin.healthCheck()).healthy, true);
});

conversation('a reply that is being sent while the settings are saved goes out once', async (g) => {
  const end = held(g);
  const answered = g.answer('r1', 'Yes');
  await g.settle();
  await g.plugin.onConfigChange(g.ctx);
  end();
  await answered;
  g.on.send = undefined;
  await g.minutes(2);
  await g.answer('r1', 'Yes');
  await g.settle();
  assert.deepEqual(g.texts(), ['Yes']);
});

conversation('a reply written while the session is stopped goes out when it is back, also after a restart', async (g, workspace) => {
  g.on.send = refusing(STOPPED);
  await g.answer('r1', 'It arrives tomorrow.');
  await g.settle();
  await g.plugin.onDisable();
  // The settings of this session come along with its next message or webhook, and there is none.
  const again = await gateway(workspace, { rows: g.rows, config: { sessionId: 'session-b' } });
  again.on.send = refusing(STOPPED);
  await again.minutes(10);
  assert.match((await again.plugin.healthCheck()).message, /1 pending/);
  again.on.send = undefined;
  await again.minutes(1);
  assert.deepEqual(again.sent, [[BUDI, 'It arrives tomorrow.']]);
  await again.plugin.onDisable();
  const { ingress } = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'));
  assert.equal(ingress[0].response.preflight, undefined, 'OpenWA must not turn the webhook away while the session is stopped');
  assert.equal(ingress[0].response.ack.status, 200, 'Rocket.Chat takes only a 200 for a success');
});

conversation('a reply that may have gone out is not repeated and does not hold up the next one', async (g) => {
  g.on.send = refusing("capability 'conversation.send' timed out after 120000ms");
  await g.answer('r1', 'one');
  await g.settle();
  g.on.send = undefined;
  await g.answer('r2', 'two');
  await g.minutes(10);
  assert.deepEqual([g.tries(), g.texts()], [2, ['two']]);
  assert.match(g.logs[0], /room room-1 may not have reached WhatsApp and is not repeated: capability 'conversation\.send' timed out/);
});

conversation('a reply another plugin forbids becomes a dead letter, and the ones after it go out', async (g) => {
  const refusals = [
    'Message sending blocked by plugin',
    'A message:sending handler left the send without its text',
    'Outbound message blocked: plugin hook payload exceeds maximum nesting depth',
  ];
  g.on.send = ({ text }) => {
    if (refusals.includes(text!)) throw new Error(text);
  };
  for (const [i, line] of [...refusals, 'the last one'].entries()) await g.answer(`r${i}`, line);
  await g.settle();
  assert.deepEqual(g.texts(), ['the last one']);
  assert.deepEqual(g.logs, refusals.map((why) => `Rocket.Chat agent reply in room room-1 is now a dead letter: ${why}`));
  const health = await g.plugin.healthCheck();
  assert.equal(health.healthy, false);
  assert.match(health.message, /3 dead letter/);
});

conversation('a reply that this contact can never get becomes a dead letter, and the ones after it go out', async (g) => {
  const refusals = [
    'WhatsApp reports recipient 6281000000001@s.whatsapp.net is not registered',
    'Recipient 6281000000001:3@c.us is not a valid WhatsApp id',
    '6281000000001@c.us names no WhatsApp account: the number is not on WhatsApp',
    '6281000000001@c.us is not an id WhatsApp accepts',
  ];
  g.on.send = ({ text }) => {
    if (refusals.includes(text!)) throw new Error(text);
  };
  for (const [i, line] of [...refusals, 'the last one'].entries()) await g.answer(`r${i}`, line);
  await g.settle();
  assert.deepEqual(g.texts(), ['the last one']);
  assert.match((await g.plugin.healthCheck()).message, /; 0 pending, 4 dead letter/);
});

conversation('a reply that waited for a day becomes a dead letter, which can be replayed or cleared', async (g) => {
  g.on.send = refusing(STOPPED);
  await g.answer('r1', 'one');
  await g.settle();
  const [state] = g.rows.values();
  state.outbound[0].queuedAt -= 24 * 60 * 60 * 1000;
  await g.minutes(1);
  assert.match((await g.plugin.healthCheck()).message, /0 pending, 1 dead letter/);
  g.on.send = undefined;
  await g.minutes(5);
  await g.answer('r1', 'one'); // the operator dispatches the webhook again
  await g.settle();
  assert.deepEqual(g.texts(), []);
  Object.assign(g.ctx.config, { deadLetterAction: 'replay', deadLetterActionId: 'again' });
  await g.plugin.onConfigChange(g.ctx);
  await g.settle();
  assert.deepEqual(g.texts(), ['one']);
  assert.match((await g.plugin.healthCheck()).message, /0 pending, 0 dead letter/);
});

conversation('a reply is not sent again when the storage fails after the send', async (g) => {
  g.on.send = () => {
    g.on.write = refusing('Plugin rocketchat-adapter storage quota exceeded');
  };
  await g.answer('r1', 'one');
  await g.settle();
  await g.minutes(5);
  assert.deepEqual(g.texts(), ['one']);
  const [state] = g.rows.values();
  state.outbound[0].queuedAt -= 24 * 60 * 60 * 1000;
  g.on.write = undefined;
  await g.minutes(2);
  assert.deepEqual(g.texts(), ['one']);
  assert.match((await g.plugin.healthCheck()).message, /0 pending, 0 dead letter/);
});

conversation('a reply that cannot be stored is left to the next delivery of the webhook', async (g) => {
  g.on.write = refusing('ENOSPC: no space left on device');
  await g.answer('r1', 'one');
  g.on.write = undefined;
  await g.minutes(2);
  assert.deepEqual(g.texts(), ['one']);
});

conversation('a disable waits for the reply that is being sent, and the next enable does not repeat it', async (g, workspace) => {
  const end = held(g);
  void g.answer('r1', 'one');
  void g.answer('r2', 'two');
  await g.settle();
  let disabled = false;
  const over = g.plugin.onDisable().then(() => { disabled = true; });
  await g.settle();
  assert.equal(disabled, false);
  end();
  await over;
  assert.deepEqual(g.texts(), ['one']);
  const again = await gateway(workspace, { rows: g.rows });
  await again.minutes(1);
  assert.deepEqual(again.texts(), ['two']);
  await again.plugin.onDisable();
});

conversation('while the session takes nothing one chat is tried at a time, and then every chat gets its reply', async (g, workspace) => {
  for (let i = 2; i < 7; i++) await g.receive(text(`m${i}`, 'hello', { chatId: `628100000000${i}@c.us` }));
  g.on.send = refusing(STOPPED);
  for (const [i, room] of workspace.rooms.entries()) await g.answer(`r${i}`, `answer ${i}`, room);
  await g.settle();
  const before = g.tries();
  await g.minutes(1);
  assert.ok(g.tries() - before <= 6, `${g.tries() - before} tries in a minute`);
  g.on.send = ({ chatId }) => {
    if (chatId === BUDI) throw new Error('WhatsApp could not check the recipient before send');
  };
  await g.minutes(2);
  assert.deepEqual(g.texts().sort(), [1, 2, 3, 4, 5].map((i) => `answer ${i}`), 'a chat that fails on its own holds nobody up');
});

for (const order of ['before', 'after'] as const) {
  test(`a bot that greets ${order} Rocket.Chat has told the plugin the room is heard`, async () => {
    const workspace = new Workspace();
    const g = await gateway(workspace);
    const { fetch } = workspace;
    workspace.fetch = async (url, init) => {
      const answer = await fetch(url, init);
      if (!url.includes('/livechat/room')) return answer;
      const greeting = g.answer('greeting', 'Welcome! An agent will be with you shortly.');
      if (order === 'before') await greeting;
      return answer;
    };
    await g.receive(text('m1', 'hello'));
    assert.deepEqual(g.sent, [[BUDI, 'Welcome! An agent will be with you shortly.']]);
    // The same visitor in the website widget, with nothing under way on WhatsApp.
    workspace.rooms.push({ _id: 'widget-room', visitor: workspace.visitors[0], open: true });
    await g.answer('r1', 'for the website');
    await g.settle();
    assert.equal(g.sent.length, 1);
    await g.plugin.onDisable();
  });
}

conversation('a read that fails does not wipe the chat mappings', async (g) => {
  g.on.unreadable = true;
  await g.receive(text('m2', 'hello', { chatId: '6281000000002@c.us' }));
  g.on.unreadable = false;
  await g.answer('r1', 'yes');
  await g.settle();
  assert.deepEqual(g.sent, [[BUDI, 'yes']]);
});

for (const moment of ['a save', 'a restart'] as const) {
  conversation(`a first read after ${moment} that fails does not wipe the chat mappings`, async (g, workspace) => {
    if (moment === 'a save') await g.plugin.onConfigChange(g.ctx);
    else await g.plugin.onDisable();
    const after = moment === 'a save' ? g : await gateway(workspace, { rows: g.rows });
    after.on.unreadable = true;
    await after.receive(text('m2', 'hello', { chatId: '6281000000002@c.us' }));
    await after.answer('r1', 'yes');
    after.on.unreadable = false;
    await after.minutes(1);
    assert.deepEqual(after.sent, [[BUDI, 'yes']]);
    await after.plugin.onDisable();
  });
}

conversation('a text and a reply that come in while the settings are saved are kept', async (g, workspace) => {
  const received = g.receive(text('m2', 'And my invoice?'));
  const answered = g.answer('r1', 'It arrives tomorrow.');
  await g.plugin.onConfigChange(g.ctx);
  await Promise.all([received, answered]);
  await g.settle();
  assert.deepEqual(g.texts(), ['It arrives tomorrow.']);
  await g.minutes(1);
  assert.deepEqual(workspace.messages.map(({ msg }) => msg), ['Where is my order?', 'And my invoice?']);
});

conversation('a text is queued although the dead letters could not be replayed before it', async (g, workspace) => {
  const own = { sessionId: 'session-a', deadLetterAction: 'replay', deadLetterActionId: 'again' };
  let writes = 0;
  g.on.write = () => {
    if (!writes++) throw new Error('SQLITE_BUSY: database is locked');
  };
  await g.receive(text('m2', 'And my invoice?'), own);
  await g.minutes(1);
  assert.deepEqual(workspace.messages.map(({ msg }) => msg), ['Where is my order?', 'And my invoice?']);
});

conversation('a session with settings of its own takes up its queue when it is ready after a restart', async (g, workspace) => {
  const own = { sessionId: 'session-b' };
  workspace.agentsOnline = false;
  await g.receive(text('b1', 'Is anybody there?', { chatId: '6281000000002@c.us' }), own);
  await g.plugin.onDisable();
  workspace.agentsOnline = true;
  const again = await gateway(workspace, { rows: g.rows });
  await again.dispatch('session:ready', {}, own);
  await again.dispatch('session:ready', {}, { sessionId: 'session-c', baseUrl: 'not an address' } as { sessionId: string });
  await again.minutes(1);
  assert.deepEqual(workspace.messages.map(({ msg }) => msg), ['Where is my order?', 'Is anybody there?']);
  assert.deepEqual(again.logs, []);
  await again.plugin.onDisable();
});

conversation('of the sessions with settings of their own that are ready, only some are looked at every ten seconds', async (g) => {
  for (let i = 0; i < 40; i++) await g.dispatch('session:ready', {}, { sessionId: `session-${i}` });
  await g.minutes(1); // the first tick reads every stored queue
  const read = new Set<string>();
  const { get } = g.ctx.storage;
  g.ctx.storage.get = (key) => (read.add(key), get(key));
  await g.minutes(1);
  assert.equal(read.size, 32);
});

conversation('at most 500 replies wait, and one more is left to the gateway', async (g, workspace) => {
  const [state] = g.rows.values();
  state.outbound = Array.from({ length: 500 }, (_, i) => ({
    id: `other ${i}`, roomId: 'room-1', chatId: BUDI, sessionId: 'session-a', text: 'x', queuedAt: Date.now(),
  }));
  g.on.send = refusing(STOPPED);
  const [{ _id, visitor }] = workspace.rooms;
  await g.answer('r1', 'one', { _id, visitor, open: true });
  assert.equal(state.outbound.length, 500);
  state.outbound.length = 0;
  g.on.send = undefined;
  await g.minutes(2);
  assert.deepEqual(g.texts(), ['one']);
});

conversation('any number of sessions with settings of their own can use the plugin', async (g, workspace) => {
  const session = (n: number) => ({ sessionId: `session-${n}` });
  workspace.down = 'connect ECONNREFUSED';
  await g.receive(text('waits', 'Is anybody there?'), session(0));
  workspace.down = undefined;
  for (let n = 1; n <= 34; n++) await g.receive(text(`one-${n}`, `first of ${n}`), session(n));
  await g.minutes(1);
  await g.receive(text('two-1', 'second of 1'), session(1));
  const relayed = workspace.messages.map(({ msg }) => msg);
  assert.ok(relayed.includes('Is anybody there?'), 'a session with a waiting text keeps its place');
  for (let n = 1; n <= 34; n++) assert.ok(relayed.includes(`first of ${n}`), `session ${n}`);
  assert.ok(relayed.includes('second of 1'));
  assert.match((await g.plugin.healthCheck()).message, /^Enabled; 0 pending, 0 dead/);
});

conversation('health leaves out the dead letters of a workspace the settings no longer name', async (g) => {
  g.on.send = refusing('Message sending blocked by plugin');
  await g.answer('r1', 'one');
  await g.settle();
  assert.match((await g.plugin.healthCheck()).message, /1 dead letter/);
  g.ctx.config = { ...g.ctx.config, baseUrl: 'https://other.example' };
  await g.plugin.onConfigChange(g.ctx);
  assert.deepEqual(await g.plugin.healthCheck(), {
    healthy: true,
    message: 'Enabled; 0 pending, 0 dead letter(s); provider connectivity requires a live test',
  });
});

conversation('very long replies fill the queue sooner, and their dead letters are fewer', async (g) => {
  g.on.send = refusing(QUIET);
  for (let i = 0; i < 40; i++) await g.answer(`r${i}`, String(i % 10).repeat(65_536));
  await g.settle();
  const [state] = g.rows.values();
  assert.equal(state.outbound.length, 31, 'as much text as 500 replies of 4,096 characters');
  for (const reply of state.outbound) reply.queuedAt -= 24 * 60 * 60 * 1000;
  await g.minutes(1);
  await g.settle();
  const [after] = g.rows.values();
  assert.deepEqual(after.outboundDead.map((reply: { text: string }) => reply.text[0]), ['5', '6', '7', '8', '9', '0']);
});
