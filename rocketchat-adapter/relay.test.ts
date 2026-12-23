import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ConversationSendEnvelope, IncomingMessage, PluginContext } from '../types/openwa';
import { Bridge, MAX_ATTEMPTS } from './bridge.ts';
import { readConfig, stateKey } from './config.ts';
import { Outbox } from './outbox.ts';
import { agentReply, BUDI, text, Workspace } from './fake-workspace.ts';

const config = readConfig({ baseUrl: 'https://rocket.example', sessionId: 'session-a' });
interface Stored {
  links: Array<{ chatId: string; token: string; roomId?: string }>;
  pending: Array<{ attempts: number; roomId?: string }>;
  dead: unknown[];
}

function bridgeTo(workspace: Workspace, cfg = config) {
  const rows = new Map<string, unknown>();
  const sends: ConversationSendEnvelope[] = [];
  const warnings: string[] = [];
  const ctx = {
    logger: { log: () => {}, error: () => {}, warn: (line: string) => void warnings.push(line) },
    storage: {
      list: async () => [...rows.keys()],
      get: async (key: string) => structuredClone(rows.get(key) ?? null),
      set: async (key: string, value: unknown) => void rows.set(key, JSON.parse(JSON.stringify(value))),
    },
    engine: { canonicalChatId: async (_session: string, id: string) => id, getContactById: async () => null },
    conversations: {
      send: async (envelope: ConversationSendEnvelope) => {
        sends.push(envelope);
        return { messageId: 'sent' };
      },
    },
    net: { fetch: workspace.fetch },
  } as unknown as PluginContext;
  const outbox = new Outbox(ctx, () => workspace.now);
  const drains: Array<Promise<boolean>> = [];
  const make = () =>
    new Bridge(ctx, cfg, () => {}, () => workspace.now, undefined, undefined, (chatIds) => {
      for (const chatId of chatIds) drains.push(outbox.drain(stateKey(cfg), chatId));
    });
  const stored = () => structuredClone(rows.get(stateKey(cfg))) as Stored;
  return { ctx, rows, sends, warnings, drains, make, bridge: make(), stored };
}

/** Hands over each message at its second, and pumps then and every ten seconds, as the plugin does. */
async function run(bridge: Bridge, workspace: Workspace, arrivals: Array<[number, IncomingMessage]>, seconds: number) {
  const start = workspace.now;
  const moments = new Set(arrivals.map(([at]) => at));
  for (let at = 0; at <= seconds; at += 10) moments.add(at);
  for (const at of [...moments].sort((a, b) => a - b)) {
    workspace.now = start + at * 1000;
    for (const [when, message] of arrivals) if (when === at) await bridge.enqueue(message);
    await bridge.pump();
  }
}

test('a contact whose number belongs to a visitor of the workspace is relayed into that visitor\'s conversation and gets the answer', async () => {
  const workspace = new Workspace();
  workspace.visitors.push({ token: 'widget-token', name: 'Budi of the website', phone: '+6281000000001' });
  const h = bridgeTo(workspace);
  await run(h.bridge, workspace, [[0, text('m1', 'hello')], [5, text('m2', 'are you there?')]], 10);
  assert.deepEqual(workspace.messages.map((m) => m.msg), ['hello', 'are you there?']);
  assert.equal(workspace.visitors.length, 1);
  await h.bridge.webhook(agentReply('room-1', 'widget-token', 'r1', 'yes'));
  await Promise.all(h.drains);
  assert.deepEqual(h.sends.map((s) => [s.chatId, s.text]), [[BUDI, 'yes']]);
});

test('a dead letter kept under the token Rocket.Chat replaced can be replayed', async () => {
  const workspace = new Workspace();
  workspace.visitors.push({ token: 'known-token', name: 'Budi', phone: '+6281000000001' });
  const h = bridgeTo(workspace);
  const dead = { id: 'm1', chatId: BUDI, text: 'lost before', name: 'Budi', attempts: 5, nextAt: 0, failedAt: workspace.now };
  h.rows.set(stateKey(config), {
    version: 1,
    links: [{ chatId: BUDI, token: 'own-token' }],
    pending: [],
    dead: [{ ...dead, visitorToken: 'own-token' }, { ...dead, id: 'm0', text: 'lost earlier', visitorToken: 'older-token' }],
    inboundSeen: [],
    outboundSeen: [],
  });
  await run(h.bridge, workspace, [[0, text('m2', 'new')]], 0);
  assert.equal((await h.bridge.maintenance('replay', 'again')).replayed, 2);
  await h.bridge.pump();
  assert.deepEqual(workspace.messages.map((m) => m.msg), ['new', 'lost before', 'lost earlier']);
});

