import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { PluginContext, HookHandler, ConversationSendEnvelope, IncomingMessage } from '../types/openwa';
import Plugin from './index.ts';

// The whole plugin between stand-ins for OpenWA and Typebot.

const MB = 1024 * 1024;
const { setTimeout: realSetTimeout } = globalThis; // the plugin's own waits may be in the hands of a test
const wait = (ms: number) => new Promise(r => realSetTimeout(r, ms));
let ids = 0;
const textStep = (id: string) => ({ id, type: 'text input', options: {} });

/** Walks its steps one by one for every session, as Typebot's Chat API does. */
class Typebot {
  sessions: Array<{ id: string; at: number; answers: string[] }> = [];
  uploads: string[] = [];
  /** The status of the next answer, when it is to be a failure. */
  failWith: number | undefined;
  constructor(private readonly steps: Array<{ say: string[]; input?: unknown; actions?: unknown[] }>) {}

  handle(url: string, body: any): unknown {
    if (url.endsWith('/generate-upload-url')) {
      this.uploads.push(body.sessionId);
      return { presignedUrl: 'https://typebot.example/api/uploads/token', fileUrl: `https://files.example/${this.uploads.length}.jpeg` };
    }
    if (url.includes('/api/uploads/')) return {};
    const id = /sessions\/([^/]+)\//.exec(url)?.[1];
    let session = this.sessions.find(s => s.id === id);
    if (session) {
      const { message } = body;
      if (message !== undefined) session.answers.push(typeof message === 'object' ? [message.text, ...(message.attachedFileUrls ?? [])].join(' + ') : message);
      session.at++;
    } else {
      session = { id: `S${this.sessions.length + 1}`, at: 0, answers: [] };
      this.sessions.push(session);
    }
    const step = this.steps[session.at] ?? { say: [] };
    return {
      sessionId: session.id,
      messages: step.say.map(markdown => ({ id: markdown, type: 'text', content: { type: 'markdown', markdown } })),
      input: step.input,
      clientSideActions: step.actions,
    };
  }
}

/** Runs 32 calls of the plugin at a time and refuses the rest; of an error only the text gets through. */
async function gateway(typebot: Typebot, opts: { config?: object; callMs?: number; sendMs?: number; rows?: Map<string, any>; engine?: object } = {}) {
  const rows = opts.rows ?? new Map<string, any>();
  /** The phone ids of the privacy ids this gateway knows the number of. */
  const phones: Record<string, string> = {};
  const sent: ConversationSendEnvelope[] = [];
  const refused: string[] = [];
  const logs: string[] = [];
  /** What the gateway has against a send or a stored row right now, as the text of its error. */
  const refuse: { send?: (e: ConversationSendEnvelope) => string | undefined | Promise<string | undefined>; write?: string } = {};
  let open = 0;
  let calls = 0;
  let hook!: HookHandler;
  const call = <T>(ms: number, run: () => T): Promise<T> => {
    if (open >= 32) {
      const text = 'capability call rejected: too many concurrent capability calls (limit 32)';
      refused.push(text);
      return Promise.reject(new Error(text));
    }
    open++;
    calls++;
    return wait(ms).then(run).finally(() => { open--; });
  };
  const ctx = {
    config: { publicId: 'bot', apiHost: 'https://typebot.example', ...opts.config },
    logger: { log() {}, debug() {}, warn: (m: string) => logs.push(m), error: (m: string, e?: unknown) => logs.push(`${m}: ${String(e)}`) },
    storage: {
      get: (k: string) => call(opts.callMs ?? 0, () => structuredClone(rows.get(k) ?? null)),
      set: (k: string, v: unknown) => call(opts.callMs ?? 0, () => {
        if (refuse.write) throw new Error(refuse.write);
        rows.set(k, structuredClone(v));
      }),
      delete: (k: string) => call(opts.callMs ?? 0, () => void rows.delete(k)),
      list: (p = '') => call(opts.callMs ?? 0, () => [...rows.keys()].filter(k => k.startsWith(p))),
    },
    net: {
      fetch: (url: string, init: { body: unknown }) => call(opts.callMs ?? 0, async () => {
        const status = typebot.failWith;
        typebot.failWith = undefined;
        if (status) return { ok: false, status, headers: {}, body: '' };
        const body = await typebot.handle(url, typeof init.body === 'string' ? JSON.parse(init.body) : undefined);
        return { ok: true, status: 200, headers: {}, body: JSON.stringify(body) };
      }),
    },
    conversations: {
      send: (e: ConversationSendEnvelope) => call(opts.sendMs ?? 0, async () => {
        const text = await refuse.send?.(e);
        if (text) throw new Error(text);
        sent.push(e);
      }),
    },
    engine: opts.engine ?? { canonicalChatId: (_: string, id: string) => call(opts.callMs ?? 0, () => phones[id] ?? id) },
    registerHook: (_: string, h: HookHandler) => void (hook = h),
  } as unknown as PluginContext;
  const plugin = new Plugin();
  await plugin.onEnable(ctx);
  const receive = (chat: string, body: string, over: Partial<IncomingMessage> = {}) =>
    hook({
      event: 'message:received', sessionId: 'main', source: 'Engine', timestamp: new Date(),
      data: {
        id: `m${++ids}`, chatId: `${chat}@c.us`, from: `${chat}@c.us`, to: 'me', body, type: 'text',
        fromMe: false, isGroup: false, timestamp: Math.floor(Date.now() / 1000), ...over,
      },
    });
  const read = (chat: string) => sent.filter(e => e.chatId === `${chat}@c.us`).map(e => e.text);
  /** Waits until `done` holds, for two seconds at most. */
  const until = async (done: () => boolean) => { for (let i = 0; i < 200 && !done(); i++) await wait(10); };
  /** Turns the clock of the stored conversation back, as if its last turn had been `minutes` ago. */
  const age = (chat: string, minutes: number) => { rows.get(`sess:main:${chat}@c.us`).lastActivity -= minutes * 60_000; };
  /** Waits until the plugin has made no call for ten turns of the event loop in a row, however slow they are. */
  const settle = async () => {
    for (let seen = -1, quiet = 0; quiet < 10; quiet = calls === seen ? quiet + 1 : 0) {
      seen = calls;
      await wait(3);
    }
  };
  return { plugin, rows, phones, sent, refused, refuse, logs, receive, read, until, settle, age };
}

const people = (n: number) => Array.from({ length: n }, (_, i) => String(6281000 + i));

