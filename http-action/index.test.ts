import { test } from 'node:test';
import assert from 'node:assert/strict';
import HttpAction, { handleMessage, type HandleDeps } from './index.ts';
import { readConfig } from './config.ts';
import { hasSeen, prune, shardOf, DEDUP_SHARDS, DEDUP_TTL_MS, PRUNE_INTERVAL_MS, type StorageLike } from './reliability.ts';
import type { IncomingMessage, HookHandler } from '../types/openwa';

function cfgWith(over: Record<string, unknown> = {}) {
  return readConfig({
    baseUrl: 'https://api.example.com',
    actions: JSON.stringify([{
      id: 'check', match: { type: 'prefix', value: 'cek ' },
      request: { method: 'GET', path: '/orders/{{args.0}}' },
      replyTemplate: 'Status: {{response.status}}',
      notFoundTemplate: 'NF',
      errorTemplate: 'ERR',
    }]),
    ...over,
  });
}

function fakeStore(): StorageLike & { m: Map<string, unknown> } {
  const m = new Map<string, unknown>();
  return {
    m,
    get: async <T>(k: string): Promise<T | null> => (m.has(k) ? (m.get(k) as T) : null),
    set: async (k: string, v: unknown) => { m.set(k, v); },
    delete: async (k: string) => { m.delete(k); },
    list: async (prefix?: string) => [...m.keys()].filter((k) => (prefix ? k.startsWith(prefix) : true)),
  };
}

const msg = (body: string, id = 'm1', type = 'text'): IncomingMessage => ({
  id, from: '62@s.whatsapp.net', to: 'bot', chatId: 'c1',
  body, type, timestamp: 0, fromMe: false, isGroup: false,
}) as IncomingMessage;

// Minimal PluginContext-shaped ctx for the priority/claim tests below — the file's other tests exercise
// handleMessage directly via HandleDeps, so this is the only place onEnable itself needs to run.
function makeCtx(overrides: {
  config?: Record<string, unknown>;
  registerHook?: (event: string, handler: HookHandler, priority?: number) => void;
} = {}) {
  return {
    config: overrides.config ?? {
      baseUrl: 'https://api.example.com',
      actions: JSON.stringify([{
        id: 'stock', match: { type: 'prefix', value: '/stock' },
        request: { method: 'GET', path: '/stock/{{args.0}}' },
        replyTemplate: 'Stock: {{response.status}}',
      }]),
    },
    logger: { log() {}, debug() {}, warn() {}, error() {} },
    storage: fakeStore(),
    net: { fetch: async () => ({ ok: true, status: 200, statusText: 'OK', headers: {}, body: '{}' }) },
    conversations: { send: async () => {} },
    registerHook: overrides.registerHook ?? (() => {}),
  };
}

// Enables a fresh HttpAction (one '/stock' action) and fires one message:received with `body`, returning
// the synchronous {continue} result. The floated handleMessage call is out of scope — never awaited here.
async function runHook(body: string, type = 'text') {
  let handler: HookHandler | undefined;
  const ctx = makeCtx({ registerHook: (_e, h) => { handler = h; } });
  await new HttpAction().onEnable(ctx as never);
  return handler!({
    event: 'message:received', source: 'Engine', sessionId: 's1', timestamp: new Date(),
    data: msg(body, 'm1', type),
  });
}

// From host 0.23.2 a poll arrives with its question as the body and a contact card with its vCard, so a
// non-empty body no longer means someone typed a command. This plugin performs real writes against the
// operator's backend, which makes an accidental trigger the most expensive one in the catalog.
test('a poll or a contact card never triggers an action', async () => {
  assert.equal((await runHook('/stock ABC')).continue, false,
    'guard rail: typed as text this body DOES trigger the action and claim the message');
  assert.equal((await runHook('/stock ABC', 'poll')).continue, true,
    'a poll titled with a configured prefix must not fire a request');
  assert.equal((await runHook('/stock ABC', 'contact')).continue, true,
    'nor may a contact card');
  assert.equal((await runHook('/stock ABC', 'unknown')).continue, false,
    'a tapped business button is a legitimate way to invoke an action');
});

// From host 0.23.5 a Baileys catalog order arrives as 'order' with the order note (else its title) as the
// body, and a shared product card as 'product' with its text (else the product title). Neither is a typed
// command, so a note or title starting with a configured prefix must not fire a request or claim it.
for (const type of ['order', 'product']) {
  test(`an inbound ${type} never triggers an action`, async () => {
    assert.equal((await runHook('/stock ABC', type)).continue, true,
      `a ${type} whose body starts with a configured prefix must not fire a request`);
  });
}

test('a channel or broadcast post never triggers an action', async () => {
  // A WhatsApp Channel post arrives with isGroup false, so the only chat-scope gate this plugin had
  // read it as an ordinary 1:1 chat. This plugin performs real writes against the operator's backend,
  // so a followed channel whose post happens to start with a configured prefix fired an irreversible
  // request on behalf of a sender the operator has no relationship with.
  let handler: HookHandler | undefined;
  const ctx = makeCtx({ registerHook: (_e, h) => { handler = h; } });
  await new HttpAction().onEnable(ctx as never);
  const fire = (chatId: string) =>
    handler!({
      event: 'message:received', source: 'Engine', sessionId: 's1', timestamp: new Date(),
      data: { ...msg('/stock ABC', 'm1', 'text'), chatId, from: chatId },
    });

  for (const chatId of ['120363000000000000@newsletter', '628123-456@broadcast', 'status@broadcast']) {
    assert.equal((await fire(chatId)).continue, true, `${chatId} must not be claimed or acted on`);
  }
  // Guard rail: the same body in a real chat still triggers, so the test above proves the gate and
  // not a broken fixture.
  assert.equal((await fire('628123456789@c.us')).continue, false);
});

test('a whitespace-only body is ignored', async () => {
  assert.equal((await runHook('   ')).continue, true);
});

// ── Co-installation: claim + priority (PLUGIN-STANDARD.md) ─────────────────────────────────────────

test('registers first among responders', async () => {
  let priority: number | undefined;
  const ctx = makeCtx({ registerHook: (_e, _h, p) => { priority = p; } });
  await new HttpAction().onEnable(ctx as never);
  assert.equal(priority, 70);
});

test('claims a message that matches a configured command, passes anything else on', async () => {
  const matched = await runHook('/stock ABC');
  assert.equal(matched.continue, false, 'the command is addressed to this plugin');

  const other = await runHook('good morning');
  assert.equal(other.continue, true, 'no command matched — let another bot answer');
});

interface Opts { body?: string; status?: number; ok?: boolean; reject?: boolean; now?: () => number }

function makeDeps(o: Opts = {}) {
  const sendCalls: { env: unknown }[] = [];
  const errors: unknown[] = [];
  const warns: string[] = [];
  const d: HandleDeps = {
    cfg: cfgWith(),
    storage: fakeStore(),
    cooldown: new Map<string, number>(),
    now: o.now ?? (() => 1000),
    fetch: async () => {
      if (o.reject) throw new Error('network');
      return { ok: o.ok ?? true, status: o.status ?? 200, statusText: 'OK', headers: {}, body: o.body ?? '{}' };
    },
    conversations: { send: async (env: unknown) => { sendCalls.push({ env }); } },
    logger: { log() {}, warn: (m: string) => void warns.push(m), error: (m: string, e?: unknown) => errors.push([m, e]) },
  };
  return { d, sendCalls, errors, warns };
}

test('2xx: renders the reply template from the JSON response and sends it quoting the inbound', async () => {
  const { d, sendCalls } = makeDeps({ body: JSON.stringify({ status: 'shipped' }) });
  await handleMessage(d, 's1', msg('cek INV-001'));
  assert.equal(sendCalls.length, 1);
  assert.deepEqual(sendCalls[0].env, {
    sessionId: 's1', chatId: 'c1', type: 'text', text: 'Status: shipped', replyTo: 'm1',
  });
});

test('404: sends the notFoundTemplate', async () => {
  const { d, sendCalls } = makeDeps({ ok: false, status: 404, body: '{}' });
  await handleMessage(d, 's1', msg('cek X'));
  assert.equal((sendCalls[0].env as { text: string }).text, 'NF');
});

