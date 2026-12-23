import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import type {
  IncomingMessage,
  PluginConversationsCapability,
  ConversationSendEnvelope,
  PluginStorage,
  PluginNetRequestInit,
  PluginNetResponse,
} from '../types/openwa';
import type { TypebotConfig } from './typebot-types.ts';
import { KeyedAsyncLock } from './chat-lock.ts';
import { SessionStore } from './session-store.ts';
import { TypebotClient } from './typebot-client.ts';
import * as turn from './turn.ts';

// How long the connector waits for more files is no matter here, so that time passes at once.
mock.timers.enable({ apis: ['setTimeout'] });
const handleTurn: typeof turn.handleTurn = async (...args) => {
  let done = false;
  const over = () => { done = true; };
  const running = turn.handleTurn(...args);
  running.then(over, over);
  while (!done) {
    await new Promise(resolve => setImmediate(resolve));
    mock.timers.tick(3000);
  }
  return running;
};

// The REAL client is wired into the REAL turn handler; only the network and the WhatsApp send are faked.
// typebot-client.test.ts covers uploadFile in isolation and turn.test.ts covers the failure branch — the
// gap this file closes is the success path across the seam between them.

const cfg: TypebotConfig = {
  apiHost: 'https://typebot.io',
  publicId: 'bot',
  respondInGroups: true,
  sessionTimeoutMinutes: 30,
  passContactVariables: true,
};

// A PNG magic number: 8 bytes that are NOT valid UTF-8, so any accidental string round-trip corrupts them.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function fakeStorage(): PluginStorage {
  const m = new Map<string, unknown>();
  return {
    get: async <T>(k: string) => (m.has(k) ? (m.get(k) as T) : null),
    set: async (k, v) => void m.set(k, v),
    delete: async k => void m.delete(k),
    list: async (p = '') => [...m.keys()].filter(k => k.startsWith(p)),
  };
}

const ok = (body: unknown): PluginNetResponse =>
  ({ ok: true, status: 200, headers: {}, body: JSON.stringify(body) }) as PluginNetResponse;
const noBody = (status: number): PluginNetResponse =>
  ({ ok: true, status, headers: {}, body: '' }) as PluginNetResponse;

function recorder(responses: PluginNetResponse[]) {
  const calls: { url: string; init?: PluginNetRequestInit }[] = [];
  let i = 0;
  const fetchFn = async (url: string, init?: PluginNetRequestInit) => {
    calls.push({ url, init });
    return responses[i++];
  };
  return { fetchFn, calls };
}

// Drive one turn: the bot is awaiting a file, the contact sends a PNG.
async function runFileTurn(responses: PluginNetResponse[], caption = '') {
  const { fetchFn, calls } = recorder(responses);
  const sent: ConversationSendEnvelope[] = [];
  const conversations: PluginConversationsCapability = { send: async e => void sent.push(e) };
  const store = new SessionStore(fakeStorage());
  await store.set('sess:c@c.us', {
    sessionId: 'S1',
    awaiting: { kind: 'file', blockId: 'blk' },
    lastActivity: 1000,
  });
  const msg = {
    id: 'm',
    from: 'c@c.us',
    to: 'me',
    chatId: 'c@c.us',
    body: caption,
    type: 'image',
    timestamp: 0,
    fromMe: false,
    isGroup: false,
    media: { mimetype: 'image/png', filename: 'p.png', data: PNG.toString('base64') },
  } as IncomingMessage;

  await handleTurn(
    {
      cfg,
      client: new TypebotClient(fetchFn, cfg),
      store,
      lock: new KeyedAsyncLock(), canonicalId: async (_, id) => id,
      conversations,
      now: () => 1000,
      log: () => {},
    },
    'sess',
    'Engine',
    msg,
  );
  return { calls, sent, store };
}