test('120 people who write at the same moment all get their answer', async () => {
  const typebot = new Typebot([{ say: ['Welcome.', 'Your name?'], input: textStep('name') }]);
  const g = await gateway(typebot, { callMs: 1, sendMs: 5 });
  // Half of them under a privacy id, which the plugin has to look up.
  const ids = people(120).map((n, i) => `${n}@${i % 2 ? 'lid' : 'c.us'}`);
  for (const chatId of ids) await g.receive('', 'hi', { chatId, from: chatId });
  await g.until(() => g.sent.length >= 240);
  for (const id of ids) assert.deepEqual(g.sent.filter(e => e.chatId === id).map(e => e.text), ['Welcome.', 'Your name?'], id);
  assert.equal(typebot.sessions.length, 120);
  assert.deepEqual(g.refused, [], 'the plugin stays within the 32 calls the gateway runs at once');
  assert.deepEqual(g.logs, []);
  await g.plugin.onDisable();
});

const photo = (size: number): Partial<IncomingMessage> => ({ type: 'image', media: { mimetype: 'image/jpeg', data: 'A'.repeat(size) } });

test('files that are too large to be held together are asked for again, one by one they are taken', async () => {
  const typebot = new Typebot([
    { say: ['Your photo?'], input: { id: 'photo', type: 'file input', options: {} } },
    { say: ['Thank you.'] },
  ]);
  const g = await gateway(typebot, { callMs: 5 });
  await g.receive('1', 'hi');
  await g.receive('2', 'hi');
  await g.until(() => g.sent.length === 4);

  await g.receive('1', '', photo(60 * MB));
  await g.receive('2', '', photo(60 * MB)); // the first one is still on its way to Typebot
  await g.until(() => g.sent.length === 6);
  assert.deepEqual(g.read('1').slice(2), ['Thank you.']);
  assert.deepEqual(g.read('2').slice(2), ['That attachment did not come through. Please try sending it again.']);

  await g.receive('2', '', photo(60 * MB));
  await g.until(() => g.sent.length === 7);
  assert.deepEqual(g.read('2').slice(3), ['Thank you.']);
  await g.plugin.onDisable();
});

test('a file the step does not take leaves the room for one a step waits for', async () => {
  const typebot = new Typebot([
    { say: ['Your photo?'], input: { id: 'photo', type: 'file input', options: {} } },
    { say: ['Your name?'], input: textStep('name') },
    { say: ['Thank you.'] },
  ]);
  const g = await gateway(typebot, { callMs: 5, sendMs: 50 });
  await g.receive('1', 'hi');
  await g.receive('2', 'hi');
  await g.until(() => g.sent.length === 4);
  await g.receive('1', '', photo(1000));
  await g.until(() => g.read('1').length === 3);
  await g.settle();

  await g.receive('1', '', photo(60 * MB)); // answered with "Please type your answer", which takes its time
  await wait(20);
  await g.receive('2', '', photo(60 * MB));
  await g.until(() => g.read('2').length === 3);
  assert.deepEqual(g.read('2').slice(2), ['Your name?']);
  assert.equal(typebot.uploads.length, 2);
  await g.plugin.onDisable();
});

const nameThenAddress = [
  { say: ['Your name?'], input: textStep('name') },
  { say: ['Your address?'], input: textStep('address') },
];

test('a reply written during an outage counts, even when a live message of somebody else is handled first', async () => {
  const typebot = new Typebot(nameThenAddress);
  const before = await gateway(typebot);
  await before.receive('1', 'hi');
  await before.settle(); // the row is written once more after the question is out
  before.age('1', 122); // two hours offline, and the contact answered in the first minutes of them
  await before.plugin.onDisable();

  const g = await gateway(typebot, { rows: before.rows });
  await g.receive('2', 'hi');
  await g.until(() => g.sent.length === 1);
  await g.receive('1', 'Budi', { timestamp: Math.floor(Date.now() / 1000) - 120 * 60 });
  await g.until(() => g.sent.length === 2);
  assert.deepEqual(g.read('1'), ['Your address?']);
  assert.deepEqual(typebot.sessions[0].answers, ['Budi']);
  await g.plugin.onDisable();
});

test('an answer written during an outage counts, also when something that was no answer came before it', async () => {
  const minutesAgo = (n: number) => ({ timestamp: Math.floor(Date.now() / 1000) - n * 60 });
  const cases: Array<[steps: ConstructorParameters<typeof Typebot>[0], first: [string, object], answer: [string, object], last: string]> = [
    [nameThenAddress, ['', { type: 'sticker', media: { mimetype: 'image/webp', data: 'AAAA' } }], ['Budi', {}], 'Your address?'],
    [
      [{ say: ['Your photo?'], input: { id: 'photo', type: 'file input', options: {} } }, { say: ['Thank you.'] }],
      ['here it comes', {}], ['', { type: 'image', media: { mimetype: 'image/jpeg', data: 'AAAA' } }], 'Thank you.',
    ],
  ];
  for (const [steps, first, answer, last] of cases) {
    const typebot = new Typebot(steps);
    const g = await gateway(typebot);
    await g.receive('1', 'hi');
    await g.settle();
    g.age('1', 20);
    await g.receive('1', first[0], { ...first[1], ...minutesAgo(10) });
    await g.settle();
    await g.receive('1', answer[0], { ...answer[1], ...minutesAgo(9) });
    await g.settle();
    assert.equal(typebot.sessions[0].answers.length, 1, last);
    assert.equal(g.read('1').at(-1), last);
    await g.plugin.onDisable();
  }
});

test('an idle time of 14 days keeps a conversation for 14 days, also across a restart', async () => {
  const typebot = new Typebot(nameThenAddress);
  const config = { sessionTimeoutMinutes: 14 * 24 * 60 };
  const before = await gateway(typebot, { config });
  await before.receive('1', 'hi');
  await before.settle(); // the row is written once more after the question is out
  before.age('1', 8 * 24 * 60);
  await before.plugin.onDisable();

  const g = await gateway(typebot, { config, rows: before.rows });
  await g.settle(); // the pass that runs when the plugin is enabled
  await g.receive('1', 'Budi');
  await g.until(() => g.sent.length === 1);
  assert.deepEqual(g.read('1'), ['Your address?']);
  assert.deepEqual(typebot.sessions[0].answers, ['Budi']);
  await g.plugin.onDisable();
});

// ── What the gateway does not send ──────────────────────────────────────────────────────────────────
// Typebot has gone on to the next step by the time its answer is sent, so a question that does not go out must
// come again before anything the contact writes is taken as its answer.

const QUIET = 'Sends are paused during quiet hours (22:00-7:00 Asia/Jakarta)';
const minute = () => mock.timers.tick(60_000);
const flow = [
  { say: ['Your name?'], input: textStep('name') },
  { say: ['Thanks.', 'Which day?'], input: textStep('day') },
  { say: ['Cancel your old booking?'], input: textStep('cancel') },
  { say: ['Booked. Bye.'] },
];

