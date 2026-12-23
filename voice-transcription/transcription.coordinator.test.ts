import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from '../types/openwa';
import { OpenAiSttClient, type SttResult, type SttProvider } from './openai-stt.client.ts';
import type { TranscriptionPayload } from './webhook.delivery.ts';
import {
  decodedBase64Size,
  TranscriptionCoordinator,
  KvStore,
  TranscriptionConfig,
  ChatSink,
  ChatDeliveryMode,
} from './transcription.coordinator.ts';

function makeStore(seed: Record<string, unknown> = {}): KvStore & { keys(): string[] } {
  const m = new Map<string, unknown>(Object.entries(seed));
  return {
    get: async <T>(k: string) => (m.has(k) ? (m.get(k) as T) : null),
    set: async (k, v) => void m.set(k, v),
    delete: async (k) => void m.delete(k),
    // Mirrors the host: list(prefix) filters for you, and a bare list() returns everything.
    list: async (prefix?: string) => [...m.keys()].filter((k) => !prefix || k.startsWith(prefix)),
    keys: () => [...m.keys()],
  };
}

function voiceMsg(over: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    id: 'm1',
    from: 'x@s.whatsapp.net',
    to: 'y@s.whatsapp.net',
    chatId: 'c1@s.whatsapp.net',
    body: '',
    type: 'voice',
    timestamp: 0,
    fromMe: false,
    isGroup: false,
    media: { mimetype: 'audio/ogg; codecs=opus', data: Buffer.from('AUDIO').toString('base64'), sizeBytes: 5 },
    ...over,
  };
}

interface FakeProvider extends SttProvider {
  calls: Array<{ audio: Uint8Array; mimetype: string }>;
}
type ChatSend =
  | { kind: 'sendText'; sessionId: string; chatId: string; text: string }
  | { kind: 'reply'; sessionId: string; chatId: string; quoted: string; text: string };

function setup(opts: {
  result?: SttResult;
  providerThrows?: boolean;
  deliveryThrows?: boolean;
  noDelivery?: boolean;
  chatDelivery?: ChatDeliveryMode;
  config?: Partial<TranscriptionConfig>;
  store?: KvStore;
  now?: () => number;
  /** The text the host refuses a chat message with. */
  chatRefusal?: () => string | undefined;
}) {
  const provider: FakeProvider = {
    calls: [],
    async transcribe(audio, mimetype) {
      this.calls.push({ audio, mimetype });
      if (opts.providerThrows) throw new Error('stt down');
      return opts.result ?? { text: 'hola', language: 'es' };
    },
  };
  const deliveries: TranscriptionPayload[] = [];
  const delivery = opts.noDelivery
    ? undefined
    : {
        async deliver(e: TranscriptionPayload) {
          deliveries.push(e);
          if (opts.deliveryThrows) throw new Error('hook 502');
        },
      };
  const chatSends: ChatSend[] = [];
  const send = (sent: ChatSend) => {
    const refusal = opts.chatRefusal?.();
    if (refusal) throw new Error(refusal);
    chatSends.push(sent);
  };
  const chat: ChatSink = {
    sendText: async (sessionId, chatId, text) => send({ kind: 'sendText', sessionId, chatId, text }),
    reply: async (sessionId, chatId, quoted, text) => send({ kind: 'reply', sessionId, chatId, quoted, text }),
  };
  const warns: string[] = [];
  const errors: string[] = [];
  const co = new TranscriptionCoordinator({
    provider,
    delivery,
    chat,
    chatDelivery: opts.chatDelivery ?? 'off',
    store: opts.store ?? makeStore(),
    config: { enabledMessageTypes: ['voice'], maxSizeBytes: 1000, maxPerHour: 100, ...opts.config },
    providerLabel: 'faster-whisper',
    model: 'small',
    logger: {
      warn: (m, meta) => {
        warns.push(m);
        if (meta?.error) errors.push(String(meta.error));
      },
    },
    now: opts.now,
  });
  return { co, provider, deliveries, chatSends, warns, errors };
}

const settle = () => new Promise<void>(resolve => setImmediate(resolve));

/** Makes the speech calls of `provider` last until the test ends them. */
function holdCalls(provider: FakeProvider) {
  const open: Array<() => void> = [];
  provider.transcribe = (audio, mimetype) => {
    provider.calls.push({ audio, mimetype });
    return new Promise(resolve => open.push(() => resolve({ text: 'hola' })));
  };
  const finish = async (count = 1) => {
    for (let i = 0; i < count; i++) {
      open.shift()?.();
      await settle();
    }
  };
  return { open, finish };
}

test('transcribes a voice note and delivers a completed event with decoded audio + payload', async () => {
  const { co, provider, deliveries, chatSends } = setup({});
  await co.handle('s1', voiceMsg());
  assert.equal(provider.calls.length, 1);
  assert.deepEqual([...provider.calls[0].audio], [...Buffer.from('AUDIO')]);
  assert.equal(provider.calls[0].mimetype, 'audio/ogg; codecs=opus');
  assert.deepEqual(deliveries[0], {
    event: 'message.transcription',
    sessionId: 's1',
    messageId: 'm1',
    chatId: 'c1@s.whatsapp.net',
    status: 'completed',
    source: 'speech-to-text',
    untrusted: true,
    transcription: { text: 'hola', language: 'es', provider: 'faster-whisper', model: 'small' },
  });
  assert.equal(chatSends.length, 0); // chatDelivery off by default
});

test('skips a non-enabled message type — no STT, no event', async () => {
  const { co, provider, deliveries } = setup({});
  await co.handle('s1', voiceMsg({ type: 'image' }));
  assert.equal(provider.calls.length, 0);
  assert.equal(deliveries.length, 0);
});