test('500: sends the errorTemplate', async () => {
  const { d, sendCalls } = makeDeps({ ok: false, status: 500, body: '{}' });
  await handleMessage(d, 's1', msg('cek X'));
  assert.equal((sendCalls[0].env as { text: string }).text, 'ERR');
});

test('fetch failure: sends the errorTemplate and logs an error', async () => {
  const { d, sendCalls, errors } = makeDeps({ reject: true });
  await handleMessage(d, 's1', msg('cek X'));
  assert.equal((sendCalls[0].env as { text: string }).text, 'ERR');
  assert.ok(errors.length >= 1); // routed through logger.error (not warn) so the Error context is kept
});

test('no trigger match: nothing is sent (silent)', async () => {
  const { d, sendCalls } = makeDeps({ body: '{}' });
  await handleMessage(d, 's1', msg('hello world'));
  assert.equal(sendCalls.length, 0);
});

test('a reply over the cap is truncated', async () => {
  const cfg = readConfig({
    baseUrl: 'https://api.example.com',
    actions: JSON.stringify([{
      id: 'check', match: { type: 'prefix', value: 'cek ' },
      request: { method: 'GET', path: '/x' }, replyTemplate: '{{response}}',
    }]),
  });
  const sendCalls: { env: unknown }[] = [];
  await handleMessage({
    cfg, storage: fakeStore(), cooldown: new Map(), now: () => 1000,
    fetch: async () => ({ ok: true, status: 200, statusText: 'OK', headers: {}, body: JSON.stringify('x'.repeat(6000)) }),
    conversations: { send: async (env: unknown) => { sendCalls.push({ env }); } },
    logger: { log() {}, warn() {}, error() {} },
  }, 's1', msg('cek X'));
  const text = (sendCalls[0].env as { text: string }).text;
  assert.ok(text.length <= 4000, `expected <= 4000, got ${text.length}`);
  assert.ok(text.endsWith('…'));
});

test('missing notFoundTemplate falls back to a generic default', async () => {
  const cfg = readConfig({
    baseUrl: 'https://api.example.com',
    actions: JSON.stringify([{
      id: 'check', match: { type: 'prefix', value: 'cek ' },
      request: { method: 'GET', path: '/x' }, replyTemplate: 'ok {{response.status}}',
    }]),
  });
  const sendCalls: { env: unknown }[] = [];
  await handleMessage({
    cfg, storage: fakeStore(), cooldown: new Map(), now: () => 1000,
    fetch: async () => ({ ok: false, status: 404, statusText: 'NF', headers: {}, body: '{}' }),
    conversations: { send: async (env: unknown) => { sendCalls.push({ env }); } },
    logger: { log() {}, warn() {}, error() {} },
  }, 's1', msg('cek X'));
  const text = (sendCalls[0].env as { text: string }).text;
  assert.ok(!text.includes('{{'), 'default notFound should have no unresolved placeholder');
  assert.ok(text.length > 0);
});

// ---- #8 reliability gates ----

test('dedup: a redelivered message id is not processed twice', async () => {
  const { d, sendCalls } = makeDeps({ body: JSON.stringify({ status: 'shipped' }) });
  await handleMessage(d, 's1', msg('cek X', 'm1'));
  await handleMessage(d, 's1', msg('cek X', 'm1')); // same id → redelivery
  assert.equal(sendCalls.length, 1);
});

test('cooldown: a second message from the same chat within the window is dropped', async () => {
  const { d, sendCalls } = makeDeps({ body: '{}' });
  await handleMessage(d, 's1', msg('cek X', 'm1')); // different id below, same chat
  await handleMessage(d, 's1', msg('cek X', 'm2'));
  assert.equal(sendCalls.length, 1); // dedup passes (distinct ids), cooldown blocks
});

test('cooldown: a message after the window is allowed', async () => {
  let now = 1000;
  const { d, sendCalls } = makeDeps({ body: '{}', now: () => now });
  await handleMessage(d, 's1', msg('cek X', 'm1'));
  now += cfgWith().cooldownSeconds * 1000 + 1; // past the 3s window
  await handleMessage(d, 's1', msg('cek X', 'm2'));
  assert.equal(sendCalls.length, 2);
});

test('dedup fail-closed: a storage error drops the message (no reply, no double-fire risk)', async () => {
  const sendCalls: { env: unknown }[] = [];
  const broken = {
    get: async () => { throw new Error('storage down'); },
    set: async () => {}, delete: async () => {}, list: async () => [] as string[],
  };
  await handleMessage({
    cfg: cfgWith(), storage: broken, cooldown: new Map(), now: () => 1000,
    fetch: async () => ({ ok: true, status: 200, statusText: 'OK', headers: {}, body: '{}' }),
    conversations: { send: async (env: unknown) => { sendCalls.push({ env }); } },
    logger: { log() {}, warn() {}, error() {} },
  }, 's1', msg('cek X', 'm1'));
  assert.equal(sendCalls.length, 0); // dropped, not processed
});

test('send failure leaves the message un-marked: a redelivery after the cooldown window retries', async () => {
  let now = 1000;
  let sendAttempts = 0;
  const sendCalls: { env: unknown }[] = [];
  const send = async (env: unknown): Promise<void> => {
    sendAttempts++;
    if (sendAttempts === 1) throw new Error('transient WA failure');
    sendCalls.push({ env });
  };
  const storage = fakeStore();
  const d: HandleDeps = {
    cfg: cfgWith(), storage, cooldown: new Map(), now: () => now,
    fetch: async () => ({ ok: true, status: 200, statusText: 'OK', headers: {}, body: JSON.stringify({ status: 'ok' }) }),
    conversations: { send }, logger: { log() {}, warn() {}, error() {} },
  };
  await handleMessage(d, 's1', msg('cek X', 'm1')).catch(() => {}); // send rejects → no mark
  assert.equal(sendCalls.length, 0); // first send failed → no reply
  assert.equal(await hasSeen(storage, 's1', 'm1'), false); // un-marked → redelivery can retry
  now += cfgWith().cooldownSeconds * 1000 + 1; // past the cooldown window
  await handleMessage(d, 's1', msg('cek X', 'm1')); // redelivery retries
  assert.equal(sendCalls.length, 1); // retried send succeeded
  assert.equal(await hasSeen(storage, 's1', 'm1'), true); // marked only after the successful send
});

test('a reply that was refused gives the cooldown slot back: a redelivery inside the window is answered', async () => {
  const { d, sendCalls } = makeDeps({ body: JSON.stringify({ status: 'ok' }) });
  const send = d.conversations.send;
  let attempts = 0;
  d.conversations = { send: async (env) => { if (++attempts === 1) throw new Error('Session is not connected. The WhatsApp client is not ready.'); return send(env); } };
  await assert.rejects(handleMessage(d, 's1', msg('cek X', 'm1')), /not connected/);
  await handleMessage(d, 's1', msg('cek X', 'm1')); // same instant: still inside the 3 s window
  assert.deepEqual(sendCalls.map((c) => (c.env as { text: string }).text), ['Status: ok']);
});

test('a request that could not be built: its refused error reply gives the cooldown slot back too', async () => {
  const { d, sendCalls } = makeDeps();
  const send = d.conversations.send;
  let attempts = 0;
  d.conversations = { send: async (env) => { if (++attempts === 1) throw new Error('Session is not connected. The WhatsApp client is not ready.'); return send(env); } };
  // `..` in a path argument is refused while the request is built, before anything is fetched.
  await assert.rejects(handleMessage(d, 's1', msg('cek ..', 'm1')), /not connected/);
  await handleMessage(d, 's1', msg('cek ..', 'm1'));
  assert.deepEqual(sendCalls.map((c) => (c.env as { text: string }).text), ['ERR']);
});

test('a reply that may have gone out keeps the cooldown slot', async () => {
  const { d, sendCalls } = makeDeps({ body: JSON.stringify({ status: 'ok' }) });
  let attempts = 0;
  d.conversations = {
    send: async () => { attempts++; throw new Error('Send did not complete: the message may or may not have been sent'); },
  };
  await assert.rejects(handleMessage(d, 's1', msg('cek X', 'm1')), /may or may not/);
  await handleMessage(d, 's1', msg('cek X', 'm1'));
  assert.equal(attempts, 1, 'a second attempt inside the window could deliver the reply twice');
  assert.equal(sendCalls.length, 0);
});