/** Runs `body` with the clock and the timers of the plugin in hand. */
const withClock = (name: string, body: () => Promise<void>, apis: Array<'setInterval' | 'setTimeout' | 'Date'> = ['setInterval', 'Date']) =>
  test(name, async () => {
    mock.timers.enable({ apis, now: Date.now() });
    try {
      await body();
    } finally {
      mock.timers.reset();
    }
  });

withClock('a question refused during quiet hours is asked when they end, and nothing before that is its answer', async () => {
  const typebot = new Typebot(flow);
  const g = await gateway(typebot);
  await g.receive('1', 'hi');
  await g.settle();
  g.refuse.send = () => QUIET;
  await g.receive('1', 'Budi');
  await g.settle();
  await g.receive('1', 'hello?');
  await g.settle();
  minute();
  await g.settle();
  assert.deepEqual(g.read('1'), ['Your name?']);
  assert.deepEqual(typebot.sessions[0].answers, ['Budi']);

  g.refuse.send = undefined;
  minute();
  await g.settle();
  assert.deepEqual(g.read('1'), ['Your name?', 'Thanks.', 'Which day?']);
  await g.receive('1', 'Monday');
  await g.settle();
  assert.deepEqual(typebot.sessions[0].answers, ['Budi', 'Monday']);
  assert.equal(g.logs.length, 1, 'the refusal is logged once, not every minute');
  await g.plugin.onDisable();
});

withClock('a question that waited all night is still open in the morning', async () => {
  // The idle time is 30 minutes, and somebody else writes in between.
  const typebot = new Typebot(flow);
  const g = await gateway(typebot);
  await g.receive('1', 'hi');
  await g.settle();
  g.refuse.send = e => (e.chatId?.startsWith('1') ? QUIET : undefined);
  await g.receive('1', 'Budi');
  await g.settle();
  mock.timers.tick(60 * 60_000);
  await g.settle();
  await g.receive('2', 'hi');
  await g.settle();
  mock.timers.tick(8 * 60 * 60_000);
  await g.settle();
  g.refuse.send = undefined;
  minute();
  await g.settle();
  assert.deepEqual(g.read('1'), ['Your name?', 'Thanks.', 'Which day?']);
  minute();
  await g.receive('1', 'Monday');
  await g.settle();
  assert.deepEqual(typebot.sessions[0].answers, ['Budi', 'Monday']);
  assert.equal(typebot.sessions.length, 2);
  await g.plugin.onDisable();
});

withClock('the next message of the contact brings the question at once, and a repeat of that message is no answer', async () => {
  const typebot = new Typebot(flow);
  const g = await gateway(typebot);
  await g.receive('1', 'hi');
  await g.settle();
  g.refuse.send = () => 'Session main has no active engine';
  await g.receive('1', 'Budi');
  await g.settle();
  g.refuse.send = undefined;
  await g.receive('1', 'are you there?', { id: 'twice' });
  await g.settle();
  assert.deepEqual(g.read('1').slice(1), ['Thanks.', 'Which day?']);
  await g.receive('1', 'are you there?', { id: 'twice' });
  await g.settle();
  assert.deepEqual(typebot.sessions[0].answers, ['Budi']);
  await g.plugin.onDisable();
});

withClock('a crash in the middle of a turn: the rest of it is sent, and only then an answer counts', async () => {
  const typebot = new Typebot(flow);
  const before = await gateway(typebot);
  await before.receive('1', 'hi');
  await before.settle();
  before.refuse.send = e => (e.text === 'Which day?' ? new Promise(() => {}) : undefined);
  await before.receive('1', 'Budi');
  await before.settle();
  assert.deepEqual(before.read('1'), ['Your name?', 'Thanks.']);

  const g = await gateway(typebot, { rows: before.rows });
  await g.settle();
  minute();
  await g.settle();
  assert.deepEqual(g.read('1'), ['Which day?']);
  await g.receive('1', 'Monday');
  await g.settle();
  assert.deepEqual(typebot.sessions[0].answers, ['Budi', 'Monday']);
  await g.plugin.onDisable();
});

test('a disable waits for the part that is being sent, and the next enable sends only the rest', async () => {
  const typebot = new Typebot([{ say: ['One.', 'Two.', 'Your name?'], input: textStep('name') }, { say: ['Bye.'] }]);
  const before = await gateway(typebot);
  let end!: () => void;
  before.refuse.send = e => (e.text === 'Two.' ? new Promise<undefined>(resolve => { end = () => resolve(undefined); }) : undefined);
  await before.receive('1', 'hi');
  await before.settle();
  let disabled = false;
  const over = before.plugin.onDisable().then(() => { disabled = true; });
  await before.settle();
  assert.equal(disabled, false);
  end();
  await over;
  await before.settle();
  assert.deepEqual(before.read('1'), ['One.', 'Two.']);

  const g = await gateway(typebot, { rows: before.rows });
  await g.receive('1', 'hello?');
  await g.settle();
  assert.deepEqual(g.read('1'), ['Your name?']);
  await g.plugin.onDisable();
});

test('an answer Typebot is working on during a disable is sent after the next enable', async () => {
  const typebot = new Typebot(nameThenAddress);
  const before = await gateway(typebot);
  await before.receive('1', 'hi');
  await before.settle();
  const { handle } = typebot;
  let end!: () => void;
  typebot.handle = async (url, body) => {
    await new Promise<void>(resolve => { end = resolve; });
    return handle.call(typebot, url, body);
  };
  await before.receive('1', 'Budi');
  await before.settle();
  const over = before.plugin.onDisable();
  end();
  await over;
  assert.deepEqual(before.read('1'), ['Your name?']);

  typebot.handle = handle;
  const g = await gateway(typebot, { rows: before.rows });
  await g.receive('1', 'are you there?');
  await g.settle();
  assert.deepEqual(g.read('1'), ['Your address?']);
  assert.deepEqual(typebot.sessions[0].answers, ['Budi']);
  await g.plugin.onDisable();
});

withClock('the last words of a flow wait as well, and the next message starts the flow again', async () => {
  const typebot = new Typebot([flow[0], { say: ['Bye.'] }]);
  const g = await gateway(typebot);
  await g.receive('1', 'hi');
  await g.settle();
  g.refuse.send = () => 'Daily send allowance of 20 reached for a session 3 day(s) old';
  await g.receive('1', 'Budi');
  await g.settle();
  g.refuse.send = undefined;
  minute();
  await g.settle();
  assert.deepEqual(g.read('1'), ['Your name?', 'Bye.']);
  assert.equal(g.rows.size, 0);
  await g.receive('1', 'hi again');
  await g.settle();
  assert.deepEqual(g.read('1'), ['Your name?', 'Bye.', 'Your name?']);
  await g.plugin.onDisable();
});