test('20 texts of 12 people within a minute all arrive under the default rate limit', async () => {
  const workspace = new Workspace();
  workspace.limited = true;
  const h = bridgeTo(workspace);
  const arrivals = Array.from({ length: 20 }, (_, i): [number, IncomingMessage] => [
    i * 3,
    text(`m${i}`, `text ${i}`, { chatId: `62810000000${10 + (i % 12)}@c.us` }),
  ]);
  await run(h.bridge, workspace, arrivals, 600);
  assert.equal(workspace.messages.length, 20);
  assert.deepEqual([h.stored().pending.length, h.stored().dead.length], [0, 0]);
  assert.equal(h.warnings.filter((w) => w.includes('limits the calls')).length > 0, true);
});

test('a known conversation costs one call per text: the visitor is told again only for a new name', async () => {
  const workspace = new Workspace();
  const h = bridgeTo(workspace);
  await run(h.bridge, workspace, [[0, text('m1', 'one')], [1, text('m2', 'two')]], 1);
  assert.deepEqual(workspace.calls, ['visitor', 'room', 'message', 'message']);
  await run(h.make(), workspace, [[0, text('m3', 'three', { contact: { pushName: 'Budi Santoso' } } as never)]], 0);
  assert.deepEqual(workspace.calls.slice(4), ['visitor', 'message']);
  assert.equal(workspace.visitors[0].name, 'Budi Santoso');
});

test('a new name that Rocket.Chat refuses for its rate limit does not hold the text back', async () => {
  const workspace = new Workspace();
  const h = bridgeTo(workspace);
  await run(h.bridge, workspace, [[0, text('m1', 'one')]], 0);
  const { fetch } = workspace;
  h.ctx.net.fetch = async (url, init) =>
    url.endsWith('/visitor')
      ? { ok: false, status: 429, statusText: '', headers: {}, body: '{"success":false}' }
      : fetch(url, init);
  const renamed = { contact: { pushName: 'Budi Santoso' } } as never;
  await run(h.bridge, workspace, [[0, text('m2', 'two', renamed)]], 0);
  assert.deepEqual(workspace.messages.map((m) => m.msg), ['one', 'two']);
  h.ctx.net.fetch = fetch;
  await run(h.bridge, workspace, [[0, text('m3', 'three', renamed)]], 0);
  assert.equal(workspace.visitors[0].name, 'Budi Santoso', 'the next text brings the name again');
});

test('a text to a conversation the agent closed opens the next one at once', async () => {
  const workspace = new Workspace();
  const h = bridgeTo(workspace);
  await run(h.bridge, workspace, [[0, text('m1', 'one')]], 0);
  workspace.rooms[0].open = false;
  await run(h.bridge, workspace, [[0, text('m2', 'two')]], 0);
  assert.deepEqual(workspace.messages.map((m) => [m.rid, m.msg]), [['room-1', 'one'], ['room-2', 'two']]);
  assert.equal(h.stored().links[0].roomId, 'room-2');
});

test('texts written while no agent is online wait for one, with one log line and no used-up attempt', async () => {
  const workspace = new Workspace();
  workspace.agentsOnline = false;
  const h = bridgeTo(workspace);
  await run(h.bridge, workspace, [[0, text('m1', 'are you open?')], [60, text('m2', 'hello?')]], 10 * 3600);
  assert.deepEqual(h.stored().pending.map((p) => p.attempts), [0, 0]);
  assert.deepEqual(h.bridge.waitingFor(), ['no agent is online']);
  assert.equal(h.warnings.length, 1, h.warnings.join('\n'));
  assert.ok(workspace.calls.filter((c) => c === 'room').length < 620, 'about one try a minute, not one every ten seconds');
  workspace.agentsOnline = true;
  await run(h.bridge, workspace, [], 60);
  assert.deepEqual(workspace.messages.map((m) => m.msg), ['are you open?', 'hello?']);
  assert.deepEqual(h.bridge.waitingFor(), []);
});