test('a POST whose intent could not be stored gives the cooldown slot back', async () => {
  const { d, sendCalls, fetched } = postDeps();
  const store = d.storage;
  let refused = false;
  d.storage = {
    ...store,
    set: async (k, v) => {
      if (!refused && JSON.stringify(v).includes('fingerprint')) { refused = true; throw new Error('quota exceeded'); }
      return store.set(k, v);
    },
  };
  await handleMessage(d, 's1', msg('buat X', 'm1'));
  assert.deepEqual(fetched, [], 'nothing is sent when the intent cannot be stored');
  await handleMessage(d, 's1', msg('buat X', 'm1')); // redelivery inside the window
  assert.deepEqual(fetched, ['POST https://api.example.com/tickets']);
  assert.deepEqual(sendCalls.map((c) => (c.env as { text: string }).text), ['Ticket T-1']);
});

// ---- sentinel (DoD §7): the auth token is used in the header but never reaches logs or the reply ----
test('sentinel: the auth token is sent in the header yet never appears in logs or the reply', async () => {
  const SECRET = 'SENTINEL-do-not-leak-9f3k2';
  const logged: unknown[] = [];
  const sendCalls: { env: unknown }[] = [];
  let capturedHeaders: Record<string, string> | undefined;
  const cfg = cfgWith({ authType: 'bearer', authToken: SECRET });
  const d: HandleDeps = {
    cfg, storage: fakeStore(), cooldown: new Map(), now: () => 1000,
    fetch: async (_u, init) => { capturedHeaders = init?.headers; throw new Error('upstream failure'); },
    conversations: { send: async (env: unknown) => { sendCalls.push({ env }); } },
    logger: {
      log: (m: string) => logged.push(m),
      warn: (m: string, e?: unknown) => logged.push([m, e]),
      error: (m: string, e?: unknown) => logged.push([m, e]),
    },
  };
  await handleMessage(d, 's1', msg('cek X'));
  assert.ok(capturedHeaders?.Authorization?.includes(SECRET), 'sanity: secret is in the request header (used, not absent)');
  const haystack = `${JSON.stringify(logged)}${JSON.stringify(sendCalls)}`;
  assert.ok(!haystack.includes(SECRET), 'auth token must never appear in logs or the reply');
});

// ── Sender resolution (0.1.2) ───────────────────────────────────────────────────────────────────────

test('{{sender.phone}} resolves from the JID — the host never sets senderPhone before the hook runs', async () => {
  const { d, sendCalls } = makeDeps({ body: JSON.stringify({ status: 'ok' }) });
  d.cfg = cfgWith({
    actions: JSON.stringify([{
      id: 'me', match: { type: 'prefix', value: 'me' },
      request: { method: 'GET', path: '/c/{{sender.phone}}' },
      replyTemplate: 'phone={{sender.phone}} id={{sender.id}}',
    }]),
  });
  await handleMessage(d, 's1', { ...msg('me'), from: '6281234567890@c.us' } as IncomingMessage);
  assert.equal((sendCalls[0].env as { text: string }).text, 'phone=6281234567890 id=6281234567890@c.us');
});

test('in a group, sender.id is the AUTHOR — not the group everyone shares', async () => {
  const { d, sendCalls } = makeDeps({ body: JSON.stringify({ status: 'ok' }) });
  d.cfg = cfgWith({
    respondInGroups: true,
    actions: JSON.stringify([{
      id: 'me', match: { type: 'prefix', value: 'me' },
      request: { method: 'GET', path: '/c/{{sender.id}}' },
      replyTemplate: 'id={{sender.id}} phone={{sender.phone}}',
    }]),
  });
  const grp = { ...msg('me'), isGroup: true, from: '120363@g.us', chatId: '120363@g.us', author: '6281234567890@c.us' };
  await handleMessage(d, 's1', grp as IncomingMessage);
  assert.equal((sendCalls[0].env as { text: string }).text, 'id=6281234567890@c.us phone=6281234567890');
});

test('a @lid sender yields no phone — a LID user part is not a real number', async () => {
  const { d, sendCalls } = makeDeps({ body: JSON.stringify({ status: 'ok' }) });
  d.cfg = cfgWith({
    actions: JSON.stringify([{
      id: 'me', match: { type: 'prefix', value: 'me' },
      request: { method: 'GET', path: '/c/x' },
      replyTemplate: 'phone=[{{sender.phone}}]',
    }]),
  });
  await handleMessage(d, 's1', { ...msg('me'), from: '118367890123478@lid' } as IncomingMessage);
  assert.equal((sendCalls[0].env as { text: string }).text, 'phone=[]');
});

// ── Silent-drop and empty-reply guards (0.1.2) ──────────────────────────────────────────────────────

test('a dedup read failure is logged instead of dropping the command without a trace', async () => {
  const { d, sendCalls, warns } = makeDeps({});
  d.storage = { ...d.storage, get: async () => { throw new Error('quota'); } };
  await handleMessage(d, 's1', msg('cek INV-001'));
  assert.equal(sendCalls.length, 0, 'still fail-closed — no reply');
  assert.ok(warns.some((w) => w.includes('dedup read failed')), `expected a warning, got ${JSON.stringify(warns)}`);
});

test('a template referencing a missing field sends the error template, never an empty bubble', async () => {
  const { d, sendCalls, warns } = makeDeps({ body: JSON.stringify({ other: 1 }) });
  d.cfg = cfgWith({
    actions: JSON.stringify([{
      id: 'gone', match: { type: 'prefix', value: 'cek ' },
      request: { method: 'GET', path: '/o/{{args.0}}' },
      replyTemplate: '{{response.missing}}', // renders to ''
      errorTemplate: 'Sorry, could not read that.',
    }]),
  });
  await handleMessage(d, 's1', msg('cek INV-001'));
  assert.equal((sendCalls[0].env as { text: string }).text, 'Sorry, could not read that.');
  assert.ok(warns.some((w) => w.includes('empty reply')));
});

test('an empty reply with an empty error template still sends something', async () => {
  const { d, sendCalls } = makeDeps({ body: JSON.stringify({ other: 1 }) });
  d.cfg = cfgWith({
    actions: JSON.stringify([{
      id: 'gone', match: { type: 'prefix', value: 'cek ' },
      request: { method: 'GET', path: '/o/{{args.0}}' },
      replyTemplate: '{{response.missing}}',
      errorTemplate: '{{response.alsoMissing}}',
    }]),
  });
  await handleMessage(d, 's1', msg('cek INV-001'));
  assert.ok((sendCalls[0].env as { text: string }).text.trim().length > 0);
});

// Regression: phoneFromJid originally denylisted only '@lid'. A group, channel or broadcast JID also
// has a numeric local part, so those were emitted as if they were phone numbers — the exact failure the
// helper exists to prevent, and worse than before the helper existed (the field used to be empty).
test('a non-user JID never yields a phone number', async () => {
  const cases: Array<[string, string]> = [
    ['6281234567890@c.us', '6281234567890'],
    ['6281234567890@s.whatsapp.net', '6281234567890'],
    ['628123:12@s.whatsapp.net', '628123'],          // multi-device suffix stripped
    ['118367890123478@lid', ''],                      // privacy id
    ['120363144038483540@g.us', ''],                  // group
    ['120363144038483540@newsletter', ''],            // channel
    ['status@broadcast', ''],
    ['nonsense', ''],
  ];
  for (const [from, want] of cases) {
    const { d, sendCalls } = makeDeps({ body: JSON.stringify({ ok: 1 }) });
    d.cfg = cfgWith({
      actions: JSON.stringify([{
        id: 'me', match: { type: 'prefix', value: 'me' },
        request: { method: 'GET', path: '/c/x' }, replyTemplate: 'p=[{{sender.phone}}]',
      }]),
    });
    await handleMessage(d, 's1', { ...msg('me'), from, author: undefined } as IncomingMessage);
    assert.equal((sendCalls[0].env as { text: string }).text, `p=[${want}]`, `for ${from}`);
  }
});