withClock('a part that may have gone out is not repeated, and one the gateway will never send holds nothing up', async () => {
  for (const text of [
    "capability 'conversation.send' timed out after 120000ms",
    'Message sending blocked by plugin',
    'A message:sending handler left the send without its text',
    'Outbound message blocked: plugin hook payload exceeds maximum nesting depth',
    'WhatsApp reports recipient 6281@c.us is not registered',
    'Recipient 6281@c.us is not a valid WhatsApp id',
    '6281@c.us names no WhatsApp account: write the number starting with its country code',
    // the file of a bubble
    'Destination address is not allowed',
    'url must be an absolute http(s) URL',
    'Media fetch failed with status 404',
    'Media exceeds the 52428800-byte limit',
    'The picture could not be read as an image (SVG is not accepted): unsupported',
  ]) {
    const typebot = new Typebot(flow);
    const g = await gateway(typebot);
    await g.receive('1', 'hi');
    await g.settle();
    g.refuse.send = e => (e.text === 'Thanks.' ? text : undefined);
    await g.receive('1', 'Budi');
    await g.settle();
    minute();
    await g.settle();
    assert.deepEqual(g.read('1'), ['Your name?', 'Which day?'], text);
    await g.receive('1', 'Monday');
    await g.settle();
    assert.deepEqual(typebot.sessions[0].answers, ['Budi', 'Monday'], text);
    await g.plugin.onDisable();
  }
});

withClock('after a day the connector gives up, and the next message starts the flow again', async () => {
  const typebot = new Typebot(flow);
  const g = await gateway(typebot);
  await g.receive('1', 'hi');
  await g.settle();
  g.refuse.send = () => QUIET;
  await g.receive('1', 'Budi');
  await g.settle();
  mock.timers.tick(24 * 60 * 60_000);
  await g.settle();
  assert.equal(g.rows.size, 1);
  minute();
  await g.settle();
  assert.equal(g.rows.size, 0);
  assert.match(g.logs.at(-1)!, /could not be sent for a day/);
  g.refuse.send = undefined;
  await g.receive('1', 'hello');
  await g.settle();
  assert.deepEqual(g.read('1'), ['Your name?', 'Your name?']);
  assert.equal(typebot.sessions.length, 2);
  await g.plugin.onDisable();
});

withClock('while a session takes nothing it is tried with one chat a minute; when it does, every chat gets its question', async () => {
  const typebot = new Typebot(flow);
  const g = await gateway(typebot);
  let tries = 0;
  g.refuse.send = () => { tries++; return QUIET; };
  for (const chat of people(20)) await g.receive(chat, 'hi');
  await g.settle();
  assert.equal(tries, 20);
  for (let i = 0; i < 3; i++) {
    minute();
    await g.settle();
  }
  assert.equal(tries, 23);
  g.refuse.send = undefined;
  minute();
  await g.settle();
  for (const chat of people(20)) assert.deepEqual(g.read(chat), ['Your name?']);
  await g.plugin.onDisable();
});

withClock('a stored row that cannot be brought up to date repeats nothing and swallows no answer', async () => {
  const typebot = new Typebot(flow);
  const g = await gateway(typebot);
  await g.receive('1', 'hi');
  await g.settle();
  g.refuse.send = () => { g.refuse.write = 'ENOSPC: no space left on device, write'; return undefined; };
  await g.receive('1', 'Budi');
  await g.settle();
  await g.receive('1', 'Monday');
  await g.settle();
  minute();
  await g.settle();
  assert.deepEqual(g.read('1'), ['Your name?', 'Thanks.', 'Which day?', 'Cancel your old booking?']);
  assert.deepEqual(typebot.sessions[0].answers, ['Budi', 'Monday']);
  await g.plugin.onDisable();
});

withClock('in a group the answer goes out without the quote when its sender has taken the message back', async () => {
  const typebot = new Typebot(flow);
  const g = await gateway(typebot);
  const inGroup = { isGroup: true, chatId: 'team@g.us', author: '6281@c.us' };
  await g.receive('1', 'hi', inGroup);
  await g.settle();
  assert.equal(g.sent[0].replyTo !== undefined, true);
  g.refuse.send = e => (e.replyTo ? `Message ${e.replyTo} not found` : undefined);
  await g.receive('1', 'Budi', inGroup);
  await g.settle();
  assert.deepEqual(g.sent.slice(1).map(e => [e.text, e.replyTo]), [['Thanks.', undefined], ['Which day?', undefined]]);
  assert.deepEqual(g.logs, []);
  await g.plugin.onDisable();
});

// ── Two lines in a row ──────────────────────────────────────────────────────────────────────────────

const menu = (id: string, ...labels: string[]) => ({ id, type: 'choice input', items: labels.map((content, i) => ({ id: `${id}${i}`, content })) });

test('the second of two lines typed in a row is no answer to a question the bot had not asked yet', async () => {
  const typebot = new Typebot([
    { say: ['Welcome to the restaurant.', 'What is your name?'], input: textStep('name') },
    { say: ['Which day?'], input: textStep('day') },
    { say: ['See you then.'] },
  ]);
  const g = await gateway(typebot, { sendMs: 20 });
  await g.receive('1', 'Hi');
  await g.receive('1', 'I want a table for four');
  await g.until(() => g.sent.length === 2);
  await g.settle();
  assert.deepEqual(g.read('1'), ['Welcome to the restaurant.', 'What is your name?']);
  assert.deepEqual(typebot.sessions[0].answers, []);

  await g.receive('1', 'Budi');
  await g.receive('1', 'Santoso');
  await g.until(() => g.sent.length === 3);
  await g.settle();
  // The flow ends with the next answer, and what came before its last words does not start it again.
  await g.receive('1', 'Monday');
  await g.receive('1', 'at noon');
  await g.until(() => g.sent.length === 4);
  await g.settle();
  assert.deepEqual(typebot.sessions.map(s => s.answers), [['Budi', 'Monday']]);
  assert.deepEqual(g.read('1').slice(2), ['Which day?', 'See you then.']);
  await g.plugin.onDisable();
});

test('an answer that comes while the options are still being typed counts', async () => {
  const typebot = new Typebot([{ say: ['Sales or support?'], input: menu('dept', 'Sales', 'Support') }, { say: ['A moment, please.'] }]);
  const g = await gateway(typebot, { sendMs: 60 });
  await g.receive('1', 'hi');
  await g.until(() => g.sent.length === 1);
  await g.receive('1', 'Support');
  await g.until(() => g.sent.length === 3);
  assert.deepEqual(g.read('1'), ['Sales or support?', '1. Sales\n2. Support', 'A moment, please.']);
  assert.deepEqual(typebot.sessions[0].answers, ['Support']);
  await g.plugin.onDisable();
});