test('an outage costs no text, and its log line names the cause without the visitor token', async () => {
  const workspace = new Workspace();
  const h = bridgeTo(workspace);
  await run(h.bridge, workspace, [[0, text('m1', 'one')]], 0);
  const { token } = h.stored().links[0];
  workspace.down = `Refusing to follow redirect from https://rocket.example/api/v1/livechat/room?token=${token}`;
  await run(h.bridge, workspace, [[0, text('m2', 'two')]], 3600);
  assert.equal(h.stored().dead.length, 0);
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /cannot be reached \(Refusing to follow redirect from https:\/\/rocket\.example/);
  assert.ok(!h.warnings[0].includes(token));
  workspace.down = undefined;
  await run(h.bridge, workspace, [], 60);
  assert.deepEqual(workspace.messages.map((m) => m.msg), ['one', 'two']);
});

test('what a proxy answers while Rocket.Chat restarts costs no attempt', async () => {
  for (const status of [404, 408, 502, 503, 504]) {
    const workspace = new Workspace();
    const h = bridgeTo(workspace);
    h.ctx.net.fetch = async () => ({ ok: false, status, statusText: '', headers: {}, body: 'page not found' });
    await run(h.bridge, workspace, [[0, text('m1', 'hello')]], 600);
    h.ctx.net.fetch = workspace.fetch;
    await run(h.bridge, workspace, [], 60);
    assert.deepEqual(workspace.messages.map((m) => m.msg), ['hello'], `HTTP ${status}`);
  }
});

test('texts that waited for a week become dead letters together, and once more after a replay', async () => {
  const workspace = new Workspace();
  workspace.agentsOnline = false;
  const h = bridgeTo(workspace);
  const counts = () => [h.stored().pending.length, h.stored().dead.length];
  await run(h.bridge, workspace, ['It arrived broken.', 'Can I have a refund?', 'Hello?'].map((line, i) => [i, text(`m${i}`, line)]), 1);
  for (const id of ['once', 'twice']) {
    assert.deepEqual(counts(), [3, 0]);
    workspace.now += 7 * 24 * 60 * 60 * 1000;
    await assert.rejects(h.bridge.pump(), /retained/);
    assert.deepEqual(counts(), [0, 3]);
    await h.bridge.maintenance('replay', id);
    await h.bridge.pump();
  }
});

test('an answer that waiting does not change still uses up the attempts', async () => {
  const workspace = new Workspace();
  const h = bridgeTo(workspace);
  h.ctx.net.fetch = async () => ({
    ok: false,
    status: 400,
    statusText: '',
    headers: {},
    body: '{"success":false,"error":"error-invalid-department"}',
  });
  await h.bridge.enqueue(text('m1', 'hello'));
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    await assert.rejects(h.bridge.pump(), /retained/);
    workspace.now += 60_000;
  }
  assert.deepEqual([h.stored().pending.length, h.stored().dead.length], [0, 1]);
});

test('a contact whose visitor was removed from Rocket.Chat comes back under their name', async () => {
  const workspace = new Workspace();
  const h = bridgeTo(workspace);
  await run(h.bridge, workspace, [[0, text('m1', 'one')]], 0);
  workspace.visitors.length = 0;
  await run(h.bridge, workspace, [[0, text('m2', 'two')]], 60);
  assert.deepEqual(workspace.visitors.map((visitor) => visitor.name), ['Budi']);
  assert.deepEqual(workspace.messages.map((message) => message.msg), ['one', 'two']);
});

test('a text without a name leaves the name of the visitor alone, and only a visitor without any gets the placeholder', async () => {
  const workspace = new Workspace();
  const h = bridgeTo(workspace);
  await run(h.bridge, workspace, [[0, text('m1', 'one')]], 0);
  workspace.visitors[0].name = 'Mr. Santoso'; // corrected by an agent
  workspace.rooms[0].open = false;
  await run(h.bridge, workspace, [[0, text('m2', 'two')], [1, text('m3', 'three', { contact: undefined })]], 1);
  assert.equal(workspace.visitors[0].name, 'Mr. Santoso');
  const nobody = { chatId: '6281000000002@c.us', contact: undefined };
  await run(h.bridge, workspace, [[0, text('m4', 'four', nobody)]], 0);
  assert.equal(workspace.visitors[1].name, 'WhatsApp visitor');
});