test('file input, proxy branch: PUT raw bytes, then continueChat carries the returned fileUrl', async () => {
  const { calls, sent, store } = await runFileTurn([
    ok({ presignedUrl: 'https://typebot.io/api/uploads/tok', formData: {}, fileUrl: 'https://cdn/p.png' }),
    noBody(200),
    ok({
      sessionId: 'S1',
      messages: [{ id: 'm2', type: 'text', content: { type: 'markdown', markdown: 'Got it' } }],
      input: { id: 'blk2', type: 'text input' },
    }),
  ], 'Please check order 123');

  // fileSize must be the DECODED byte length. Base64 inflates by 4/3, so a mix-up is silently accepted by
  // the type system and rejected by a real presigned URL whose policy pins content-length.
  assert.equal(calls[0].url, 'https://typebot.io/api/v3/generate-upload-url');
  const gu = JSON.parse(calls[0].init!.body as string);
  assert.equal(gu.fileSize, PNG.length);
  assert.notEqual(gu.fileSize, PNG.toString('base64').length);
  assert.equal(gu.sessionId, 'S1');
  assert.equal(gu.blockId, 'blk');
  assert.match(gu.fileName, /^[0-9a-f]{8}-p\.png$/);
  assert.equal(gu.fileType, 'image/png');

  // The bytes reach the presigned URL intact.
  assert.equal(calls[1].url, 'https://typebot.io/api/uploads/tok');
  assert.equal(calls[1].init!.method, 'PUT');
  assert.deepEqual(Buffer.from(calls[1].init!.body as Uint8Array), PNG);

  // continueChat carries fileUrl from generate-upload-url — NOT presignedUrl, which is single-use.
  // A `file input` block's answer IS the file: Typebot validates message.text as the URL and rejects an
  // empty text with attachedFileUrls (verified against a live Typebot v3.17.2 instance).
  assert.equal(calls[2].url, 'https://typebot.io/api/v1/sessions/S1/continueChat');
  const cont = JSON.parse(calls[2].init!.body as string);
  assert.deepEqual(cont.message, { type: 'text', text: 'https://cdn/p.png' });

  // The next prompt reaches WhatsApp and the advanced state is persisted.
  assert.deepEqual(sent.map(s => s.text), ['Got it']);
  assert.equal((await store.get('sess:c@c.us'))?.awaiting.blockId, 'blk2');
});

test('file input, S3 branch: multipart POST with every policy field before the file part', async () => {
  const { calls, sent } = await runFileTurn([
    ok({
      presignedUrl: 'https://s3.example/bucket',
      formData: { key: 'uploads/p.png', policy: 'POLICY', 'x-amz-signature': 'SIG' },
      fileUrl: 'https://cdn/s3.png',
    }),
    noBody(204),
    ok({
      sessionId: 'S1',
      messages: [{ id: 'm2', type: 'text', content: { type: 'markdown', markdown: 'Received' } }],
    }),
  ]);

  const post = calls[1];
  assert.equal(post.url, 'https://s3.example/bucket');
  assert.equal(post.init!.method, 'POST');

  // latin1 keeps one byte per character, so string offsets are byte offsets.
  const raw = Buffer.from(post.init!.body as Uint8Array);
  const text = raw.toString('latin1');

  // The boundary announced in the header must be the one delimiting the body.
  const boundary = /boundary=(.+)$/.exec(post.init!.headers!['Content-Type'])![1];
  assert.ok(text.startsWith(`--${boundary}\r\n`));
  assert.ok(text.endsWith(`--${boundary}--\r\n`));

  // S3 rejects a presigned POST whose `file` part does not come last.
  const filePos = text.indexOf('name="file"');
  assert.ok(filePos !== -1);
  for (const name of ['key', 'policy', 'x-amz-signature']) {
    const pos = text.indexOf(`name="${name}"`);
    assert.ok(pos !== -1, `missing policy field ${name}`);
    assert.ok(pos < filePos, `policy field ${name} must precede the file part`);
  }

  // The attachment's bytes survive assembly unchanged.
  const marker = 'Content-Type: image/png\r\n\r\n';
  const start = text.indexOf(marker, filePos) + marker.length;
  assert.deepEqual(raw.subarray(start, start + PNG.length), PNG);

  const cont = JSON.parse(calls[2].init!.body as string);
  assert.deepEqual(cont.message, { type: 'text', text: 'https://cdn/s3.png' });
  assert.deepEqual(sent.map(s => s.text), ['Received']);
});