test('skips self-sent, status broadcast, newsletter, and broadcast voice notes', async () => {
  const { co, provider, deliveries } = setup({});
  await co.handle('s1', voiceMsg({ id: 'm-self', fromMe: true }));
  await co.handle('s1', voiceMsg({ id: 'm-status', isStatusBroadcast: true }));
  await co.handle('s1', voiceMsg({ id: 'm-news', chatId: '1203630@newsletter' }));
  await co.handle('s1', voiceMsg({ id: 'm-bcast', chatId: 'status@broadcast' }));
  assert.equal(provider.calls.length, 0);
  assert.equal(deliveries.length, 0);
});

// Up to OpenWA 0.23.3 a voice note whose download failed arrives without `media`.
test('a voice note without its audio is reported, and a file that is no audio is not', async () => {
  const { co, provider, deliveries } = setup({ config: { enabledMessageTypes: ['voice', 'document'] } });
  await co.handle('s1', voiceMsg({ id: 'a', media: undefined }));
  await co.handle('s1', voiceMsg({ id: 'b', media: { mimetype: '', data: 'T2dn' } }));
  assert.deepEqual(deliveries.map(d => [d.messageId, d.status, d.reason]), [
    ['a', 'skipped', 'media_unavailable'],
    ['b', 'skipped', 'media_unavailable'],
  ]);
  await co.handle('s1', voiceMsg({ id: 'c', type: 'document', media: { mimetype: 'application/pdf', data: 'T2dn' } }));
  assert.equal(deliveries.length, 2);
  assert.equal(provider.calls.length, 0);
});

test('emits a skipped event when media was omitted over the inbound cap', async () => {
  const { co, provider, deliveries } = setup({});
  await co.handle('s1', voiceMsg({ media: { mimetype: 'audio/ogg', omitted: true, sizeBytes: 99999999 } }));
  assert.equal(provider.calls.length, 0);
  assert.equal(deliveries[0].status, 'skipped');
  assert.equal(deliveries[0].reason, 'media_unavailable');
});

test('emits a skipped event when the audio exceeds maxSizeBytes', async () => {
  const { co, provider, deliveries } = setup({ config: { maxSizeBytes: 3 } }); // 'AUDIO' decodes to 5 bytes
  await co.handle('s1', voiceMsg());
  assert.equal(provider.calls.length, 0);
  assert.equal(deliveries[0].status, 'skipped');
  assert.equal(deliveries[0].reason, 'too_large');
});

test('idempotency: the same messageId is processed once (one STT call, one event)', async () => {
  const { co, provider, deliveries } = setup({});
  await co.handle('s1', voiceMsg());
  await co.handle('s1', voiceMsg()); // re-fire
  assert.equal(provider.calls.length, 1);
  assert.equal(deliveries.length, 1);
});

test('rate limit: emits a skipped event once maxPerHour is reached, with no more STT', async () => {
  const { co, provider, deliveries } = setup({ config: { maxPerHour: 2 }, now: () => 0 });
  for (const id of ['a', 'b', 'c']) await co.handle('s1', voiceMsg({ id }));
  assert.equal(provider.calls.length, 2);
  assert.equal(deliveries[deliveries.length - 1].status, 'skipped');
  assert.equal(deliveries[deliveries.length - 1].reason, 'rate_limited');
});

test('emits a skipped event when the transcript is empty/whitespace', async () => {
  const { co, deliveries } = setup({ result: { text: '   ' } });
  await co.handle('s1', voiceMsg());
  assert.equal(deliveries[0].status, 'skipped');
  assert.equal(deliveries[0].reason, 'empty');
});

test('emits a failed event (and never throws) when STT errors', async () => {
  const { co, deliveries, warns } = setup({ providerThrows: true });
  await assert.doesNotReject(co.handle('s1', voiceMsg()));
  assert.equal(deliveries[0].status, 'failed');
  assert.ok(warns.length >= 1);
});

test('fail-open: a delivery error is swallowed and warned', async () => {
  const { co, warns } = setup({ deliveryThrows: true });
  await assert.doesNotReject(co.handle('s1', voiceMsg()));
  assert.ok(warns.length >= 1);
});

test('chatDelivery=self sends the transcript to the bot own number (msg.to)', async () => {
  const { co, chatSends } = setup({ chatDelivery: 'self' });
  await co.handle('s1', voiceMsg());
  assert.deepEqual(chatSends[0], { kind: 'sendText', sessionId: 's1', chatId: 'y@s.whatsapp.net', text: 'hola' });
});

test('chatDelivery=reply quote-replies in the original chat', async () => {
  const { co, chatSends } = setup({ chatDelivery: 'reply' });
  await co.handle('s1', voiceMsg());
  assert.deepEqual(chatSends[0], {
    kind: 'reply',
    sessionId: 's1',
    chatId: 'c1@s.whatsapp.net',
    quoted: 'm1',
    text: 'hola',
  });
});

test('chat delivery does not fire for a skipped/failed outcome', async () => {
  const { co, chatSends } = setup({ chatDelivery: 'self', config: { maxSizeBytes: 3 } }); // oversize → skipped
  await co.handle('s1', voiceMsg());
  assert.equal(chatSends.length, 0);
});

test('works chat-only when no webhook delivery is configured', async () => {
  const { co, chatSends } = setup({ noDelivery: true, chatDelivery: 'self' });
  await assert.doesNotReject(co.handle('s1', voiceMsg()));
  assert.equal(chatSends.length, 1);
});