test('an answer that comes while the pictures of the options are going out counts', async () => {
  const items = ['Red', 'Blue'].map((title, i) => ({ id: String(i), title, pictureSrc: `https://files.example/${title}.png` }));
  const typebot = new Typebot([{ say: ['Which colour?'], input: { id: 'colour', type: 'picture choice input', items } }, { say: ['Noted.'] }]);
  const g = await gateway(typebot, { sendMs: 60 });
  await g.receive('1', 'hi');
  await g.until(() => g.sent.length === 1);
  await g.receive('1', '2');
  await g.until(() => g.sent.length === 5);
  assert.deepEqual(g.read('1'), ['Which colour?', '1. Red', '2. Blue', '1. Red\n2. Blue', 'Noted.']);
  assert.deepEqual(g.sent.slice(1, 3).map(e => e.mediaUrl), ['https://files.example/Red.png', 'https://files.example/Blue.png']);
  assert.deepEqual(typebot.sessions[0].answers, ['Blue']);
  await g.plugin.onDisable();
});

test('an answer counts that comes while OpenWA is still unsure whether it has sent the question', async () => {
  const typebot = new Typebot([{ say: ['Your name?'], input: textStep('name') }, { say: ['Thanks.'] }]);
  const g = await gateway(typebot);
  g.refuse.send = async e => {
    if (e.text !== 'Your name?') return undefined;
    await wait(5);
    await g.receive('1', 'Budi');
    return "capability 'conversation.send' timed out after 120000ms";
  };
  await g.receive('1', 'hi');
  await g.until(() => g.sent.length === 1);
  assert.deepEqual(typebot.sessions[0].answers, ['Budi']);
  await g.plugin.onDisable();
});

test('two lines answer two steps that share one question', async () => {
  const typebot = new Typebot([{ say: ['Your name and your city, please.'], input: textStep('name') }, { say: [], input: textStep('city') }, { say: ['Thanks.'] }]);
  const g = await gateway(typebot);
  await g.receive('1', 'hi');
  await g.settle();
  await g.receive('1', 'Budi');
  await g.receive('1', 'Bandung');
  await g.settle();
  assert.deepEqual(typebot.sessions[0].answers, ['Budi', 'Bandung']);
  await g.plugin.onDisable();
});

// ── Two ids of one person ───────────────────────────────────────────────────────────────────────────
// WhatsApp names a person by the phone number or by a privacy id, and need not stay with the one it began with.

const privacyId = { chatId: '111@lid', from: '111@lid' };
const order = [
  { say: ['Your name?'], input: textStep('name') },
  { say: ['A photo of the damage?'], input: { id: 'photo', type: 'file input', options: {} } },
  { say: ['Your address?'], input: textStep('address') },
  { say: ['Thank you.'] },
];

test('a flow goes on when WhatsApp changes from the phone number to the privacy id of a contact and back', async () => {
  const typebot = new Typebot(order);
  const g = await gateway(typebot);
  g.phones['111@lid'] = '62811@c.us';
  await g.receive('62811', 'hi');
  await g.settle();
  await g.receive('', 'Budi', privacyId);
  await g.settle();
  await g.receive('', '', { ...privacyId, ...photo(1000) });
  await g.settle();
  await g.receive('62811', 'Jl. Merdeka 1');
  await g.settle();
  assert.deepEqual(typebot.sessions.map(s => s.answers), [['Budi', 'https://files.example/1.jpeg', 'Jl. Merdeka 1']]);
  assert.deepEqual(g.sent.map(e => [e.chatId, e.text]), [
    ['62811@c.us', 'Your name?'],
    ['111@lid', 'A photo of the damage?'],
    ['111@lid', 'Send a file or photo to continue.'],
    ['111@lid', 'Your address?'],
    ['62811@c.us', 'Thank you.'],
  ]);
  await g.plugin.onDisable();
});

test('the same holds for a participant of a group', async () => {
  const typebot = new Typebot(order);
  const g = await gateway(typebot);
  g.phones['111@lid'] = '62811@c.us';
  const inGroup = (author: string) => ({ chatId: '1203@g.us', from: '1203@g.us', isGroup: true, author });
  await g.receive('', 'hi', inGroup('62811@c.us'));
  await g.settle();
  await g.receive('', 'Budi', inGroup('111@lid'));
  await g.settle();
  await g.receive('', 'hi', inGroup('222@lid'));
  await g.settle();
  assert.deepEqual(typebot.sessions.map(s => s.answers), [['Budi'], []]);
  await g.plugin.onDisable();
});

test('a flow under a privacy id goes on when OpenWA learns the phone number behind it', async () => {
  const typebot = new Typebot(order);
  const g = await gateway(typebot);
  await g.receive('', 'hi', privacyId);
  await g.receive('', 'I need some help', privacyId); // typed before the question was out
  await g.until(() => typebot.sessions.length === 1);
  g.phones['111@lid'] = '62811@c.us';
  await g.settle();
  assert.deepEqual(typebot.sessions.map(s => s.answers), [[]]);
  await g.receive('', 'Budi', privacyId);
  await g.settle();
  await g.receive('62811', '', photo(1000));
  await g.settle();
  assert.deepEqual(typebot.sessions.map(s => s.answers), [['Budi', 'https://files.example/1.jpeg']]);
  assert.deepEqual([...g.rows.keys()], ['sess:main:62811@c.us'], 'one person has one row');
  await g.plugin.onDisable();
});

withClock('a question that waits under a privacy id is asked when OpenWA has learned the number meanwhile', async () => {
  const typebot = new Typebot(order);
  const before = await gateway(typebot);
  before.refuse.send = () => QUIET;
  await before.receive('', 'hi', { ...privacyId, id: 'twice' });
  await before.settle();
  await before.plugin.onDisable();

  const g = await gateway(typebot, { rows: before.rows });
  g.phones['111@lid'] = '62811@c.us';
  await g.receive('', 'hi', { ...privacyId, id: 'twice' });
  await g.settle();
  minute();
  await g.settle();
  assert.deepEqual(g.sent.map(e => e.text), ['Your name?']);
  await g.receive('62811', 'Budi');
  await g.settle();
  assert.deepEqual(typebot.sessions.map(s => s.answers), [['Budi']]);
  await g.plugin.onDisable();
});