// Different construct from a `file input` block: here the flow is a TEXT input with attachments enabled,
// so the typed text is the answer and the upload rides along in attachedFileUrls. Conflating the two was
// the root cause of the file-input regression above — this scenario pins the other side of that branch so
// the two constructs can't be silently swapped again.
for (const caption of ['', 'Please check order 123', '  Please check order 123  ']) {
test(`text input attachment preserves caption ${JSON.stringify(caption)}`, async () => {
  const { fetchFn, calls } = recorder([
    ok({ presignedUrl: 'https://typebot.io/api/uploads/tok', formData: {}, fileUrl: 'https://cdn/p.png' }),
    noBody(200),
    ok({
      sessionId: 'S1',
      messages: [{ id: 'm2', type: 'text', content: { type: 'markdown', markdown: 'Got it' } }],
      input: { id: 'blk2', type: 'text input' },
    }),
  ]);
  const sent: ConversationSendEnvelope[] = [];
  const conversations: PluginConversationsCapability = { send: async e => void sent.push(e) };
  const store = new SessionStore(fakeStorage());
  await store.set('sess:c@c.us', {
    sessionId: 'S1',
    awaiting: { kind: 'text', blockId: 'blk', attachmentsEnabled: true },
    lastActivity: 1000,
  });
  const msg = {
    id: 'm',
    from: 'c@c.us',
    to: 'me',
    chatId: 'c@c.us',
    body: caption,
    type: 'image',
    timestamp: 0,
    fromMe: false,
    isGroup: false,
    media: { mimetype: 'image/png', filename: 'p.png', data: PNG.toString('base64') },
  } as IncomingMessage;

  await handleTurn(
    {
      cfg,
      client: new TypebotClient(fetchFn, cfg),
      store,
      lock: new KeyedAsyncLock(), canonicalId: async (_, id) => id,
      conversations,
      now: () => 1000,
      log: () => {},
    },
    'sess',
    'Engine',
    msg,
  );

  assert.equal(calls[2].url, 'https://typebot.io/api/v1/sessions/S1/continueChat');
  const cont = JSON.parse(calls[2].init!.body as string);
  assert.deepEqual(cont.message, { type: 'text', text: caption.trim(), attachedFileUrls: ['https://cdn/p.png'] });
  assert.deepEqual(sent.map(s => s.text), ['Got it']);
});
}