test('a webhook delivery failure does not suppress the in-chat transcript delivery', async () => {
  // The two sinks are independent: a 502 from the delivery webhook must not swallow the chat send.
  const { co, chatSends, warns } = setup({ deliveryThrows: true, chatDelivery: 'self' });
  await assert.doesNotReject(co.handle('s1', voiceMsg()));
  assert.equal(chatSends.length, 1);   // chat sink still fired despite the webhook failure
  assert.ok(warns.length >= 1);        // the webhook failure is still warned
});

// ── Storage growth (1.1.0) ──────────────────────────────────────────────────────────────────────────
// Before host 0.26.0 the host re-stats every one of a plugin's storage keys on EVERY write. Pre-1.1.0 this plugin wrote one
// never-deleted key per transcribed voice note plus one per session per hour, so each write cost more
// than the last, forever.

test('storage keys stay bounded at one dedup list + one rate counter per session', async () => {
  const store = makeStore();
  const { co } = setup({ store, config: { maxPerHour: 10_000 } });
  for (let i = 0; i < 200; i++) await co.handle('s1', voiceMsg({ id: `m${i}` }));
  assert.deepEqual(store.keys().sort(), ['rate:s1', 'seen:s1']);
});

test('the dedup list is capped, and still dedups within its window', async () => {
  const store = makeStore();
  const { co, provider } = setup({ store, config: { maxPerHour: 10_000 } });
  for (let i = 0; i < 600; i++) await co.handle('s1', voiceMsg({ id: `m${i}` }));
  const seen = (await store.get<string[]>('seen:s1'))!;
  assert.ok(seen.length <= 500, `dedup list grew to ${seen.length}`);
  const before = provider.calls.length;
  await co.handle('s1', voiceMsg({ id: 'm599' })); // the most recent id is still remembered
  assert.equal(provider.calls.length, before, 'a recently-seen message must not be transcribed again');
});

test('the hourly counter reuses one key across hours instead of leaving one behind per hour', async () => {
  const store = makeStore();
  let hour = 0;
  const { co, provider } = setup({ store, config: { maxPerHour: 1 }, now: () => hour * 3_600_000 });
  await co.handle('s1', voiceMsg({ id: 'a' }));
  await co.handle('s1', voiceMsg({ id: 'b' })); // over the cap in the same hour
  assert.equal(provider.calls.length, 1);
  hour = 1; // next hour: the budget resets, and no second rate key appears
  await co.handle('s1', voiceMsg({ id: 'c' }));
  assert.equal(provider.calls.length, 2);
  assert.equal(store.keys().filter(k => k.startsWith('rate:')).length, 1);
});

test('pre-1.1.0 per-message dedup keys are swept away as transcriptions run', async () => {
  const legacy: Record<string, unknown> = {};
  for (let i = 0; i < 60; i++) legacy[`seen:s1:old${i}`] = 1;
  const store = makeStore(legacy);
  const { co } = setup({ store, config: { maxPerHour: 10_000 } });
  for (let i = 0; i < 3; i++) await co.handle('s1', voiceMsg({ id: `m${i}` }));
  assert.equal(store.keys().filter(k => k.startsWith('seen:s1:')).length, 0, 'legacy keys should be gone');
  assert.ok(store.keys().includes('seen:s1'), 'the new dedup list survives the sweep');
});

// ── Size guard (1.1.0) ──────────────────────────────────────────────────────────────────────────────
// Checked before decoding: decoding first materialized an oversized note as a Buffer on top of the
// base64 string already in memory, against a 256 MB worker heap the host does not respawn.

test('oversized audio is skipped without ever being decoded', async () => {
  const { co, provider, deliveries } = setup({ config: { maxSizeBytes: 10 } });
  const big = { media: { mimetype: 'audio/ogg', data: Buffer.alloc(5000).toString('base64') } };
  await co.handle('s1', voiceMsg(big as Partial<IncomingMessage>));
  assert.equal(provider.calls.length, 0);
  assert.equal(deliveries[0].status, 'skipped');
  assert.equal(deliveries[0].reason, 'too_large');
});

// Padding matters: the naive floor(len/4)*3 - pad form under-counts UNPADDED base64, which would let an
// oversized note through the guard instead of failing safe.
test('decodedBase64Size is exact for padded and unpadded input', () => {
  for (const raw of ['A', 'AB', 'ABC', 'ABCD', 'ABCDE', '', 'hello world!!']) {
    const b64 = Buffer.from(raw).toString('base64');
    assert.equal(decodedBase64Size(b64), Buffer.byteLength(raw), `padded: ${JSON.stringify(raw)}`);
    const unpadded = b64.replace(/=+$/, '');
    assert.equal(decodedBase64Size(unpadded), Buffer.byteLength(raw), `unpadded: ${JSON.stringify(raw)}`);
  }
});

test('audio exactly at the limit is still transcribed', async () => {
  const raw = Buffer.alloc(300, 7);
  const { co, provider } = setup({ config: { maxSizeBytes: raw.byteLength } });
  await co.handle('s1', voiceMsg({ media: { mimetype: 'audio/ogg', data: raw.toString('base64') } }));
  assert.equal(provider.calls.length, 1, 'a note exactly at maxSizeBytes must not be rejected');
});