test('a flow goes on when OpenWA cannot name the number behind a privacy id for a moment', async () => {
  for (const lookup of ['rejected', 'the id itself']) {
    const typebot = new Typebot([order[0], order[2], order[3]]);
    const known = async () => '62811@c.us';
    let answer = known;
    const g = await gateway(typebot, { engine: { canonicalChatId: () => answer() } });
    await g.receive('', 'hi', privacyId);
    await g.settle();
    answer = lookup === 'rejected' ? () => Promise.reject(new Error("capability 'engine.canonicalChatId' timed out after 30000ms")) : async () => '111@lid';
    await g.receive('', 'Budi', privacyId);
    await g.settle();
    answer = known;
    await g.receive('', 'Jl. Merdeka 1', privacyId);
    await g.settle();
    assert.deepEqual(typebot.sessions.map(s => s.answers), [['Budi', 'Jl. Merdeka 1']], lookup);
    assert.deepEqual(g.sent.map(e => e.text), ['Your name?', 'Your address?', 'Thank you.'], lookup);
    await g.plugin.onDisable();
  }
});

test('two messages at the same moment under both ids of a contact start one flow', async () => {
  const typebot = new Typebot(order);
  const g = await gateway(typebot, { callMs: 2, sendMs: 20 });
  g.phones['111@lid'] = '62811@c.us';
  await g.receive('', 'hi', privacyId);
  await g.receive('62811', 'hello?');
  await g.until(() => g.sent.length > 0);
  await g.settle();
  assert.equal(typebot.sessions.length, 1);
  await g.plugin.onDisable();
});

test('a line typed while a flow under a privacy id was ending does not start it again under the number', async () => {
  const typebot = new Typebot([{ say: ['Thank you, we will call you back.'] }]);
  const g = await gateway(typebot, { sendMs: 20 });
  await g.receive('', 'Please call me', privacyId);
  await g.receive('', 'today', privacyId);
  await g.until(() => typebot.sessions.length === 1);
  g.phones['111@lid'] = '62811@c.us';
  await g.until(() => g.sent.length > 0);
  await g.settle();
  assert.equal(typebot.sessions.length, 1);
  await g.plugin.onDisable();
});

test('a flow left behind days ago under one id does not hide the one under way under the other', async () => {
  for (const [first, second] of [[{}, privacyId], [privacyId, {}]]) {
    const typebot = new Typebot(order);
    const g = await gateway(typebot);
    await g.receive('62811', 'hi', first);
    await g.settle();
    for (const row of g.rows.values()) row.lastActivity -= 3 * 24 * 60 * 60_000;
    await g.receive('62811', 'hi', second);
    await g.settle();
    g.phones['111@lid'] = '62811@c.us';
    await g.receive('', 'Budi', privacyId);
    await g.settle();
    assert.deepEqual(typebot.sessions.map(s => s.answers), [[], ['Budi']]);
    await g.plugin.onDisable();
  }
});

test('an OpenWA that cannot tell the number behind a privacy id keeps the flow under that id', async () => {
  const typebot = new Typebot(order);
  const g = await gateway(typebot, { engine: {} }); // before 0.8.7
  await g.receive('', 'hi', privacyId);
  await g.settle();
  await g.receive('', 'Budi', privacyId);
  await g.settle();
  assert.deepEqual(typebot.sessions.map(s => s.answers), [['Budi']]);
  assert.deepEqual(g.logs, []);
  await g.plugin.onDisable();
});

// ── Pauses ──────────────────────────────────────────────────────────────────────────────────────────
// Typebot stops at some blocks until the visitor's browser has done its part, and goes on with a call that carries
// no message.

const pause = (seconds: number) => ({ type: 'wait', wait: { secondsToWaitFor: seconds }, expectsDedicatedReply: true });

const holdBack = (seconds: number, lastBubbleBlockId: string) => ({ type: 'wait', wait: { secondsToWaitFor: seconds }, lastBubbleBlockId });

test('what follows a plain Wait block comes after it, and an answer to a question before it counts', async () => {
  const items = [{ id: 'r', content: 'Red' }, { id: 'b', content: 'Blue' }];
  const typebot = new Typebot([
    { say: ['Hello.', 'Which one?'], actions: [holdBack(0.1, 'Hello.'), holdBack(0.1, 'Which one?')], input: { id: 'c', type: 'choice input', items } },
    { say: ['Noted.'] },
  ]);
  const g = await gateway(typebot);
  await g.receive('1', 'hi');
  await g.until(() => g.sent.length === 1);
  await g.settle();
  assert.deepEqual(g.read('1'), ['Hello.']);
  await g.until(() => g.sent.length === 2);
  await g.receive('1', 'blue');
  await g.until(() => g.sent.length === 4);
  assert.deepEqual(g.read('1'), ['Hello.', 'Which one?', '1. Red\n2. Blue', 'Noted.']);
  assert.deepEqual(typebot.sessions.map(s => s.answers), [['Blue']]);
  assert.deepEqual(g.sent[1], { sessionId: 'main', chatId: '1@c.us', type: 'text', text: 'Which one?' });
  await g.plugin.onDisable();
});

test('what a Wait block holds back when the plugin stops comes with the next message', async () => {
  const typebot = new Typebot([{ say: ['Hello.', 'Your name?'], actions: [holdBack(0.1, 'Hello.')], input: textStep('name') }]);
  const g = await gateway(typebot);
  await g.receive('1', 'hi');
  await g.until(() => g.sent.length === 1);
  await g.settle();
  await g.plugin.onDisable();
  assert.deepEqual(g.read('1'), ['Hello.']);
  const next = await gateway(typebot, { rows: g.rows });
  await next.receive('1', 'hello?');
  await next.until(() => next.sent.length === 1);
  assert.deepEqual(next.read('1'), ['Your name?']);
  assert.deepEqual(typebot.sessions.map(s => s.answers), [[]]);
  await next.plugin.onDisable();
});

withClock('what could not be sent goes out without the waits between its parts', async () => {
  const typebot = new Typebot([{ say: ['Hello.', 'Your name?'], actions: [holdBack(10, 'Hello.')], input: textStep('name') }]);
  const g = await gateway(typebot);
  g.refuse.send = () => QUIET;
  await g.receive('1', 'hi');
  await g.settle();
  g.refuse.send = undefined;
  minute();
  await g.settle();
  assert.deepEqual(g.read('1'), ['Hello.', 'Your name?']);
  await g.plugin.onDisable();
});

test('a flow that pauses goes on by itself, and what comes in between is no answer', async () => {
  const typebot = new Typebot([
    { say: ['One moment, please.'], actions: [pause(0.05)] },
    { say: ['Here is what I found.'], actions: [{ type: 'setVariable', setVariable: {}, expectsDedicatedReply: true }] },
    { say: [], actions: [{ type: 'httpRequestToExecute', httpRequestToExecute: {}, expectsDedicatedReply: true }] },
    { say: ['Which one do you want?'], input: textStep('wish') },
    { say: ['Noted.'] },
  ]);
  const g = await gateway(typebot);
  await g.receive('1', 'hi');
  await g.until(() => g.sent.length === 1);
  await g.receive('1', 'hello?');
  await g.until(() => g.sent.length === 3);
  await g.settle();
  assert.deepEqual(g.read('1'), ['One moment, please.', 'Here is what I found.', 'Which one do you want?']);
  await g.receive('1', 'the blue one');
  await g.until(() => g.sent.length === 4);
  assert.deepEqual(typebot.sessions.map(s => s.answers), [['the blue one']]);
  await g.plugin.onDisable();
});