// ── Late delivery (0.2.10) ──────────────────────────────────────────────────────────────────────────
// From OpenWA 0.23.6 a Baileys session delivers, after it reconnects, what WhatsApp queued while it was
// disconnected, each message with its original send time. A POST is a write; running one the contact
// sent long ago is worse than asking again. A GET only reads, so a late lookup still runs.

const NOW = 1_800_000_000_000; // ms
const LATE = 'This command arrived late and was not run. Please send it again if you still need it.';
const secsAgo = (s: number) => NOW / 1000 - s;

function postDeps(o: Opts = {}) {
  const r = makeDeps({ body: JSON.stringify({ id: 'T-1', status: 'shipped' }), now: () => NOW, ...o });
  r.d.cfg = cfgWith({
    actions: JSON.stringify([{
      id: 'create', match: { type: 'prefix', value: 'buat ' },
      request: { method: 'POST', path: '/tickets', bodyTemplate: '{"d":"{{args.0}}"}' },
      replyTemplate: 'Ticket {{response.id}}',
    }, {
      id: 'check', match: { type: 'prefix', value: 'cek ' },
      request: { method: 'GET', path: '/orders/{{args.0}}' },
      replyTemplate: 'Status: {{response.status}}',
    }]),
  });
  const fetched: string[] = [];
  const inner = r.d.fetch;
  r.d.fetch = async (url, init) => { fetched.push(`${init?.method} ${url}`); return inner(url, init); };
  return { ...r, fetched };
}
const at = (body: string, ts: number, id = 'm1') => ({ ...msg(body, id), timestamp: ts }) as IncomingMessage;

test('a POST older than five minutes is not run; the contact is asked to send it again, once', async () => {
  const { d, sendCalls, fetched, warns } = postDeps();
  await handleMessage(d, 's1', at('buat X', secsAgo(301)));
  assert.deepEqual(fetched, [], 'the backend write must not fire');
  assert.match(warns.join('\n'), /'create' not run, the command arrived late/, 'a fast gateway clock shows in the log');
  assert.deepEqual(sendCalls.map((c) => c.env), [
    { sessionId: 's1', chatId: 'c1', type: 'text', text: LATE, replyTo: 'm1' },
  ]);
  assert.equal(await hasSeen(d.storage, 's1', 'm1'), true, 'marked after the notice is sent');
  await handleMessage(d, 's1', at('buat X', secsAgo(400))); // redelivery of the same id
  assert.equal(sendCalls.length, 1, 'a redelivery repeats neither the notice nor the request');
  assert.deepEqual(fetched, []);
});

test('a late GET still runs: a lookup returns current data', async () => {
  const { d, sendCalls, fetched } = postDeps();
  await handleMessage(d, 's1', at('cek INV-1', secsAgo(3600)));
  assert.deepEqual(fetched, ['GET https://api.example.com/orders/INV-1']);
  assert.equal((sendCalls[0].env as { text: string }).text, 'Status: shipped');
});

test('a POST inside the window, or without a usable timestamp, still runs', async () => {
  for (const ts of [secsAgo(300), secsAgo(0), NOW / 1000 + 120, 0, -5, NaN, Infinity, undefined]) {
    const { d, sendCalls, fetched } = postDeps();
    await handleMessage(d, 's1', at('buat X', ts as number));
    assert.equal(fetched.length, 1, `timestamp ${ts} must count as fresh`);
    assert.equal((sendCalls[0].env as { text: string }).text, 'Ticket T-1', `timestamp ${ts}`);
  }
});

test('a refused late POST does not take the chat\'s cooldown slot', async () => {
  const { d, sendCalls, fetched } = postDeps();
  await handleMessage(d, 's1', at('buat X', secsAgo(600), 'm1')); // queued during the outage
  await handleMessage(d, 's1', at('cek INV-1', secsAgo(1), 'm2')); // sent right after reconnect
  assert.deepEqual(sendCalls.map((c) => (c.env as { text: string }).text), [LATE, 'Status: shipped']);
  assert.deepEqual(fetched, ['GET https://api.example.com/orders/INV-1']);
});

test('a late notice that fails to send stays un-marked, and its redelivery never runs the request', async () => {
  let attempts = 0;
  const { d, sendCalls, fetched } = postDeps();
  const send = d.conversations.send;
  d.conversations = { send: async (env) => { if (++attempts === 1) throw new Error('transient'); return send(env); } };
  await assert.rejects(handleMessage(d, 's1', at('buat X', secsAgo(600))), /transient/);
  assert.deepEqual(fetched, [], 'the request must not fire before the notice');
  assert.equal(await hasSeen(d.storage, 's1', 'm1'), false, 'un-marked, so a redelivery retries the notice');
  await handleMessage(d, 's1', at('buat X', secsAgo(700)));
  assert.equal((sendCalls[0].env as { text: string }).text, LATE);
  assert.equal(await hasSeen(d.storage, 's1', 'm1'), true);
  assert.deepEqual(fetched, [], 'the request never fires on either attempt');
});

test('a failed POST reply retries its persisted text without repeating the write or waiting for cooldown', async () => {
  const { d, fetched, sendCalls } = postDeps();
  const send = d.conversations.send;
  d.conversations.send = async () => { throw new Error('WA offline'); };
  await assert.rejects(handleMessage(d, 's1', msg('buat X')), /WA offline/);
  assert.equal(await hasSeen(d.storage, 's1', 'm1'), false);
  await handleMessage({ ...d, cooldown: new Map(), conversations: { send } }, 's1', msg('buat X'));
  assert.equal(fetched.length, 1);
  assert.deepEqual(sendCalls.map(c => (c.env as { text: string }).text), ['Ticket T-1']);
  assert.equal(await hasSeen(d.storage, 's1', 'm1'), true);
});

test('concurrent copies of a command run only one POST with cooldown disabled', async () => {
  const { d, fetched, sendCalls } = postDeps();
  d.cfg.cooldownSeconds = 0;
  await Promise.all([handleMessage(d, 's1', msg('buat X')), handleMessage(d, 's1', msg('buat X'))]);
  assert.equal(fetched.length, 1);
  assert.equal(sendCalls.length, 1);
});

test('POST intent storage failure prevents the backend write', async () => {
  const { d, fetched, sendCalls, errors } = postDeps();
  d.storage.set = async () => { throw new Error('quota'); };
  await handleMessage(d, 's1', msg('buat X'));
  assert.deepEqual(fetched, []);
  assert.deepEqual(sendCalls, []);
  assert.ok(errors.length > 0);
});

test('an unrecorded POST response leaves an unknown intent that cannot repeat the backend write', async () => {
  const { d, fetched, sendCalls, errors } = postDeps();
  const set = d.storage.set;
  let writes = 0;
  d.storage.set = async (key, value) => {
    if (key.startsWith('dedupb:') && ++writes > 1) throw new Error('quota');
    return set(key, value);
  };
  await handleMessage(d, 's1', msg('buat X'));
  await handleMessage({ ...d, cooldown: new Map() }, 's1', msg('buat X'));
  assert.equal(fetched.length, 1);
  assert.ok(sendCalls.length > 0);
  assert.ok(sendCalls.every(c => /could not be confirmed/.test((c.env as { text: string }).text)));
  assert.ok(errors.length > 0);
});

test('a POST timeout is reported as uncertain and never rerun on redelivery', async () => {
  const { d, fetched, sendCalls } = postDeps({ reject: true });
  d.cfg.cooldownSeconds = 0;
  await handleMessage(d, 's1', msg('buat X'));
  await handleMessage(d, 's1', msg('buat X'));
  assert.equal(fetched.length, 1);
  assert.match((sendCalls[0].env as { text: string }).text, /could not be confirmed/);
});