// Regression: the dedup claim is a read-modify-write over ONE list per session, and handle() is floated
// off the hook — so a burst of voice notes interleaved and the last writer overwrote the others' ids.
// Each lost id is a second paid STT call and, with chatDelivery 'reply', a duplicate transcript the
// CONTACT sees. The pre-1.1.0 one-key-per-note scheme had no such window.
test('a concurrent burst of voice notes claims every id exactly once', async () => {
  const inner = makeStore();
  const tick = () => new Promise(r => setTimeout(r, 1));
  const slow: KvStore & { keys(): string[] } = {
    get: async <T>(k: string) => { await tick(); return inner.get<T>(k); },
    set: async (k, v) => { await tick(); return inner.set(k, v); },
    delete: k => inner.delete(k),
    list: p => inner.list(p),
    keys: () => inner.keys(),
  };
  const { co, provider } = setup({ store: slow, config: { maxPerHour: 10_000 } });
  const ids = ['a', 'b', 'c', 'd'];
  await Promise.all(ids.map(id => co.handle('s1', voiceMsg({ id }))));

  assert.equal(provider.calls.length, 4, 'each note transcribed once');
  const seen = (await slow.get<Array<[string, number]>>('seen:s1')) ?? [];
  assert.deepEqual(seen.map(([id]) => id).sort(), ids, 'every id retained — a lost one re-transcribes on redelivery');

  // Replaying the burst must now be a complete no-op.
  await Promise.all(ids.map(id => co.handle('s1', voiceMsg({ id }))));
  assert.equal(provider.calls.length, 4, 'no duplicate STT call on redelivery');
});

// The pre-1.1.0 rate counter was `rate:<sid>:<hour>` — one key per hour, also never deleted. Sweeping
// only the `seen:` family would leave a year-old install with ~8760 counter keys: exactly the per-write
// stat cost the sweep exists to remove.
test('sweepAllLegacy clears the old keys of every session, including one that gets no further note', async () => {
  const store = makeStore({
    'seen:s1': ['m1'],
    'rate:s1': { bucket: 1, count: 1 },
    'seen:s1:old': 1,
    'seen:s2:old': 1,
    'rate:s2:400000': 5,
    'other:x': 1,
  });
  const { co } = setup({ store });
  await co.sweepAllLegacy();
  assert.deepEqual(store.keys().sort(), ['other:x', 'rate:s1', 'seen:s1']);
});

test('the legacy sweep clears the old hourly rate keys too', async () => {
  const legacy: Record<string, unknown> = {};
  for (let i = 0; i < 30; i++) legacy[`seen:s1:old${i}`] = 1;
  for (let i = 0; i < 30; i++) legacy[`rate:s1:${400000 + i}`] = 5;
  const store = makeStore(legacy);
  const { co } = setup({ store, config: { maxPerHour: 10_000 } });
  for (let i = 0; i < 4; i++) await co.handle('s1', voiceMsg({ id: `m${i}` }));
  assert.equal(store.keys().filter(k => k.startsWith('seen:s1:')).length, 0, 'legacy dedup keys gone');
  assert.equal(store.keys().filter(k => k.startsWith('rate:s1:')).length, 0, 'legacy rate keys gone');
  assert.ok(store.keys().includes('seen:s1'), 'the 1.1.0 dedup list survives');
  assert.ok(store.keys().includes('rate:s1'), 'the 1.1.0 rate key survives');
});

const DAY = 24 * 60 * 60 * 1000;

test('expireSeen forgets ids three days after they were recorded, in every session, with no further note', async () => {
  let now = 1_758_000_000_000;
  const store = makeStore({
    'seen:s1': [['fresh', now - DAY], ['stale', now - 3 * DAY - 1]],
    'seen:s2': [['gone', now - 4 * DAY]],
    'seen:s3:legacy': 1,
    'rate:s2': { bucket: 1, count: 1 },
  });
  const { co, provider } = setup({ store, now: () => now });
  await co.expireSeen();
  assert.deepEqual(await store.get('seen:s1'), [['fresh', now - DAY]]);
  assert.ok(!store.keys().includes('seen:s2'), 'a list left empty is deleted');
  assert.ok(store.keys().includes('seen:s3:legacy'), 'old-format keys are left to sweepAllLegacy');
  assert.ok(store.keys().includes('rate:s2'), 'the rate counter holds no message id and stays');
  await co.handle('s1', voiceMsg({ id: 'fresh' }));
  assert.equal(provider.calls.length, 0, 'an id inside its window still dedups');
  now += 2 * DAY + 1;
  await co.expireSeen();
  assert.ok(!store.keys().includes('seen:s1'));
});

test('a list written before ids carried a time still dedups, and its ids expire three days after the first sweep', async () => {
  let now = 1_758_000_000_000;
  const store = makeStore({ 'seen:s1': ['old-1', 'old-2'] });
  const { co, provider } = setup({ store, now: () => now, config: { maxPerHour: 10_000 } });
  await co.handle('s1', voiceMsg({ id: 'old-1' }));
  assert.equal(provider.calls.length, 0, 'a redelivered note recorded by the previous version is not transcribed again');
  await co.expireSeen();
  assert.deepEqual(await store.get('seen:s1'), [['old-1', now], ['old-2', now]]);
  now += 3 * DAY;
  await co.expireSeen();
  assert.ok(!store.keys().includes('seen:s1'));
});

test('the claim drops ids past their window and keeps the list in its dated form', async () => {
  let now = 1_758_000_000_000;
  const store = makeStore();
  const { co } = setup({ store, now: () => now, config: { maxPerHour: 10_000 } });
  await co.handle('s1', voiceMsg({ id: 'a' }));
  now += 3 * DAY;
  await co.handle('s1', voiceMsg({ id: 'b' }));
  assert.deepEqual(await store.get('seen:s1'), [['b', now]]);
});

// Up to OpenWA 0.41.3 a list() that fails resolves []. Retiring on a single empty listing would
// therefore strand the legacy keys forever on one transient failure — the very thing being fixed.
test('the sweep does not retire on a single empty listing', async () => {
  const store = makeStore();
  let listCalls = 0;
  const flaky: KvStore & { keys(): string[] } = {
    ...store,
    list: async (p?: string) => { listCalls++; return listCalls <= 2 ? [] : store.list(p); },
  };
  const { co } = setup({ store: flaky, config: { maxPerHour: 10_000 } });
  await co.handle('s1', voiceMsg({ id: 'a' }));
  const afterFirst = listCalls;
  await co.handle('s1', voiceMsg({ id: 'b' }));
  assert.ok(listCalls > afterFirst, 'a second pass still runs after one clean-looking listing');
});