test('a flow that only pauses goes on ten times by itself, then with every message of the contact', async () => {
  const typebot = new Typebot([...Array.from({ length: 30 }, () => ({ say: [], actions: [pause(0)] })), { say: ['Done. Anything else?'], input: textStep('more') }]);
  const g = await gateway(typebot);
  for (const at of [10, 21, 30]) {
    await g.receive('1', 'and now?');
    await g.settle();
    assert.equal(typebot.sessions[0].at, at);
  }
  assert.equal(typebot.sessions.length, 1);
  assert.deepEqual(g.read('1'), ['Done. Anything else?']);
  await g.plugin.onDisable();
});

test('a failure after a pause does not throw the flow away', async () => {
  const typebot = new Typebot([
    { say: ['Your name?'], input: textStep('name') },
    { say: ['One moment, please.'], actions: [pause(0.05)] },
    { say: ['Which day?'], input: textStep('day') },
  ]);
  const g = await gateway(typebot);
  await g.receive('1', 'hi');
  await g.settle();
  await g.receive('1', 'Budi');
  await g.until(() => g.sent.length === 2);
  typebot.failWith = 502;
  await g.until(() => typebot.failWith === undefined);
  await g.settle();
  await g.receive('1', 'hello?');
  await g.until(() => g.sent.length === 3);
  assert.deepEqual(g.read('1'), ['Your name?', 'One moment, please.', 'Which day?']);
  assert.deepEqual(typebot.sessions.map(s => s.answers), [['Budi']]);
  await g.plugin.onDisable();
});

withClock('what is said before and after a pause waits together when nothing can be sent', async () => {
  const typebot = new Typebot([{ say: ['One moment, please.'], actions: [pause(0)] }, { say: ['Which day?'], input: textStep('day') }]);
  const g = await gateway(typebot);
  g.refuse.send = () => QUIET;
  await g.receive('1', 'hi');
  await g.settle();
  g.refuse.send = undefined;
  minute();
  await g.settle();
  assert.deepEqual(g.read('1'), ['One moment, please.', 'Which day?']);
  await g.receive('1', 'Monday');
  await g.settle();
  assert.deepEqual(typebot.sessions.map(s => s.answers), [['Monday']]);
  await g.plugin.onDisable();
});

withClock('a restart during a pause: the next message brings the rest and lets the flow go on', async () => {
  const typebot = new Typebot([{ say: ['One moment, please.'], actions: [pause(0)] }, { say: ['Which day?'], input: textStep('day') }]);
  typebot.handle('https://typebot.example/api/v1/typebots/bot/startChat', {});
  const row = {
    sessionId: 'S1', awaiting: { kind: 'pause', blockId: '' }, lastActivity: Date.now(), botKey: 'https://typebot.example|bot',
    unsent: { parts: [{ type: 'text', text: 'One moment, please.' }], afterQuestion: 0, sessionId: 'main', chatId: '1@c.us', since: Date.now() },
  };
  const g = await gateway(typebot, { rows: new Map([['sess:main:1@c.us', row]]) });
  await g.receive('1', 'hello?');
  await g.settle();
  assert.deepEqual(g.read('1'), ['One moment, please.', 'Which day?']);
  assert.deepEqual(typebot.sessions.map(s => s.answers), [[]]);
  await g.plugin.onDisable();
});

// ── Albums and repeats ──────────────────────────────────────────────────────────────────────────────

const fileStep = (id: string, options: object = {}) => ({ id, type: 'file input', options });
const ASK_FILE = 'Send a file or photo to continue.';
const address = (n: number) => `https://files.example/${n}.jpeg`;
const START = Math.floor(Date.now() / 1000);
/** A photo WhatsApp has given the time `seconds` after the start. */
const shot = (seconds: number, over: Partial<IncomingMessage> = {}): Partial<IncomingMessage> =>
  ({ ...photo(10), timestamp: START + seconds, ...over });
const claim = () => new Typebot([
  { say: ['Photo of the damage?'], input: fileStep('damage') },
  { say: ['Photo of the invoice?'], input: fileStep('invoice') },
  { say: ['Your e-mail?'], input: textStep('mail') },
  { say: ['Thanks.'] },
]);

for (const [name, album, seconds] of [
  ['an album that names itself', { id: 'album-1' }, [0, 20, 40]],
  ['photos sent within seconds', undefined, [0, 2, 5]],
] as const) {
  test(`${name}: one album answers one step, however late the rest of it comes in`, async () => {
    const typebot = claim();
    const g = await gateway(typebot);
    await g.receive('1', 'hi');
    await g.settle();
    for (const at of seconds) {
      await g.receive('1', '', shot(at, { album }));
      await g.settle(); // the next question is out by the time the next photo comes in
    }
    assert.deepEqual(typebot.sessions[0].answers, [address(1)]);
    assert.deepEqual(g.read('1'), ['Photo of the damage?', ASK_FILE, 'Photo of the invoice?', ASK_FILE]);
    await g.receive('1', '', shot(90));
    await g.settle();
    assert.deepEqual(typebot.sessions[0].answers, [address(1), address(2)]);
    // An album at a step for text gets one request to type, not one per photo.
    for (const at of [120, 121, 122]) {
      await g.receive('1', '', shot(at, { album: album && { id: 'album-2' } }));
      await g.settle();
    }
    assert.deepEqual(g.read('1').slice(4), ['Your e-mail?', 'Please type your answer to continue.']);
    await g.plugin.onDisable();
  });
}

test('two photos without a time of their own are two answers', async () => {
  const typebot = claim();
  const g = await gateway(typebot);
  await g.receive('1', 'hi');
  await g.settle();
  for (let i = 0; i < 2; i++) {
    await g.receive('1', '', { ...photo(10), timestamp: 0 });
    await g.settle();
  }
  assert.deepEqual(typebot.sessions[0].answers, [address(1), address(2)]);
  await g.plugin.onDisable();
});

test('an album that opens the conversation starts the flow once', async () => {
  const typebot = claim();
  const g = await gateway(typebot);
  for (const at of [0, 1, 2]) {
    await g.receive('1', '', shot(at));
    await g.settle();
  }
  assert.deepEqual(g.read('1'), ['Photo of the damage?', ASK_FILE]);
  assert.deepEqual(typebot.sessions.map(s => s.answers), [[]]);
  await g.plugin.onDisable();
});