test('stored POST replies cannot cross backend, credential, action or chat changes', async () => {
  for (const change of ['baseUrl', 'authToken', 'action', 'chatId']) {
    const { d, fetched, sendCalls } = postDeps();
    const send = d.conversations.send;
    d.conversations.send = async () => { throw new Error('WA offline'); };
    await assert.rejects(handleMessage(d, 's1', msg('buat X')), /WA offline/);
    const cfg = structuredClone(d.cfg);
    if (change === 'baseUrl') cfg.baseUrl = 'https://new.example.com';
    if (change === 'authToken') { cfg.authType = 'bearer'; cfg.authToken = 'new-private-token'; }
    if (change === 'action') cfg.actions[0].request.path = '/new-tickets';
    const incoming = { ...msg('buat X'), chatId: change === 'chatId' ? 'other-chat' : 'c1' };
    await handleMessage({ ...d, cfg, cooldown: new Map(), conversations: { send } }, 's1', incoming);
    assert.equal(fetched.length, 1, change);
    assert.match((sendCalls[0].env as { text: string }).text, /could not be confirmed/, change);
    assert.ok(!JSON.stringify([...((d.storage as ReturnType<typeof fakeStore>).m).values()]).includes('new-private-token'));
  }
});

test('a failed GET reply still refreshes the lookup on redelivery', async () => {
  const { d, fetched, sendCalls } = postDeps();
  d.cfg.cooldownSeconds = 0;
  const send = d.conversations.send;
  d.conversations.send = async () => { throw new Error('WA offline'); };
  await assert.rejects(handleMessage(d, 's1', msg('cek X')), /WA offline/);
  d.conversations.send = send;
  await handleMessage(d, 's1', msg('cek X'));
  assert.equal(fetched.length, 2);
  assert.equal(sendCalls.length, 1);
});

test('a completed POST waiting for delivery survives another marker in the same bucket', async () => {
  const { d, fetched, sendCalls } = postDeps();
  d.cfg.cooldownSeconds = 0;
  const send = d.conversations.send;
  d.conversations.send = async () => { throw new Error('WA offline'); };
  await assert.rejects(handleMessage(d, 's1', msg('buat X')), /WA offline/);
  let partner = '';
  for (let i = 0; !partner; i++) if (shardOf(`s1:p${i}`) === shardOf('s1:m1')) partner = `p${i}`;
  d.conversations.send = send;
  await handleMessage(d, 's1', msg('cek X', partner));
  await handleMessage(d, 's1', msg('buat X'));
  assert.equal(fetched.filter(f => f.startsWith('POST')).length, 1);
  assert.equal(sendCalls.length, 2);
});

test('expired pending replies are not replayed and legacy POST markers are still honored', async () => {
  const { d, fetched, sendCalls } = postDeps();
  const send = d.conversations.send;
  d.conversations.send = async () => { throw new Error('WA offline'); };
  await assert.rejects(handleMessage(d, 's1', msg('buat X')), /WA offline/);
  d.conversations.send = send;
  d.now = () => NOW + DEDUP_TTL_MS + 1;
  await handleMessage(d, 's1', at('buat X', NOW / 1000));
  assert.equal(fetched.length, 1);
  assert.equal((sendCalls[0].env as { text: string }).text, LATE);
  await d.storage.set('dedup:s1:legacy', { t: NOW });
  await handleMessage(d, 's1', msg('buat X', 'legacy'));
  assert.equal(fetched.length, 1);
  assert.equal(sendCalls.length, 1);
});

test('failure to mark a delivered POST retains its completed reply for redelivery', async () => {
  const { d, fetched, sendCalls } = postDeps();
  const set = d.storage.set;
  let writes = 0;
  d.storage.set = async (key, value) => {
    if (key.startsWith('dedupb:') && ++writes === 3) throw new Error('quota');
    return set(key, value);
  };
  await handleMessage(d, 's1', msg('buat X'));
  assert.equal(await hasSeen(d.storage, 's1', 'm1'), false);
  await handleMessage(d, 's1', msg('buat X'));
  assert.equal(fetched.length, 1);
  assert.deepEqual(sendCalls.map(c => (c.env as { text: string }).text), ['Ticket T-1', 'Ticket T-1']);
});

test('a completion read failure after the marker check still prevents POST dispatch', async () => {
  const { d, fetched, sendCalls, warns } = postDeps();
  const get = d.storage.get;
  let reads = 0;
  d.storage.get = async <T>(key: string): Promise<T | null> => {
    if (++reads === 3) throw new Error('storage unavailable');
    return get<T>(key);
  };
  await handleMessage(d, 's1', msg('buat X'));
  assert.deepEqual(fetched, []);
  assert.deepEqual(sendCalls, []);
  assert.ok(warns.some(w => w.includes('dedup read failed')));
});

test('one stalled POST does not block the same message ID in another session', async () => {
  const { d, sendCalls } = postDeps();
  let started!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const fetch = d.fetch;
  let calls = 0;
  d.fetch = async (url, init) => {
    if (++calls === 1) { started(); await gate; }
    return fetch(url, init);
  };
  const first = handleMessage(d, 's1', msg('buat X'));
  await waiting;
  try {
    await handleMessage(d, 's2', msg('buat X'));
    assert.equal(sendCalls.length, 1);
    assert.equal((sendCalls[0].env as { sessionId: string }).sessionId, 's2');
  } finally {
    release();
    await first;
  }
  assert.equal(calls, 2);
});

test('pending POST replies use bounded bucket files and expire together on bucket writes', async () => {
  const { d } = postDeps();
  d.cfg.cooldownSeconds = 0;
  d.conversations.send = async () => { throw new Error('WA offline'); };
  for (let i = 0; i < 300; i++) await assert.rejects(handleMessage(d, 's1', msg('buat X', `pending${i}`)), /WA offline/);
  const keys = await d.storage.list();
  assert.ok(keys.length <= DEDUP_SHARDS + 1);
  assert.ok(keys.every(k => k.startsWith('dedupb:') || k === 'dedup:__prune__'));
  d.now = () => NOW + DEDUP_TTL_MS + 1;
  let partner = '';
  for (let i = 0; !partner; i++) if (shardOf(`s1:p${i}`) === shardOf('s1:pending0')) partner = `p${i}`;
  d.conversations.send = async () => {};
  await handleMessage(d, 's1', msg('buat X', partner));
  const bucket = await d.storage.get<Record<string, unknown>>(`dedupb:s${shardOf('s1:pending0')}`);
  assert.ok(!Object.hasOwn(bucket!, 's1:pending0'));
  assert.ok(Object.hasOwn(bucket!, `s1:${partner}`));
});

test('forwarded messages and shared locations never trigger an action or claim the message', async () => {
  const { d, fetched, sendCalls } = postDeps();
  await handleMessage(d, 's1', { ...msg('buat X', 'fwd-1'), isForwarded: true });
  await handleMessage(d, 's1', { ...msg('buat X', 'loc-1'), type: 'location' });
  assert.deepEqual(fetched, []);
  assert.deepEqual(sendCalls, []);

  let handler!: (h: unknown) => Promise<{ continue: boolean }>;
  const plugin = new HttpAction();
  const ctx = {
    config: {
      baseUrl: 'https://api.example.com',
      actions: JSON.stringify(d.cfg.actions),
    },
    logger: { log() {}, debug() {}, warn() {}, error() {} },
    registerHook: (_e: string, h: (x: unknown) => Promise<{ continue: boolean }>) => { handler = h; },
    net: { fetch: d.fetch },
    conversations: d.conversations,
    storage: d.storage,
  };
  await plugin.onEnable(ctx as never);

  const fwdRes = await handler({
    source: 'Engine',
    sessionId: 's1',
    data: { ...msg('buat X', 'fwd-2'), isForwarded: true },
  });
  const locRes = await handler({
    source: 'Engine',
    sessionId: 's1',
    data: { ...msg('buat X', 'loc-2'), type: 'location' },
  });
  assert.deepEqual(fwdRes, { continue: true });
  assert.deepEqual(locRes, { continue: true });
  assert.deepEqual(fetched, []);
});

test('a pre-flight POST template/body error sends errorTemplate without saving an uncertain POST intent', async () => {
  const { d, fetched, sendCalls } = postDeps();
  d.cfg = cfgWith({
    actions: JSON.stringify([{
      id: 'create',
      match: { type: 'prefix', value: 'buat ' },
      request: { method: 'POST', path: '/tickets', headers: { 'X-Note': '{{message.id}}' }, bodyTemplate: '{"d":"{{args.0}}"}' },
      replyTemplate: 'Ticket {{response.id}}',
      errorTemplate: 'Bad command input.',
    }]),
  });
  await handleMessage(d, 's1', msg('buat X', 'bad\nid'));
  assert.deepEqual(fetched, [], 'fetch must never run when request building fails locally');
  assert.equal((sendCalls[0].env as { text: string }).text, 'Bad command input.');
  const keys = await d.storage.list('dedupb:');
  for (const k of keys) {
    const b = await d.storage.get<Record<string, unknown>>(k);
    for (const v of Object.values(b ?? {})) {
      assert.equal(typeof v, 'number', 'must mark seen as a plain timestamp, not an uncertain PostCompletion');
    }
  }
});