// Regression: the per-session claim chain must survive a coordinator rebuild. The plugin rebuilds the
// coordinator whenever the resolved config signature changes, which with per-session config can be every
// message — an instance-scoped chain handed each rebuild a fresh empty map and silently undid the
// serialization the previous release added.
test('the dedup claim stays serialized across coordinator rebuilds', async () => {
  const inner = makeStore();
  const tick = () => new Promise(r => setTimeout(r, 1));
  const slow: KvStore & { keys(): string[] } = {
    get: async <T>(k: string) => { await tick(); return inner.get<T>(k); },
    set: async (k, v) => { await tick(); return inner.set(k, v); },
    delete: k => inner.delete(k), list: p => inner.list(p), keys: () => inner.keys(),
  };
  const ids = ['a', 'b', 'c', 'd'];
  // Every note handled by its OWN freshly built coordinator, as a per-session config override causes.
  await Promise.all(ids.map(id => setup({ store: slow, config: { maxPerHour: 10_000 } }).co.handle('s1', voiceMsg({ id }))));
  const seen = (await slow.get<Array<[string, number]>>('seen:s1')) ?? [];
  assert.deepEqual(seen.map(([id]) => id).sort(), ids, 'a rebuild must not reset the claim chain');
});

// Regression: the sweep must never retire itself. Up to OpenWA 0.41.3 a list() that fails resolves [], so an
// empty listing cannot be told apart from a failed one — any retirement rule built on it strands the very
// keys the sweep exists to remove.
test('a transient list() failure does not stop the legacy sweep for good', async () => {
  const store = makeStore({ 'seen:s1:legacy-1': 1 });
  let broken = true;
  const flaky: KvStore & { keys(): string[] } = {
    ...store,
    list: async (p?: string) => (broken ? [] : store.list(p)),
  };
  const { co } = setup({ store: flaky, config: { maxPerHour: 10_000 } });
  await co.handle('s1', voiceMsg({ id: 'm1' }));      // listing broken → nothing swept
  assert.ok(store.keys().includes('seen:s1:legacy-1'), 'still there while storage is broken');
  broken = false;
  await co.handle('s1', voiceMsg({ id: 'm2' }));      // storage recovers → sweep must still run
  assert.ok(!store.keys().includes('seen:s1:legacy-1'), 'the sweep resumed after the transient failure');
});

// ── Late delivery (1.3.0) ───────────────────────────────────────────────────────────────────────────
// From OpenWA 0.23.6 a Baileys session delivers, after it reconnects, the voice notes WhatsApp queued while
// it was disconnected, each with its original send time. A quote-reply to one of those lands in the chat
// long after the conversation moved on.

const NOW = 1_758_000_000_000;

test('a late voice note is transcribed for the webhook but not quote-replied', async () => {
  const { co, provider, deliveries, chatSends } = setup({ chatDelivery: 'reply', now: () => NOW });
  await co.handle('s1', voiceMsg({ timestamp: NOW / 1000 - 600 }));
  assert.equal(provider.calls.length, 1);
  assert.equal(deliveries[0].status, 'completed');
  assert.equal(deliveries[0].timestamp, NOW / 1000 - 600);
  assert.deepEqual(chatSends, []);
});

test('with a quote-reply as the only sink, a late note is not sent to speech-to-text', async () => {
  const { co, provider, chatSends, warns } = setup({ chatDelivery: 'reply', noDelivery: true, now: () => NOW });
  await co.handle('s1', voiceMsg({ timestamp: NOW / 1000 - 600 }));
  assert.equal(provider.calls.length, 0);
  assert.deepEqual(chatSends, []);
  assert.ok(warns.includes('Transcription skipped: late'), warns.join(' | '));
});

test("the webhook event carries the note's send time", async () => {
  const live = setup({ now: () => NOW });
  await live.co.handle('s1', voiceMsg({ timestamp: NOW / 1000 }));
  assert.equal(live.deliveries[0].timestamp, NOW / 1000);
  const big = setup({ config: { maxSizeBytes: 3 }, now: () => NOW }); // 'AUDIO' decodes to 5 bytes
  await big.co.handle('s1', voiceMsg({ timestamp: NOW / 1000 }));
  assert.equal(big.deliveries[0].reason, 'too_large');
  assert.equal(big.deliveries[0].timestamp, NOW / 1000);
});

test('a late note still reaches the self note, and a fresh one is still quote-replied', async () => {
  // With no webhook, the self note is the only copy, so a late note must still be transcribed for it.
  const self = setup({ chatDelivery: 'self', noDelivery: true, now: () => NOW });
  await self.co.handle('s1', voiceMsg({ timestamp: NOW / 1000 - 600 }));
  assert.deepEqual(self.chatSends, [{ kind: 'sendText', sessionId: 's1', chatId: 'y@s.whatsapp.net', text: 'hola' }]);
  // Exactly five minutes old, and a send time well ahead of the gateway clock, both still count as fresh.
  for (const timestamp of [NOW / 1000 - 300, NOW / 1000 + 600]) {
    const fresh = setup({ chatDelivery: 'reply', noDelivery: true, now: () => NOW });
    await fresh.co.handle('s1', voiceMsg({ timestamp }));
    assert.equal(fresh.chatSends.length, 1, `timestamp ${timestamp}`);
    assert.equal(fresh.chatSends[0].kind, 'reply');
  }
});