const LONG = Array.from({ length: 1500 }, (_, i) => `word${i}${i % 7 ? '' : ' \u{1f69a}\u{1f69a}'}`).join(' ');
const joined = (workspace: Workspace) => workspace.messages.map((m) => m.msg).join('');

test('a long text reaches the agent as several messages, complete, in order and once', async () => {
  const workspace = new Workspace();
  const h = bridgeTo(workspace);
  const unbroken = `!${'\u{1f69a}'.repeat(4000)}`; // no place to cut it but between two emoji
  await run(h.bridge, workspace, [[0, text('m1', LONG)], [1, text('m2', unbroken)], [2, text('m1', LONG)]], 10);
  assert.equal(joined(workspace), LONG + unbroken);
  for (const { msg } of workspace.messages) assert.ok(msg.length <= 4096 && !/\p{Surrogate}/u.test(msg), `${msg.length} characters`);
  assert.equal(workspace.messages[0].msg.at(-1), ' ', 'cut between two words');
  assert.equal(new Set(workspace.messages.map((m) => m._id)).size, workspace.messages.length);
});

test('a restart between two parts of a long text neither loses nor doubles one', async () => {
  const workspace = new Workspace();
  const h = bridgeTo(workspace);
  const { fetch } = workspace;
  h.ctx.net.fetch = async (url, init) => {
    const answer = await fetch(url, init);
    if (workspace.messages.length < 2) return answer;
    workspace.down = 'connect ECONNREFUSED';
    throw new Error('The operation was aborted due to timeout'); // the second part is in the room, its answer is lost
  };
  await run(h.bridge, workspace, [[0, text('m1', LONG)]], 0);
  assert.equal(workspace.messages.length, 2);
  workspace.down = undefined;
  h.ctx.net.fetch = fetch;
  await run(h.make(), workspace, [], 60);
  assert.equal(joined(workspace), LONG);
  assert.deepEqual([h.stored().pending.length, h.stored().dead.length], [0, 0]);
});

test('where the workspace limits what a visitor writes, a longer text arrives in parts of that size', async () => {
  const workspace = new Workspace();
  workspace.characterLimit = 500;
  const h = bridgeTo(workspace);
  await run(h.bridge, workspace, [[0, text('m1', LONG)], [1, text('m2', 'and one more')]], 60);
  assert.equal(joined(workspace), `${LONG}and one more`);
  assert.ok(workspace.messages.every(({ msg }) => msg.length <= 500));
  assert.ok(!workspace.calls.includes('messages.history'), 'what was refused is not looked for in the room');
  assert.deepEqual([h.stored().pending.length, h.stored().dead.length], [0, 0]);
});

test('a refusal for the length that no cut can cure is a refusal like any other', async () => {
  const workspace = new Workspace();
  const { fetch } = workspace;
  const h = bridgeTo(workspace);
  h.ctx.net.fetch = async (url, init) =>
    fetch(url, init && { ...init, body: url.endsWith('/message') ? String(init.body).replace('hello', 'x'.repeat(5001)) : init.body });
  workspace.characterLimit = 5000;
  await assert.rejects(run(h.bridge, workspace, [[0, text('m1', 'hello')]], 0));
  assert.equal(h.stored().pending[0].attempts, 1);
});

test('a reply of 65,536 characters goes out whole, and a longer one is named in the log', async () => {
  const workspace = new Workspace();
  const h = bridgeTo(workspace);
  await run(h.bridge, workspace, [[0, text('m1', 'hello')]], 0);
  const [{ token }] = h.stored().links;
  await h.bridge.webhook(agentReply('room-1', token, 'r1', 'x'.repeat(65_536)));
  await h.bridge.webhook(agentReply('room-1', token, 'r2', 'y'.repeat(65_537)));
  await Promise.all(h.drains);
  assert.deepEqual(h.sends.map((s) => s.text), ['x'.repeat(65_536)]);
  assert.deepEqual(h.warnings, ['Rocket.Chat agent reply in room room-1 is not sent: WhatsApp takes 65536 characters at most']);
});