test('a POST accepted with HTTP 2xx whose reply cannot be shown records completion and asks the contact to confirm before retrying', async () => {
  const notice = /could not be confirmed\. Please contact the operator before trying again\./;
  const { d, fetched, sendCalls } = postDeps({ ok: true, status: 200, body: 'not-json' });
  d.cfg.cooldownSeconds = 0;
  d.cfg.actions[0].errorTemplate = 'Service unavailable, please try again later.';
  const realSend = d.conversations.send;
  let failFirstSend = true;
  d.conversations.send = async (env) => {
    if (failFirstSend) {
      failFirstSend = false;
      throw new Error('WA offline');
    }
    return realSend(env);
  };
  await assert.rejects(handleMessage(d, 's1', msg('buat X', 'm-nonjson')), /WA offline/);
  await handleMessage(d, 's1', msg('buat X', 'm-nonjson'));
  assert.equal(fetched.length, 1, 'completed HTTP 200 POST must not re-fire on redelivery');
  assert.match((sendCalls[0].env as { text: string }).text, notice, 'a write that happened must not invite a retry');

  const tpl = postDeps({ ok: true, status: 201, body: JSON.stringify({ id: 'T-9' }) });
  tpl.d.cfg.actions[0].replyTemplate = '{{response.__proto__.x}}';
  tpl.d.cfg.actions[0].errorTemplate = 'Template failed.';
  await handleMessage(tpl.d, 's1', msg('buat X', 'm-tpl'));
  assert.equal(tpl.fetched.length, 1);
  assert.match((tpl.sendCalls[0].env as { text: string }).text, notice);

  // A non-2xx answer is the upstream refusing the write, so errorTemplate stays the right reply.
  const refused = postDeps({ ok: false, status: 500, body: 'x'.repeat(300 * 1024) });
  refused.d.cfg.actions[0].errorTemplate = 'Upstream refused.';
  await handleMessage(refused.d, 's1', msg('buat X', 'm-500'));
  assert.equal((refused.sendCalls[0].env as { text: string }).text, 'Upstream refused.');

  // Empty template render on a completed 2xx POST reports confirm-first notice rather than error fallback.
  const empty201 = postDeps({ ok: true, status: 201, body: '{}' });
  empty201.d.cfg.actions[0].replyTemplate = '{{response.missing}}';
  await handleMessage(empty201.d, 's1', msg('buat X', 'm-empty-post'));
  assert.match((empty201.sendCalls[0].env as { text: string }).text, notice);
});

test('an HD dual-upload copy (hdCopyOf) never triggers or claims an action', async () => {
  let handler: HookHandler | undefined;
  const ctx = makeCtx({ registerHook: (_e, h) => { handler = h; } });
  await new HttpAction().onEnable(ctx as never);
  const hdMsg: IncomingMessage = { ...msg('/stock ABC', 'm1-hd', 'image'), hdCopyOf: 'm1' };
  const hookOut = await handler!({
    event: 'message:received', source: 'Engine', sessionId: 's1', timestamp: new Date(), data: hdMsg,
  });
  assert.equal(hookOut.continue, true);

  let fetched = 0;
  const { d, sendCalls } = makeDeps({ body: JSON.stringify({ status: 'shipped' }) });
  const baseFetch = d.fetch;
  d.fetch = async (url, init) => { fetched++; return baseFetch(url, init); };
  await handleMessage(d, 's1', { ...msg('cek INV-001', 'm2-hd', 'image'), hdCopyOf: 'm2' });
  assert.equal(fetched, 0);
  assert.equal(sendCalls.length, 0);

  // Guard rail: a standard captioned image without hdCopyOf still triggers both hook and handleMessage.
  const stdHook = await handler!({
    event: 'message:received', source: 'Engine', sessionId: 's1', timestamp: new Date(), data: msg('/stock ABC', 'm1', 'image'),
  });
  assert.equal(stdHook.continue, false);
  await handleMessage(d, 's1', msg('cek INV-001', 'm2', 'image'));
  assert.equal(fetched, 1);
  assert.equal(sendCalls.length, 1);
});

test('enabling the plugin expires old dedup records without waiting for a command', async () => {
  const ctx = makeCtx();
  const id = 'sess:old-msg';
  await ctx.storage.set(`dedupb:s${shardOf(id)}`, { [id]: Date.now() - DEDUP_TTL_MS - 60_000 });
  const plugin = new HttpAction();
  await plugin.onEnable(ctx as never);
  for (let i = 0; i < 10; i++) await new Promise((res) => setImmediate(res));
  assert.equal(await hasSeen(ctx.storage, 'sess', 'old-msg'), false);
  await plugin.onDisable();
});

test('a prune run by a command does not push the timed sweep out by an extra hour', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((res) => setImmediate(res)); };
  const ctx = makeCtx();
  await ctx.storage.set('dedup:__prune__', { t: Date.now() - PRUNE_INTERVAL_MS + 60_000 });
  const plugin = new HttpAction();
  await plugin.onEnable(ctx as never); // swept 59 minutes ago: throttled
  await settle();
  t.mock.timers.tick(60_000);
  // A command arriving now runs the prune on the hook path, an hour after the last one.
  await prune(ctx.storage, Date.now(), DEDUP_TTL_MS, PRUNE_INTERVAL_MS);
  const id = 'sess:old-msg';
  await ctx.storage.set(`dedupb:s${shardOf(id)}`, { [id]: Date.now() - DEDUP_TTL_MS - 60_000 });
  for (let minute = 1; minute < 70; minute++) {
    t.mock.timers.tick(60_000);
    await settle();
  }
  assert.equal(await hasSeen(ctx.storage, 'sess', 'old-msg'), false, 'swept within 70 minutes of the last prune');
  await plugin.onDisable();
});

test('authorless group message is ignored so group JID never leaks into sender.id', async () => {
  let fetched = 0;
  const { d, sendCalls } = makeDeps({ body: '{"ok":true}' });
  d.cfg = cfgWith({
    respondInGroups: true,
    actions: JSON.stringify([{
      id: 'me', match: { type: 'prefix', value: 'me' },
      request: { method: 'GET', path: '/users/{{sender.id}}' },
      replyTemplate: '{{sender.id}}',
    }]),
  });
  d.fetch = async () => {
    fetched++;
    return { ok: true, status: 200, statusText: 'OK', headers: {}, body: '{"ok":true}' };
  };
  await handleMessage(d, 's1', { ...msg('me', 'm-grp'), isGroup: true, chatId: '123@g.us', from: '123@g.us', author: undefined });
  assert.equal(fetched, 0);
  assert.equal(sendCalls.length, 0);
});

test('POST rejected pre-flight by host concurrency or allowlist clears intent and sends error fallback', async () => {
  const { d, sendCalls } = postDeps();
  d.fetch = async () => {
    throw new Error('too many concurrent net.fetch calls for plugin http-action (max 8); retry shortly');
  };
  await handleMessage(d, 's1', at('buat X', secsAgo(1), 'm-preflight'));
  assert.equal(sendCalls.length, 1);
  assert.equal((sendCalls[0].env as { text: string }).text, 'Service is temporarily unavailable. Please try again later.');

  // If reply send fails on pre-flight rejection, the cleared intent lets a redelivery retry the POST cleanly.
  let attempts = 0;
  const { d: d2, sendCalls: sends2 } = postDeps();
  d2.fetch = async () => {
    if (++attempts === 1) throw new Error('Plugin http-action may not fetch https://api.example.com/tickets');
    return { ok: true, status: 200, statusText: 'OK', headers: {}, body: JSON.stringify({ id: 'T-99' }) };
  };
  const realSend = d2.conversations.send;
  d2.conversations = {
    send: async (env) => {
      if (attempts === 1) throw new Error('Session is not connected. The WhatsApp client is not ready.');
      return realSend(env);
    },
  };
  await assert.rejects(handleMessage(d2, 's1', at('buat X', secsAgo(1), 'm-retry')), /not connected/);
  await handleMessage(d2, 's1', at('buat X', secsAgo(1), 'm-retry'));
  assert.equal(attempts, 2);
  assert.equal((sends2[0].env as { text: string }).text, 'Ticket T-99');
});