test('redacts credentials and query tokens in STT and webhook error logs and outbound failure reasons', async () => {
  const deliveries: TranscriptionPayload[] = [];
  const warns: string[] = [];
  const co = new TranscriptionCoordinator({
    provider: {
      async transcribe() {
        throw new Error('refused https://user:mySecretPass@stt.local/v1/audio/transcriptions?key=secretKey123');
      },
    },
    delivery: {
      async deliver(p) {
        deliveries.push(p);
        throw new Error('webhook failed at https://hooks.example.com/ingest?token=hookToken999#sec');
      },
    },
    chatDelivery: 'off',
    store: makeStore(),
    config: { enabledMessageTypes: ['voice'], maxSizeBytes: 1000, maxPerHour: 10 },
    providerLabel: 'faster-whisper',
    model: 'small',
    logger: { warn: (m, meta) => warns.push(`${m} ${JSON.stringify(meta ?? {})}`) },
  });

  await co.handle('s1', voiceMsg());
  assert.equal(deliveries.length, 1);
  assert.ok(!deliveries[0].reason?.includes('mySecretPass'), `leaked password in reason: ${deliveries[0].reason}`);
  assert.ok(!deliveries[0].reason?.includes('secretKey123'), `leaked query key in reason: ${deliveries[0].reason}`);
  const combinedLogs = warns.join('\n');
  assert.ok(!combinedLogs.includes('mySecretPass'), `leaked password in logs: ${combinedLogs}`);
  assert.ok(!combinedLogs.includes('secretKey123'), `leaked STT query key in logs: ${combinedLogs}`);
  assert.ok(!combinedLogs.includes('hookToken999'), `leaked webhook token in logs: ${combinedLogs}`);
  // The reason passes through the redaction more than once; it must come out the same as a single pass.
  assert.equal(deliveries[0].reason, 'refused https://***@stt.local/v1/audio/transcriptions?[redacted]');
});

test('bounds seen and rate storage keys to <= 184 UTF-8 bytes', async () => {
  const keysWritten: string[] = [];
  const base = makeStore();
  const checkedStore: KvStore = {
    get: (k) => {
      assert.ok(Buffer.byteLength(k, 'utf8') <= 184, `get key > 184 bytes: ${Buffer.byteLength(k, 'utf8')}`);
      return base.get(k);
    },
    set: (k, v) => {
      assert.ok(Buffer.byteLength(k, 'utf8') <= 184, `set key > 184 bytes: ${Buffer.byteLength(k, 'utf8')}`);
      keysWritten.push(k);
      return base.set(k, v);
    },
    delete: (k) => base.delete(k),
    list: (p) => base.list(p),
  };
  const { co, deliveries } = setup({ store: checkedStore });
  const longUtf8Session = 'sesi-' + 'あ'.repeat(80);
  await co.handle(longUtf8Session, voiceMsg({ id: 'm-utf8' }));
  assert.equal(deliveries[0]?.status, 'completed');
  assert.equal(keysWritten.length, 2);
});

test('bounded seen and rate keys survive sweepAllLegacy and expire cleanly in expireSeen', async () => {
  let now = 1_758_000_000_000;
  const store = makeStore();
  const { co } = setup({ store, now: () => now, config: { maxPerHour: 10_000 } });
  const longUtf8Session = 'sesi-' + 'あ'.repeat(80);
  assert.ok(Buffer.byteLength(longUtf8Session, 'utf8') > 184);

  await co.handle(longUtf8Session, voiceMsg({ id: 'm-utf8-1' }));
  const seenKeyBefore = store.keys().find((k) => k.startsWith('seen:'));
  const rateKeyBefore = store.keys().find((k) => k.startsWith('rate:'));
  assert.ok(seenKeyBefore, 'bounded seen key should be stored');
  assert.ok(rateKeyBefore, 'bounded rate key should be stored');

  await co.sweepAllLegacy();
  assert.ok(store.keys().includes(seenKeyBefore), 'bounded seen key must survive sweepAllLegacy');
  assert.ok(store.keys().includes(rateKeyBefore), 'bounded rate key must survive sweepAllLegacy');

  now += 3 * DAY + 1;
  await co.expireSeen();
  assert.ok(!store.keys().includes(seenKeyBefore), 'bounded seen key should be removed after TTL');
  assert.ok(store.keys().includes(rateKeyBefore), 'bounded rate key must remain after expireSeen');
});

test('expireSeen and handle serialize on hashed seen keys without dropping concurrent claims', async () => {
  const now = 1_758_000_000_000;
  const inner = makeStore();
  const tick = () => new Promise((r) => setTimeout(r, 2));
  const slow: KvStore & { keys(): string[] } = {
    get: async <T>(k: string) => {
      await tick();
      return inner.get<T>(k);
    },
    set: async (k, v) => {
      await tick();
      return inner.set(k, v);
    },
    delete: async (k) => {
      await tick();
      return inner.delete(k);
    },
    list: (p) => inner.list(p),
    keys: () => inner.keys(),
  };
  const { co } = setup({ store: slow, now: () => now, config: { maxPerHour: 10_000 } });
  const longUtf8Session = 'sesi-' + 'あ'.repeat(80);
  await co.handle(longUtf8Session, voiceMsg({ id: 'm-initial' }));
  const seenKey = slow.keys().find((k) => k.startsWith('seen:'));
  assert.ok(seenKey);

  // Make the existing entry expired so expireSeen deletes it while handle claims m-concurrent.
  await inner.set(seenKey, [['m-expired', now - 4 * DAY]]);

  await Promise.all([
    co.expireSeen(),
    co.handle(longUtf8Session, voiceMsg({ id: 'm-concurrent' })),
  ]);

  const seen = (await inner.get<Array<[string, number]>>(seenKey)) ?? [];
  assert.deepEqual(
    seen.map(([id]) => id),
    ['m-concurrent'],
    'concurrent expireSeen must not delete or overwrite a claim on the same hashed seen key',
  );
});