for (const scenario of [
  { name: 'audio-only voice note', type: 'voice', attachments: false, audioClip: true, expected: { type: 'audio', url: 'https://cdn/voice.ogg' } },
  { name: 'audio-only audio file', type: 'audio', attachments: false, audioClip: true, expected: { type: 'audio', url: 'https://cdn/voice.ogg' } },
  { name: 'attachments-only voice note', type: 'voice', attachments: true, audioClip: false, expected: { type: 'text', text: '', attachedFileUrls: ['https://cdn/voice.ogg'] } },
  { name: 'voice note with both permissions', type: 'voice', attachments: true, audioClip: true, expected: { type: 'audio', url: 'https://cdn/voice.ogg' } },
  { name: 'image with both permissions', type: 'image', body: 'Please check order 123', attachments: true, audioClip: true, expected: { type: 'text', text: 'Please check order 123', attachedFileUrls: ['https://cdn/voice.ogg'] } },
  // whatsapp-web.js gives a document without a caption its file name as the body.
  { name: 'document without a caption', type: 'document', body: 'upload', attachments: true, audioClip: false, expected: { type: 'text', text: '', attachedFileUrls: ['https://cdn/voice.ogg'] } },
]) {
  test(`text input maps ${scenario.name} to its Typebot message`, async () => {
    const { fetchFn, calls } = recorder([
      ok({ sessionId: 'S1', input: { id: 'blk', type: 'text input', options: { attachments: { isEnabled: scenario.attachments }, audioClip: { isEnabled: scenario.audioClip } } } }),
      ok({ presignedUrl: 'https://typebot.io/api/uploads/tok', formData: {}, fileUrl: 'https://cdn/voice.ogg' }),
      noBody(200),
      ok({}),
    ]);
    const store = new SessionStore(fakeStorage());
    const deps = {
      cfg, client: new TypebotClient(fetchFn, cfg), store, lock: new KeyedAsyncLock(),
      canonicalId: async (_: string, id: string) => id,
      conversations: { send: async () => {} }, now: () => 1000, log: () => {},
    };
    const msg = {
      id: 'm1', from: 'c@c.us', to: 'me', chatId: 'c@c.us', body: 'Hi', type: 'text',
      timestamp: 0, fromMe: false, isGroup: false,
    } as IncomingMessage;
    await handleTurn(deps, 'sess', 'Engine', msg);
    await handleTurn(deps, 'sess', 'Engine', {
      ...msg, id: 'm2', type: scenario.type, body: scenario.body ?? '',
      media: { mimetype: scenario.type === 'image' ? 'image/png' : 'audio/ogg; codecs=opus', filename: 'upload', data: PNG.toString('base64') },
    });
    assert.equal(calls.length, 4);
    assert.equal(calls[3].url, 'https://typebot.io/api/v1/sessions/S1/continueChat');
    assert.deepEqual(JSON.parse(calls[3].init!.body as string).message, scenario.expected);
    assert.equal(await store.get('sess:c@c.us'), null);
  });
}

// Typebot skips an optional file step on a continueChat with no message at all, as its web client's Skip
// button does. The key must be absent, not null: Typebot up to at least v3.0 declares it optional but not
// nullable and answers null with a 400, which the turn reads as an expired session and restarts the flow.
test('optional file step: replying with the skip label continues with no message at all', async () => {
  const { fetchFn, calls } = recorder([
    ok({
      messages: [{ id: 'm2', type: 'text', content: { type: 'markdown', markdown: 'Noted' } }],
      input: { id: 'blk2', type: 'text input' },
    }),
  ]);
  const sent: ConversationSendEnvelope[] = [];
  const conversations: PluginConversationsCapability = { send: async e => void sent.push(e) };
  const store = new SessionStore(fakeStorage());
  await store.set('sess:c@c.us', {
    sessionId: 'S1',
    awaiting: { kind: 'file', blockId: 'blk', skipLabel: 'Lewati' },
    lastActivity: 1000,
  });
  const msg = {
    id: 'm',
    from: 'c@c.us',
    to: 'me',
    chatId: 'c@c.us',
    body: ' lewati ',
    type: 'text',
    timestamp: 0,
    fromMe: false,
    isGroup: false,
  } as IncomingMessage;

  await handleTurn(
    {
      cfg,
      client: new TypebotClient(fetchFn, cfg),
      store,
      lock: new KeyedAsyncLock(), canonicalId: async (_, id) => id,
      conversations,
      now: () => 1000,
      log: () => {},
    },
    'sess',
    'Engine',
    msg,
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://typebot.io/api/v1/sessions/S1/continueChat');
  const body = JSON.parse(calls[0].init!.body as string);
  assert.equal('message' in body, false);
  assert.equal(body.textBubbleContentFormat, 'markdown');
  assert.deepEqual(sent.map(s => s.text), ['Noted']);
  assert.equal((await store.get('sess:c@c.us'))?.awaiting.blockId, 'blk2');
});