// ── Replies the gateway refused, and runs it cut off ────────────────────────────────────────────────
// WhatsApp does not deliver a command again because the reply to it failed. The contact hears nothing, sends
// the command again, and the backend writes twice.

const QUIET = 'Sends are paused during quiet hours (22:00-7:00 Asia/Jakarta)';
const OFFLINE = 'Session is not connected. The WhatsApp client is not ready.';
const UNKNOWN = 'The result of this command could not be confirmed. Please contact the operator before trying again.';
const TEN_MINUTES = 10 * 60_000;
type Sent = { sessionId: string; chatId: string; text: string; replyTo?: string };

// The whole plugin on a fake gateway. `refuse` gives the gateway's error text for a send, or nothing when WhatsApp took it.
async function runPlugin(refuse: (env: Sent) => string | undefined | Promise<string>, storage = fakeStore()) {
  const hooks = new Map<string, HookHandler>();
  const tried: Sent[] = [];
  const sent: Sent[] = [];
  const posts: string[] = [];
  const plugin = new HttpAction();
  await plugin.onEnable({
    config: {
      baseUrl: 'https://api.example.com', cooldownSeconds: 0,
      actions: JSON.stringify([{
        id: 'create', match: { type: 'prefix', value: 'buat ' },
        request: { method: 'POST', path: '/tickets', bodyTemplate: '{"d":"{{args.0}}"}' },
        replyTemplate: 'Ticket {{response.id}}',
      }]),
    },
    logger: { log() {}, debug() {}, warn() {}, error() {} },
    storage,
    net: {
      fetch: async (url: string) => {
        posts.push(url);
        return { ok: true, status: 200, statusText: 'OK', headers: {}, body: `{"id":"T-${posts.length}"}` };
      },
    },
    conversations: {
      send: async (env: Sent) => {
        tried.push(env);
        const why = await refuse(env);
        if (why) throw new Error(why);
        sent.push(env);
      },
    },
    registerHook: (event: string, handler: HookHandler) => void hooks.set(event, handler),
  } as never);
  const settle = async () => { for (let i = 0; i < 60; i++) await new Promise((res) => setImmediate(res)); };
  const fire = async (event: string, data: unknown) => {
    await hooks.get(event)?.({ event, source: 'Engine', sessionId: 's1', timestamp: new Date(), data } as never);
    await settle();
  };
  return { plugin, storage, tried, sent, posts, settle, command: (m: IncomingMessage) => fire('message:received', m), ready: () => fire('session:ready', {}) };
}

test('a POST reply refused in quiet hours goes out once when they are over', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: NOW });
  let quiet = true;
  const p = await runPlugin(() => (quiet ? QUIET : undefined));
  const tick = async () => { t.mock.timers.tick(TEN_MINUTES); await p.settle(); };
  await p.command(msg('buat X'));
  await tick();
  assert.equal(p.sent.length, 0, 'nothing while the gateway refuses');
  quiet = false;
  await tick();
  assert.deepEqual(p.sent.map((s) => [s.sessionId, s.chatId, s.text, s.replyTo]), [['s1', 'c1', 'Ticket T-1', 'm1']]);
  await tick();
  await p.command(msg('buat X')); // the same message, delivered again
  assert.equal(p.sent.length, 1, 'told once');
  assert.equal(p.posts.length, 1, 'written once');
  await p.plugin.onDisable();
});

test('a refused late notice goes out later as well', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: NOW });
  let quiet = true;
  const p = await runPlugin(() => (quiet ? QUIET : undefined));
  await p.command(at('buat X', secsAgo(600)));
  quiet = false;
  t.mock.timers.tick(TEN_MINUTES);
  await p.settle();
  assert.deepEqual(p.sent.map((s) => s.text), [LATE]);
  assert.deepEqual(p.posts, []);
  await p.plugin.onDisable();
});

test('a POST the gateway stopped in the middle of is reported as unconfirmed, once', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: NOW });
  const storage = fakeStore();
  const record = (id: string, ageMs: number) =>
    storage.set(`dedupb:s${shardOf(`s1:${id}`)}`, { [`s1:${id}`]: { t: NOW - ageMs, fingerprint: 'f', chatId: `chat-${id}` } });
  await record('cut', 60_000);
  await record('running', -TEN_MINUTES + 60_000); // starts just before the tick below
  await record('expired', DEDUP_TTL_MS);
  const p = await runPlugin(() => undefined, storage);
  await p.ready();
  assert.equal(p.sent.length, 0, 'a request sent a minute ago may still be running');
  t.mock.timers.tick(TEN_MINUTES);
  await p.settle();
  assert.deepEqual(p.sent.map((s) => [s.chatId, s.text, s.replyTo]), [['chat-cut', UNKNOWN, 'cut']]);
  await p.command({ ...msg('buat X', 'cut'), chatId: 'chat-cut' });
  assert.equal(p.sent.length, 1, 'told once');
  assert.deepEqual(p.posts, [], 'the write is not repeated');
  await p.plugin.onDisable();
});

test('a saved reply waits for a disconnected session and goes out as soon as it is ready', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: NOW });
  let offline = true;
  const p = await runPlugin(() => (offline ? OFFLINE : undefined));
  await p.command(msg('buat X'));
  for (let i = 0; i < 6; i++) { t.mock.timers.tick(TEN_MINUTES); await p.settle(); }
  assert.ok(p.tried.length <= 2, `the gateway stores a failed message for every try, and saw ${p.tried.length}`);
  offline = false;
  await p.ready();
  assert.deepEqual(p.sent.map((s) => s.text), ['Ticket T-1']);
  await p.plugin.onDisable();
});

test('a saved reply that the replaced connection refuses after the session is ready again goes out on the new one', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: NOW });
  let why: string | undefined | Promise<string> = QUIET;
  const p = await runPlugin(() => why);
  await p.command(msg('buat X'));
  let refuse!: (text: string) => void;
  why = new Promise((resolve) => { refuse = resolve; });
  t.mock.timers.tick(TEN_MINUTES);
  await p.settle();
  why = undefined;
  await p.ready();
  refuse(OFFLINE);
  await p.settle();
  assert.deepEqual(p.sent.map((s) => s.text), ['Ticket T-1']);
  await p.plugin.onDisable();
});

test('saved replies go out in the order of their commands', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: NOW });
  let quiet = true;
  const storage = fakeStore();
  const { list } = storage;
  storage.list = async (prefix) => (await list(prefix)).sort(); // the host lists by key, not by age
  const p = await runPlugin(() => (quiet ? QUIET : undefined), storage);
  for (let i = 1; i <= 6; i++) {
    await p.command(msg('buat X', `m${i}`));
    t.mock.timers.tick(1);
  }
  quiet = false;
  t.mock.timers.tick(TEN_MINUTES);
  await p.settle();
  assert.deepEqual(p.sent.map((s) => s.replyTo), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);
  await p.plugin.onDisable();
});

test('a saved reply that may have gone out, or has nobody to go to, is not sent again', async (t) => {
  for (const [i, final] of [
    'Send did not complete: the message may or may not have been sent',
    'WhatsApp reports recipient 6281234567890@s.whatsapp.net is not registered',
    'Recipient 6281234567890@s.whatsapp.net is not a valid WhatsApp id',
    '6281234567890@s.whatsapp.net names no WhatsApp account: write the number starting with its country code',
  ].entries()) {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: NOW });
    let why = QUIET;
    const p = await runPlugin(() => why);
    await p.command(msg('buat X'));
    why = final;
    for (let round = 0; round < 3; round++) { t.mock.timers.tick(TEN_MINUTES); await p.settle(); }
    assert.equal(p.tried.length, 2, `case ${i}: the reply in the night and one more try`);
    await p.plugin.onDisable();
    t.mock.timers.reset();
  }
});