test('handles empty msg.id without poisoning seen or quoting empty id, and blocks group JIDs on chatDelivery=self', async () => {
  const { co, provider, chatSends } = setup({ chatDelivery: 'reply', noDelivery: true });
  await co.handle('s1', voiceMsg({ id: '' }));
  await co.handle('s1', voiceMsg({ id: '' }));
  assert.equal(provider.calls.length, 2, 'empty id must not poison seen for subsequent id-less notes');
  assert.equal(chatSends.length, 2);
  assert.ok(chatSends.every((s) => s.kind === 'sendText'), 'empty id falls back to sendText instead of reply with empty messageId');

  const selfGroup = setup({ chatDelivery: 'self', noDelivery: true });
  await selfGroup.co.handle('s1', voiceMsg({ id: 'g1', to: '1203630111@g.us', isGroup: true }));
  await selfGroup.co.handle('s1', voiceMsg({ id: 'g2', to: '' }));
  assert.equal(selfGroup.chatSends.length, 0, 'chatDelivery=self must never post into a group or empty recipient');
});

test('emits a failed webhook event instead of dropping silently when storage quota rejects seen or rate writes', async () => {
  const quotaStore: KvStore = {
    get: async () => null,
    set: async () => {
      throw new Error('Plugin storage quota exceeded (50 MiB)');
    },
    delete: async () => {},
    list: async () => [],
  };
  const { co, provider, deliveries } = setup({ store: quotaStore });
  await co.handle('s1', voiceMsg({ id: 'm-quota' }));
  assert.equal(provider.calls.length, 0, 'must fail closed before paid STT call when storage write fails');
  assert.equal(deliveries.length, 1, 'webhook must still receive a failed event');
  assert.equal(deliveries[0].status, 'failed');
});

// ── More notes than the backend can take (1.3.20) ────────────────────────────────────────────────────

test('four notes are at the backend at once, whichever session they are for, and the others follow in order', async () => {
  const { co, provider, deliveries } = setup({});
  const { finish } = holdCalls(provider);
  const all = [0, 1, 2, 3, 4, 5, 6].map(i => co.handle(`s${i % 2}`, voiceMsg({ id: `m${i}` })));
  await settle();
  assert.equal(provider.calls.length, 4);
  await finish();
  assert.equal(provider.calls.length, 5);
  await finish(6);
  await Promise.all(all);
  assert.deepEqual(deliveries.map(d => d.messageId), ['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6']);
  assert.ok(deliveries.every(d => d.status === 'completed'));
});

test('a note over the hundred that can wait is reported as queue_full, and the places come back', async () => {
  const { co, provider, deliveries } = setup({ config: { maxPerHour: 1000 } });
  const { finish } = holdCalls(provider);
  const all = Array.from({ length: 102 }, (_, i) => co.handle('s1', voiceMsg({ id: `m${i}` })));
  await settle();
  assert.deepEqual(deliveries.map(d => [d.messageId, d.status, d.reason]), [
    ['m100', 'skipped', 'queue_full'],
    ['m101', 'skipped', 'queue_full'],
  ]);
  await finish(100);
  await Promise.all(all);
  assert.equal(deliveries.filter(d => d.status === 'completed').length, 100);
  const last = co.handle('s1', voiceMsg({ id: 'after' }));
  await settle();
  await finish();
  await last;
  assert.equal(deliveries.at(-1)?.status, 'completed');
});

test('the audio held is bounded too, but the largest note is taken while no other one is held', async () => {
  const { co, provider, deliveries } = setup({ config: { maxSizeBytes: 100 * 1024 * 1024 } });
  const { finish } = holdCalls(provider);
  const audio = (megabytes: number) => ({ mimetype: 'audio/ogg', data: 'A'.repeat(megabytes * 1024 * 1024) });
  const all = [1, 2, 3, 4].map(i => co.handle('s1', voiceMsg({ id: `m${i}`, media: audio(21) })));
  await settle();
  assert.deepEqual(deliveries.map(d => [d.messageId, d.reason]), [['m4', 'queue_full']]);
  await finish(3);
  await Promise.all(all);
  const large = co.handle('s1', voiceMsg({ id: 'large', media: audio(70) }));
  await settle();
  assert.equal(provider.calls.length, 4);
  await finish();
  await large;
});

test('a note that has waited past the age limit is not quote-replied, nor transcribed for that reply alone', async () => {
  for (const noDelivery of [true, false]) {
    let now = NOW;
    const { co, provider, deliveries, chatSends, warns } = setup({ chatDelivery: 'reply', noDelivery, now: () => now });
    const { finish } = holdCalls(provider);
    // The last note has no send time; its wait counts from its arrival.
    const all = [1, 2, 3, 4, 5, 6].map(i =>
      co.handle('s1', voiceMsg({ id: `m${i}`, timestamp: i === 6 ? 0 : NOW / 1000 })),
    );
    await settle();
    now += 5 * 60_000 + 1;
    await finish(6);
    await Promise.all(all);
    assert.deepEqual(chatSends.map(c => c.kind === 'reply' && c.quoted), ['m1', 'm2', 'm3', 'm4']);
    assert.equal(provider.calls.length, noDelivery ? 4 : 6);
    assert.equal(deliveries.filter(d => d.status === 'completed').length, noDelivery ? 0 : 6);
    assert.equal(warns.filter(w => w === 'Transcription skipped: late').length, noDelivery ? 2 : 0);
  }
});