test('when the first photo of an album fails, the next one is the answer', async () => {
  const typebot = claim();
  const g = await gateway(typebot);
  await g.receive('1', 'hi');
  await g.settle();
  typebot.failWith = 500;
  await g.receive('1', '', shot(0, { album: { id: 'album-1' } }));
  await g.settle();
  await g.receive('1', '', shot(1, { album: { id: 'album-1' } }));
  await g.settle();
  assert.deepEqual(typebot.sessions[0].answers, [address(1)]);
  await g.plugin.onDisable();
});

const withWaits = (name: string, body: () => Promise<void>) => withClock(name, body, ['setInterval', 'setTimeout', 'Date']);

withWaits('at a step for several files everything that comes within three seconds is one answer', async () => {
  const typebot = new Typebot([
    { say: ['All photos, please.'], input: fileStep('photos', { isMultipleAllowed: true }) },
    { say: ['Anything else?'], input: { id: 'more', type: 'text input', options: { attachments: { isEnabled: true } } } },
    { say: ['Thanks.'] },
  ]);
  const g = await gateway(typebot);
  await g.receive('1', 'hi');
  await g.settle();
  for (const at of [0, 0, 1]) await g.receive('1', '', shot(at));
  await g.settle();
  mock.timers.tick(2000);
  await g.receive('1', '', shot(5));
  await g.settle();
  mock.timers.tick(1000);
  await g.settle();
  assert.equal(typebot.uploads.length, 0, 'a fourth one has come in the meantime');
  mock.timers.tick(3000);
  await g.settle();
  assert.deepEqual(typebot.sessions[0].answers, [[1, 2, 3, 4].map(address).join(', ')]);
  assert.deepEqual(g.read('1').slice(2), ['Anything else?']);

  // A step for text takes them beside what was written with them.
  await g.receive('1', 'The garage', shot(60));
  await g.receive('1', '', shot(61));
  await g.receive('1', 'and the roof', shot(62));
  await g.settle();
  mock.timers.tick(3000);
  await g.settle();
  mock.timers.tick(3000);
  await g.settle();
  assert.deepEqual(typebot.sessions[0].answers[1], `The garage\nand the roof + ${[5, 6, 7].map(address).join(' + ')}`);
  assert.equal(typebot.sessions.length, 1);
  await g.plugin.onDisable();
});

withWaits('when some of several files do not come through, the others are the answer and the contact is told', async () => {
  const typebot = new Typebot([{ say: ['All photos, please.'], input: fileStep('photos', { isMultipleAllowed: true }) }, { say: ['Your name?'], input: textStep('name') }]);
  const g = await gateway(typebot);
  await g.receive('1', 'hi');
  await g.settle();
  await g.receive('1', '', shot(0, { media: { mimetype: 'image/jpeg', omitted: true } }));
  await g.receive('1', '', shot(0));
  await g.receive('1', '', shot(1));
  await g.settle();
  mock.timers.tick(3000);
  await g.settle();
  mock.timers.tick(3000);
  await g.settle();
  assert.deepEqual(typebot.sessions[0].answers, [[1, 2].map(address).join(', ')]);
  assert.deepEqual(g.read('1').slice(2), ['Only 2 of your 3 files came through.', 'Your name?']);
  await g.plugin.onDisable();
});

withWaits('when none of several files comes through, the contact is asked again once', async () => {
  const typebot = new Typebot([{ say: ['All photos, please.'], input: fileStep('photos', { isMultipleAllowed: true }) }]);
  const g = await gateway(typebot);
  await g.receive('1', 'hi');
  await g.settle();
  for (const at of [0, 1, 2]) await g.receive('1', '', shot(at, { media: { mimetype: 'image/jpeg', omitted: true } }));
  await g.settle();
  mock.timers.tick(3000);
  await g.settle();
  assert.deepEqual(g.read('1').slice(2), ['That attachment did not come through. Please try sending it again.']);
  assert.deepEqual(typebot.sessions.map(s => s.answers), [[]]);
  await g.plugin.onDisable();
});

withWaits('a voice note is an answer of its own and does not wait for more', async () => {
  const both = { attachments: { isEnabled: true }, audioClip: { isEnabled: true } };
  const typebot = new Typebot([{ say: ['What happened?'], input: { id: 'story', type: 'text input', options: both } }, { say: ['Your name?'], input: textStep('name') }]);
  const g = await gateway(typebot);
  await g.receive('1', 'hi');
  await g.settle();
  await g.receive('1', '', { type: 'voice', media: { mimetype: 'audio/ogg', data: 'AAAA' }, timestamp: START });
  await g.settle();
  assert.deepEqual(g.read('1'), ['What happened?', 'Your name?']);
  await g.plugin.onDisable();
});

test('a message whose turn failed counts when it is delivered again', async () => {
  const typebot = new Typebot(flow);
  const g = await gateway(typebot);
  await g.receive('1', 'hi');
  await g.settle();
  typebot.failWith = 500;
  for (let i = 0; i < 2; i++) {
    await g.receive('1', 'Budi', { id: 'answer' });
    await g.settle();
  }
  assert.deepEqual(typebot.sessions.map(s => s.answers), [['Budi']]);
  await g.plugin.onDisable();
});

test('a message delivered twice is handled once, also when it ended the flow or was no answer', async () => {
  const typebot = new Typebot([{ say: ['Your name?'], input: textStep('name') }, { say: ['Bye.'] }]);
  const g = await gateway(typebot);
  await g.receive('1', 'hi');
  await g.settle();
  const twice = async (body: string, over: Partial<IncomingMessage>) => {
    for (let i = 0; i < 2; i++) {
      await g.receive('1', body, over);
      await g.settle();
    }
  };
  await twice('', { id: 'sticker', type: 'sticker' });
  await twice('Budi', { id: 'answer' });
  assert.deepEqual(g.read('1'), ['Your name?', 'Please type your answer to continue.', 'Bye.']);
  assert.equal(typebot.sessions.length, 1);
  await g.plugin.onDisable();
});

withClock('a message that was no answer keeps the conversation open like any other', async () => {
  const typebot = new Typebot(flow);
  const g = await gateway(typebot);
  await g.receive('1', 'hi');
  await g.settle();
  mock.timers.tick(28 * 60_000);
  await g.receive('1', '', { type: 'sticker' });
  await g.settle();
  mock.timers.tick(3 * 60_000);
  await g.receive('1', 'Budi');
  await g.settle();
  assert.deepEqual(typebot.sessions.map(s => s.answers), [['Budi']]);
  await g.plugin.onDisable();
});