test('a reply refused for its own chat does not hold up the others', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: NOW });
  let quiet = true;
  const refusals = [
    'Message sending blocked by plugin',
    'A message:sending handler left the send without its text',
    'Outbound message blocked: plugin hook payload exceeds maximum nesting depth',
  ];
  const p = await runPlugin((env) => (quiet ? QUIET : refusals.find((why) => why === env.chatId)));
  for (let i = 0; i < 8; i++) await p.command({ ...msg('buat X', `m${i}`), chatId: i % 2 ? refusals[(i - 1) / 2] ?? 'c7' : `c${i}` });
  const before = p.tried.length;
  t.mock.timers.tick(TEN_MINUTES);
  await p.settle();
  assert.equal(p.tried.length - before, 1, 'one try is enough to learn that the session is paused');
  quiet = false;
  t.mock.timers.tick(TEN_MINUTES);
  await p.settle();
  assert.deepEqual(p.sent.map((s) => s.chatId).sort(), ['c0', 'c2', 'c4', 'c6', 'c7']);
  await p.plugin.onDisable();
});

test('a storage that takes no more writes does not make a saved reply repeat', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: NOW });
  let quiet = true;
  const p = await runPlugin(() => (quiet ? QUIET : undefined));
  await p.command(msg('buat X'));
  quiet = false;
  p.storage.set = async () => { throw new Error('Plugin storage quota exceeded'); };
  for (let i = 0; i < 4; i++) { t.mock.timers.tick(TEN_MINUTES); await p.settle(); }
  assert.deepEqual(p.sent.map((s) => s.text), ['Ticket T-1']);
  await p.plugin.onDisable();
});

test('the reply to a command that was deleted meanwhile goes out without the quote', async () => {
  const gone = (env: { replyTo?: string }) => {
    if (env.replyTo) throw new Error(`Message ${env.replyTo} not found`);
  };
  for (const [body, ts, want] of [['buat X', secsAgo(1), 'Ticket T-1'], ['buat X', secsAgo(600), LATE], ['cek X', secsAgo(1), 'Status: shipped']] as const) {
    const { d, sendCalls } = postDeps();
    const send = d.conversations.send;
    d.conversations = { send: async (env) => { gone(env); return send(env); } };
    await handleMessage(d, 's1', at(body, ts, 'false_628990000002@c.us_3EB0AAAA'));
    assert.deepEqual(sendCalls.map((c) => c.env), [{ sessionId: 's1', chatId: 'c1', type: 'text', text: want }]);
  }
});

test('a POST a proxy answers for a silent backend is reported as unconfirmed, not as try again', async () => {
  for (const [status, body, want] of [
    [502, '<html>Bad Gateway</html>', UNKNOWN], [504, '', UNKNOWN], [520, '{}', UNKNOWN], [524, '{}', UNKNOWN],
    [502, 'x'.repeat(300 * 1024), UNKNOWN],
    [500, '{}', 'Try again later.'], [503, '{}', 'Try again later.'], // the backend itself refused the write
  ] as const) {
    const { d, sendCalls } = postDeps({ ok: false, status, body });
    d.cfg.actions[0].errorTemplate = 'Try again later.';
    d.cfg.actions[1].errorTemplate = 'Try again later.';
    d.cfg.cooldownSeconds = 0;
    await handleMessage(d, 's1', msg('buat X', 'm-post'));
    await handleMessage(d, 's1', msg('cek X', 'm-get'));
    assert.deepEqual(sendCalls.map((c) => (c.env as { text: string }).text), [want, 'Try again later.'], `HTTP ${status}`);
  }
});

test('a POST that certainly never left the gateway invites another try', async () => {
  const again = 'Service is temporarily unavailable. Please try again later.';
  for (const [why, want] of [
    ['Timed out resolving host: api.example.com', again],
    ['Could not resolve host: api.example.com (EAI_AGAIN)', again],
    ['Blocked internal address: 10.0.0.5', again],
    ['Host api.example.com resolves to a blocked internal address: 10.0.0.5', again],
    ['Blocked URL scheme: http:', again],
    ['Invalid URL: https://api.example.com/tickets', again],
    ['Headers.append: "X Customer" is an invalid header name.', again],
    // these can follow a request that arrived
    ['fetch failed', UNKNOWN],
    ['The operation was aborted due to timeout', UNKNOWN],
    ['Refusing to follow redirect from https://api.example.com/tickets', UNKNOWN],
  ]) {
    const { d, sendCalls } = postDeps();
    d.fetch = async () => { throw new Error(why); };
    await handleMessage(d, 's1', msg('buat X'));
    assert.deepEqual(sendCalls.map((c) => (c.env as { text: string }).text), [want], why);
  }
});

test('the log names the backend of a failed request, not its path, its query or a full number', async () => {
  const { d, errors } = postDeps();
  d.fetch = async () => { throw new Error('Refusing to follow redirect from https://api.example.com/customers/628990000002/orders?api_key=SECRET'); };
  d.conversations = { send: async () => { throw new Error('WhatsApp reports recipient 628990000002@s.whatsapp.net is not registered'); } };
  await handleMessage(d, 's1', msg('buat X')).catch(() => {});
  assert.match(JSON.stringify(errors), /redirect from https:\/\/api\.example\.com\/\.\.\./);
  assert.doesNotMatch(JSON.stringify(errors), /SECRET|628990000002/);
});

test('the file name of a document is not a command', async () => {
  // WhatsApp Web gives a document sent without a caption its file name as the body.
  const file = { ...msg('buat laporan.pdf', 'm-doc', 'document'), media: { mimetype: 'application/pdf', filename: 'buat laporan.pdf' } } as IncomingMessage;
  const { d, fetched } = postDeps();
  d.cfg.cooldownSeconds = 0;
  await handleMessage(d, 's1', file);
  assert.deepEqual(fetched, []);
  const p = await runPlugin(() => undefined);
  await p.command(file);
  assert.deepEqual(p.posts, []);
  await p.command({ ...file, id: 'm-doc2', body: 'buat X' });
  assert.equal(p.posts.length, 1, 'a caption still is one');
  await p.plugin.onDisable();
});

test('a backlog of commands is answered in full within the calls a plugin may have open', async () => {
  // The gateway refuses the 33rd open call of a plugin and the 9th net.fetch. After an outage a session hands over the
  // commands of all chats at once.
  let open = 0;
  let fetches = 0;
  const call = async <T>(ms: number, work: () => T): Promise<Awaited<T>> => {
    if (open >= 32) throw new Error('capability call rejected: too many concurrent capability calls (limit 32)');
    open++;
    try {
      await new Promise((res) => setTimeout(res, ms));
      return await work();
    } finally {
      open--;
    }
  };
  const inner = fakeStore();
  const storage = {
    ...inner,
    get: <T>(k: string) => call(1, () => inner.get<T>(k)),
    set: (k: string, v: unknown) => call(1, () => inner.set(k, v)),
    list: (k?: string) => call(1, () => inner.list(k)),
  };
  let handler!: HookHandler;
  const sent: string[] = [];
  const plugin = new HttpAction();
  await plugin.onEnable({
    ...makeCtx(),
    storage,
    net: {
      fetch: async () => {
        if (fetches >= 8) throw new Error('too many concurrent net.fetch calls for plugin http-action (max 8); retry shortly');
        fetches++;
        return call(5, () => ({ ok: true, status: 200, statusText: 'OK', headers: {}, body: '{"status":"3 left"}' })).finally(() => fetches--);
      },
    },
    conversations: { send: (env: Sent) => call(20, () => void sent.push(`${env.chatId} ${env.text}`)) },
    registerHook: (event: string, h: HookHandler) => { if (event === 'message:received') handler = h; },
  } as never);
  const chats = Array.from({ length: 60 }, (_, i) => `chat-${i}`);
  for (const chatId of chats) {
    void handler({ event: 'message:received', source: 'Engine', sessionId: 's1', timestamp: new Date(), data: { ...msg('/stock A', `m-${chatId}`), chatId } });
  }
  for (let i = 0; i < 300 && sent.length < chats.length; i++) await new Promise((res) => setTimeout(res, 10));
  assert.deepEqual(sent.sort(), chats.map((c) => `${c} Stock: 3 left`).sort());
  await plugin.onDisable();
});