test('a call the host has no room for is made again, and the note counts once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = makeStore();
  const { co, provider, deliveries } = setup({ store });
  let refusals = 2;
  provider.transcribe = async () => {
    if (refusals-- > 0) throw new Error('too many concurrent plugin net.fetch calls (max 16); retry shortly');
    return { text: 'hola' };
  };
  const done = co.handle('s1', voiceMsg());
  for (let i = 0; i < 2; i++) {
    await settle();
    t.mock.timers.tick(250);
  }
  await done;
  assert.equal(deliveries[0].status, 'completed');
  assert.equal((await store.get<{ count: number }>('rate:s1'))?.count, 1);
});

test('a note that never left for the backend does not use up the hourly cap', async () => {
  let now = NOW;
  let requests = 0;
  let down = true;
  const { co, provider, deliveries } = setup({ now: () => now, config: { maxPerHour: 10 } });
  const client = new OpenAiSttClient({
    baseUrl: 'http://stt',
    model: 's',
    timeoutMs: 1000,
    now: () => now,
    net: {
      fetch: async () => {
        requests++;
        if (down) throw new Error('connect ECONNREFUSED 127.0.0.1:8000');
        return { ok: true, status: 200, statusText: '', headers: {}, body: '{"text":"hola"}' };
      },
    },
  });
  provider.transcribe = (audio, mimetype) => client.transcribe(audio, mimetype);
  for (let i = 0; i < 10; i++) await co.handle('s1', voiceMsg({ id: `down${i}` }));
  assert.equal(requests, 5, 'the other five met the open breaker');
  down = false;
  now += 30_000;
  for (let i = 0; i < 6; i++) await co.handle('s1', voiceMsg({ id: `up${i}` }));
  assert.deepEqual(deliveries.slice(10).map(d => d.reason ?? d.status), [...Array(5).fill('completed'), 'rate_limited']);
});

// ── A chat that takes no message (1.3.20) ────────────────────────────────────────────────────────────

test('a transcript the chat refuses is no failed transcription, and the log holds no phone number', async () => {
  const { co, deliveries, warns, errors } = setup({
    chatDelivery: 'reply',
    chatRefusal: () => 'Message false_62811000002@c.us_3EB0A1B2C3 not found',
  });
  await co.handle('s1', voiceMsg());
  assert.deepEqual(deliveries.map(d => d.status), ['completed']);
  assert.deepEqual(warns, ['Transcript not posted in the chat']);
  assert.deepEqual(errors, ['Message false_***0002@c.us_3EB0A1B2C3 not found']);
});

test('while the gateway refuses the messages of a session, a note for its chat alone is not sent to the backend', async () => {
  for (const [i, text] of [
    'Sends are paused during quiet hours (22:00-7:00 Asia/Jakarta)',
    'Sends are paused after a run of consecutive send failures',
    'Daily send allowance of 20 reached for a session 3 day(s) old',
  ].entries()) {
    let now = NOW;
    let refusal: string | undefined = text;
    const session = `paused${i}`;
    const { co, provider, chatSends, warns } = setup({
      chatDelivery: 'self',
      noDelivery: true,
      now: () => now,
      chatRefusal: () => refusal,
    });
    await co.handle(session, voiceMsg({ id: 'a' }));
    await co.handle(session, voiceMsg({ id: 'b' }));
    assert.equal(provider.calls.length, 1, text);
    assert.deepEqual(warns, ['Transcript not posted in the chat', 'Transcription skipped: chat_paused']);
    refusal = undefined;
    await co.handle(`other${i}`, voiceMsg({ id: 'c' }));
    assert.equal(chatSends.length, 1, 'another session is not affected');
    now += 5 * 60_000;
    await co.handle(session, voiceMsg({ id: 'd' }));
    assert.equal(chatSends.length, 2, 'tried again after a few minutes');
  }
});

test('a refusal that is not for the whole session, or a webhook that takes the text too, keeps the notes coming', async () => {
  const one = 'Daily allowance of 5 new conversation(s) reached for a session 3 day(s) old';
  const cold = setup({ chatDelivery: 'reply', noDelivery: true, chatRefusal: () => one });
  for (const id of ['a', 'b']) await cold.co.handle('cold', voiceMsg({ id }));
  assert.equal(cold.provider.calls.length, 2);

  const quiet = 'Sends are paused during quiet hours (22:00-7:00 Asia/Jakarta)';
  const both = setup({ chatDelivery: 'reply', chatRefusal: () => quiet });
  for (const id of ['a', 'b']) await both.co.handle('both', voiceMsg({ id }));
  assert.deepEqual(both.deliveries.map(d => d.status), ['completed', 'completed']);
});

test('without a webhook and without chat delivery nothing is sent to the backend', async () => {
  const { co, provider, warns } = setup({ noDelivery: true });
  await co.handle('s1', voiceMsg());
  assert.equal(provider.calls.length, 0);
  assert.deepEqual(warns, ['Transcription skipped: no_delivery']);
});

test('without an own chat to post to, a note for the self note alone is not sent to the backend', async () => {
  for (const to of ['', '120363000000000001@G.US']) {
    const { co, provider, chatSends, warns } = setup({ noDelivery: true, chatDelivery: 'self' });
    await co.handle('s1', voiceMsg({ to }));
    assert.equal(provider.calls.length, 0);
    assert.deepEqual(chatSends, []);
    assert.deepEqual(warns, ['Transcription skipped: no_delivery']);

    const both = setup({ chatDelivery: 'self' });
    await both.co.handle('s1', voiceMsg({ to }));
    assert.equal(both.deliveries[0].status, 'completed');
    assert.deepEqual(both.chatSends, []);
  }
});
