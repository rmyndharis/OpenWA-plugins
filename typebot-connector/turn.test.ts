import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage, PluginConversationsCapability, ConversationSendEnvelope, PluginStorage } from '../types/openwa';
import type { TypebotConfig, NormalizedResponse, Awaiting, SessionState } from './typebot-types.ts';
import { KeyedAsyncLock } from './chat-lock.ts';
import { SessionStore } from './session-store.ts';
import { handleTurn, type TurnDeps } from './turn.ts';
import { TypebotHttpError } from './typebot-client.ts';

const cfg: TypebotConfig = { apiHost: 'https://typebot.io', publicId: 'bot', respondInGroups: true, sessionTimeoutMinutes: 30, passContactVariables: true };

function fakeStorage(): PluginStorage {
  const m = new Map<string, unknown>();
  return {
    get: async <T>(k: string) => (m.has(k) ? (m.get(k) as T) : null),
    set: async (k, v) => void m.set(k, v),
    delete: async k => void m.delete(k),
    list: async (p = '') => [...m.keys()].filter(k => k.startsWith(p)),
  };
}

const msg = (over: Partial<IncomingMessage> = {}): IncomingMessage =>
  ({ id: 'm', from: 'x', to: 'y', chatId: 'c@c.us', body: 'hi', type: 'chat', timestamp: 0,
     fromMe: false, isGroup: false, ...over }) as IncomingMessage;

function deps(clientOver: Partial<Record<'startChat' | 'continueChat' | 'uploadFile', unknown>>, storage = fakeStorage()) {
  const sent: ConversationSendEnvelope[] = [];
  const conversations: PluginConversationsCapability = { send: async e => void sent.push(e) };
  const client = {
    startChat: async () => (typeof clientOver.startChat === 'function' ? (clientOver.startChat as any)() : clientOver.startChat) ?? { sessionId: 'S1', bubbles: [], input: { kind: 'text', blockId: 'b', attachmentsEnabled: false } },
    continueChat: async (_s: string, _m: unknown) => (typeof clientOver.continueChat === 'function' ? (clientOver.continueChat as any)(_s, _m) : clientOver.continueChat) ?? { bubbles: [], input: undefined },
    uploadFile: async (_s: string, _b: string, _f: unknown) => (typeof clientOver.uploadFile === 'function' ? (clientOver.uploadFile as any)(_s, _b, _f) : clientOver.uploadFile) ?? 'https://cdn/f',
  };
  const store = new SessionStore(storage);
  const d: TurnDeps = { cfg, client: client as any, store, lock: new KeyedAsyncLock(), conversations, now: () => 1000, log: () => {} };
  return { d, sent, store };
}

test('first message → startChat, sends parts, persists state', async () => {
  const startChat: NormalizedResponse = { sessionId: 'S1', bubbles: [{ kind: 'text', markdown: 'Hi' }], input: { kind: 'text', blockId: 'b', attachmentsEnabled: false } };
  const { d, sent, store } = deps({ startChat });
  await handleTurn(d, 'sess', 'Engine', msg());
  assert.deepEqual(sent.map(s => s.text), ['Hi']);
  assert.equal(sent[0].chatId, 'c@c.us');
  const state = await store.get('sess:c@c.us');
  assert.equal(state?.sessionId, 'S1');
});

test('with state → continueChat; flow-end (no input) clears state', async () => {
  const { d, store } = deps({ continueChat: { bubbles: [{ kind: 'text', markdown: 'Done' }], input: undefined } });
  await store.set('sess:c@c.us', { sessionId: 'S1', awaiting: { kind: 'text', blockId: 'b', attachmentsEnabled: false }, lastActivity: 1000 });
  await handleTurn(d, 'sess', 'Engine', msg({ body: 'ok' }));
  assert.equal(await store.get('sess:c@c.us'), null);
});

test('out-of-scope message is ignored (no send, no state)', async () => {
  const { d, sent, store } = deps({});
  await handleTurn(d, 'sess', 'Webhook', msg());
  assert.equal(sent.length, 0);
  assert.equal(await store.get('sess:c@c.us'), null);
});

test('group message replies with a quote (replyTo set)', async () => {
  const startChat: NormalizedResponse = { sessionId: 'S1', bubbles: [{ kind: 'text', markdown: 'Hi' }] };
  const { d, sent } = deps({ startChat });
  await handleTurn(d, 'sess', 'Engine', msg({ isGroup: true, chatId: 'g@g.us', author: 'a@c.us' }));
  assert.equal(sent[0].replyTo, 'm');
});

test('group: media parts omit replyTo (OpenWA rejects replyTo on media); text parts keep it', async () => {
  const startChat: NormalizedResponse = {
    sessionId: 'S1',
    bubbles: [{ kind: 'text', markdown: 'Hi' }, { kind: 'image', url: 'https://x/i.png' }],
  };
  const { d, sent } = deps({ startChat });
  await handleTurn(d, 'sess', 'Engine', msg({ isGroup: true, chatId: 'g@g.us', author: 'a@c.us' }));
  const textPart = sent.find(s => s.type === 'text');
  const mediaPart = sent.find(s => s.type === 'image');
  assert.equal(textPart?.replyTo, 'm'); // text is quoted to disambiguate the sender
  assert.equal(mediaPart?.mediaUrl, 'https://x/i.png');
  assert.equal(mediaPart?.replyTo, undefined); // media MUST NOT carry replyTo (0.8.2 throws)
});

for (const awaiting of [
  { kind: 'file', blockId: 'b' },
  { kind: 'text', blockId: 'b', attachmentsEnabled: true },
  { kind: 'text', blockId: 'b', attachmentsEnabled: false, audioClipsEnabled: true },
] satisfies Awaiting[]) {
test(`upload failure preserves pending input ${JSON.stringify(awaiting)}`, async () => {
  let continueChatCalls = 0;
  const { d, sent, store } = deps({
    uploadFile: () => { throw new Error('network fail'); },
    continueChat: () => { continueChatCalls++; return { bubbles: [], input: undefined }; },
  });
  await store.set('sess:c@c.us', { sessionId: 'S1', awaiting, lastActivity: 1000 });
  await handleTurn(d, 'sess', 'Engine', msg({ type: 'voice', media: { mimetype: 'audio/ogg', filename: 'voice.ogg', data: 'AAA' } }));
  assert.ok(sent.some(s => typeof s.text === 'string' && s.text.includes('Sorry, that upload failed')));
  assert.equal(continueChatCalls, 0);
  const state = await store.get('sess:c@c.us');
  assert.ok(state);
  assert.equal(state?.sessionId, 'S1');
  assert.deepEqual(state?.awaiting, awaiting);
});
}

test('cards and omitted attachments leave the current text input pending', async () => {
  const awaiting: Awaiting = { kind: 'text', blockId: 'b', attachmentsEnabled: true, audioClipsEnabled: true };
  for (const incoming of [
    ...['contact', 'poll', 'order', 'product'].map(type => ({ type, body: 'Shared content', media: { mimetype: 'image/png', data: 'AAA' } })),
    { type: 'image', body: 'My caption', media: { mimetype: 'image/png', omitted: true } },
    { type: 'voice', body: '', media: { mimetype: 'audio/ogg', omitted: true } },
  ]) {
    let continued = 0;
    let uploaded = 0;
    const { d, sent, store } = deps({
      continueChat: () => { continued++; return { bubbles: [] }; },
      uploadFile: () => { uploaded++; return 'https://cdn/file'; },
    });
    const state: SessionState = { sessionId: 'S1', awaiting, lastActivity: 1000 };
    await store.set('sess:c@c.us', state);
    await handleTurn(d, 'sess', 'Engine', msg(incoming));
    assert.equal(continued, 0, incoming.type);
    assert.equal(uploaded, 0, incoming.type);
    assert.equal(sent.length, 1, incoming.type);
    assert.equal(sent[0].type, 'text');
    assert.deepEqual(await store.get('sess:c@c.us'), state, incoming.type);
  }
});

test('an image without a caption leaves an audio-only text input pending', async () => {
  let continued = 0;
  let uploaded = 0;
  const { d, sent, store } = deps({
    continueChat: () => { continued++; return { bubbles: [] }; },
    uploadFile: () => { uploaded++; return 'https://cdn/file'; },
  });
  const state = { sessionId: 'S1', awaiting: { kind: 'text', blockId: 'b', attachmentsEnabled: false, audioClipsEnabled: true } as const, lastActivity: 1000 };
  await store.set('sess:c@c.us', state);
  await handleTurn(d, 'sess', 'Engine', msg({ type: 'image', body: '', media: { mimetype: 'image/png', data: 'AAA' } }));
  assert.equal(continued, 0);
  assert.equal(uploaded, 0);
  assert.deepEqual(sent.map(s => s.text), ['Please type your answer to continue.']);
  assert.deepEqual(await store.get('sess:c@c.us'), state);
});

test('expired session (404) → clear + startChat restart, new state persisted', async () => {
  const restarted: NormalizedResponse = {
    sessionId: 'S2',
    bubbles: [{ kind: 'text', markdown: 'Restarted' }],
    input: { kind: 'text', blockId: 'b2', attachmentsEnabled: false },
  };
  const { d, sent, store } = deps({
    continueChat: () => { throw new TypebotHttpError(404, 'gone'); },
    startChat: restarted,
  });
  await store.set('sess:c@c.us', { sessionId: 'S1', awaiting: { kind: 'text', blockId: 'b', attachmentsEnabled: false }, lastActivity: 1000 });
  await handleTurn(d, 'sess', 'Engine', msg({ body: 'hello again' }));
  assert.deepEqual(sent.map(s => s.text), ['Restarted']);
  const state = await store.get('sess:c@c.us');
  assert.equal(state?.sessionId, 'S2');
});

// ── Contact variables (0.1.1) ───────────────────────────────────────────────────────────────────────
// Proven on a live 0.12.1 host: the same published flow rendered `num=[628999000]` when the Chat API was
// called directly, and `num=[]` when driven through this plugin — because senderPhone is assigned by the
// host only AFTER the message:received chain, and only for @lid senders.

/** Same shape as `deps` above, but the client records the prefilledVariables startChat was called with. */
function depsCapturingVars() {
  const seen: Array<Record<string, string>> = [];
  const conversations: PluginConversationsCapability = { send: async () => {} };
  const client = {
    startChat: async (o: { prefilledVariables?: Record<string, string> }) => {
      seen.push(o?.prefilledVariables ?? {});
      return { sessionId: 'S1', bubbles: [], input: undefined };
    },
    continueChat: async () => ({ bubbles: [], input: undefined }),
    uploadFile: async () => 'https://cdn/f',
  };
  const d: TurnDeps = {
    cfg, client: client as any, store: new SessionStore(fakeStorage()), lock: new KeyedAsyncLock(),
    conversations, now: () => 1000, log: () => {},
  };
  return { d, seen };
}

test('waNumber falls back to the JID digits, since senderPhone is never set at hook time', async () => {
  const { d, seen } = depsCapturingVars();
  await handleTurn(d, 'sess', 'Engine', msg({ from: '6281234567890@c.us' }));
  assert.equal(seen[0].waNumber, '6281234567890');
});

test('a group turn keys waNumber to the AUTHOR, not the group', async () => {
  const { d, seen } = depsCapturingVars();
  await handleTurn(d, 'sess', 'Engine', msg({
    isGroup: true, from: '120363@g.us', chatId: '120363@g.us', author: '6281234567890@c.us',
  }));
  assert.equal(seen[0].waNumber, '6281234567890');
});

test('a @lid sender yields no waNumber — a privacy id is not a phone number', async () => {
  const { d, seen } = depsCapturingVars();
  await handleTurn(d, 'sess', 'Engine', msg({ from: '118367890123478@lid' }));
  assert.equal(seen[0].waNumber, '');
});

// Same regression as http-action: only a real user JID may become {{waNumber}}. A group/channel id is
// numeric too, and feeding one to a flow's CRM lookup is worse than feeding nothing.
test('a non-user JID never becomes waNumber', async () => {
  for (const [from, want] of [
    ['6281234567890@c.us', '6281234567890'],
    ['628123:12@s.whatsapp.net', '628123'],
    ['118367890123478@lid', ''],
    ['120363144038483540@g.us', ''],
    ['120363144038483540@newsletter', ''],
  ] as Array<[string, string]>) {
    const { d, seen } = depsCapturingVars();
    await handleTurn(d, 'sess', 'Engine', msg({ from, author: undefined }));
    assert.equal(seen[0].waNumber, want, `for ${from}`);
  }
});

// Regression: state is persisted BEFORE the send loop (the Typebot server has already advanced), so a
// part that fails must not abort the parts after it — the contact would be left with a half turn while
// the plugin believed the prompt was delivered, and their next message would be matched against an
// input they never saw. Verified in production too: an image whose URL the host refused still let the
// following choice list through.
test('one failed part does not silence the rest of the turn', async () => {
  const sent: ConversationSendEnvelope[] = [];
  let calls = 0;
  const conversations: PluginConversationsCapability = {
    send: async e => {
      calls++;
      if (calls === 1) throw new Error('host refused this media');
      sent.push(e);
    },
  };
  const client = {
    startChat: async () => ({
      sessionId: 'S1',
      bubbles: [{ kind: 'image', url: 'https://x/i.png' }, { kind: 'text', markdown: 'masih terkirim' }],
      input: undefined,
    }),
    continueChat: async () => ({ bubbles: [], input: undefined }),
    uploadFile: async () => 'https://cdn/f',
  };
  const d: TurnDeps = {
    cfg, client: client as any, store: new SessionStore(fakeStorage()), lock: new KeyedAsyncLock(),
    conversations, now: () => 1000, log: () => {},
  };
  await handleTurn(d, 'sess', 'Engine', msg()); // must not reject
  assert.equal(calls, 2, 'every part was attempted');
  assert.deepEqual(sent.map(s => s.text), ['masih terkirim'], 'the part after the failure still went out');
});

test('a rejected state write still delivers the turn the server has already advanced past', async () => {
  // startChat/continueChat advance the Typebot server irreversibly before this write. If the write
  // throwing aborted the turn, the contact would receive none of the bubbles for a step the server has
  // already taken, and their next message would silently restart the flow. Losing the row costs them one
  // restart; losing the bubbles too costs them the restart AND this turn.
  const storage = fakeStorage();
  storage.set = async () => {
    throw new Error('storage quota exceeded');
  };
  const startChat: NormalizedResponse = {
    sessionId: 'S1',
    bubbles: [{ kind: 'text', markdown: 'Halo, ada yang bisa dibantu?' }],
    input: { kind: 'text', blockId: 'b', attachmentsEnabled: false },
  };
  const logged: string[] = [];
  const { d, sent } = deps({ startChat }, storage);
  d.log = (m: string) => void logged.push(m);

  await handleTurn(d, 'sess', 'Engine', msg());

  assert.deepEqual(sent.map(s => s.text), ['Halo, ada yang bisa dibantu?'], 'the turn is still delivered');
  assert.ok(logged.some(l => /state write failed/i.test(l)), 'and the lost row is recorded, not silent');
});

// ── Late delivery ────────────────────────────────────────────────────────────────────────────────────
// From OpenWA 0.23.6 a Baileys session delivers, after it reconnects, what WhatsApp queued while it was
// disconnected, each message with its original send time. A message written before a step was shown
// cannot be its answer.

const NOW = Date.UTC(2026, 8, 24, 12);
const ago = (min: number) => (NOW - min * 60_000) / 1000; // unix seconds, as the host sends it
const choiceStep: NormalizedResponse['input'] = { kind: 'choice', blockId: 'q', multiple: false, items: [
  { id: '1', content: 'Sales' }, { id: '2', content: 'Support' },
] };

function flowDeps() {
  const calls = { starts: 0, answers: [] as unknown[] };
  const r = deps({
    startChat: () => { calls.starts++; return { sessionId: 'S1', bubbles: [{ kind: 'text', markdown: 'Hi' }], input: choiceStep }; },
    continueChat: (_s: string, m: unknown) => { calls.answers.push(m); return { bubbles: [], input: choiceStep }; },
  });
  r.d.now = () => NOW;
  return { ...r, calls };
}

test('a backlog replayed after a reconnect starts the flow once and answers none of it', async () => {
  const { d, sent, store, calls } = flowDeps();
  await Promise.all([
    handleTurn(d, 'sess', 'Engine', msg({ id: 'm1', body: 'hi', timestamp: ago(60) })),
    handleTurn(d, 'sess', 'Engine', msg({ id: 'm2', body: '2', timestamp: ago(59) })),
    handleTurn(d, 'sess', 'Engine', msg({ id: 'm3', body: 'John', timestamp: ago(58) })),
  ]);
  assert.equal(calls.starts, 1);
  assert.deepEqual(calls.answers, []);
  assert.deepEqual(sent.map(s => s.text), ['Hi', '1. Sales\n2. Support']);
  assert.deepEqual((await store.get('sess:c@c.us'))?.awaiting, choiceStep);
});

test('a reply typed during an outage to a step shown before it still answers it', async () => {
  const { d, store, calls } = flowDeps();
  await store.set('sess:c@c.us', { sessionId: 'S1', awaiting: choiceStep!, lastActivity: NOW - 45 * 60_000 });
  await handleTurn(d, 'sess', 'Engine', msg({ body: '2', timestamp: ago(40) }));
  assert.equal(calls.starts, 0, 'not reset as idle: it was written 5 minutes after the step, inside the 30-minute window');
  assert.deepEqual(calls.answers, ['Support']);
});

test('fast typing within the skew tolerance is still live', async () => {
  const { d, store, calls } = flowDeps();
  await store.set('sess:c@c.us', { sessionId: 'S1', awaiting: choiceStep!, lastActivity: NOW });
  await handleTurn(d, 'sess', 'Engine', msg({ body: '2', timestamp: ago(2) }));
  assert.deepEqual(calls.answers, ['Support']);
});

test('exactly five minutes on either bound is still live', async () => {
  // Written exactly 5 minutes before the step went out; then delivered exactly 5 minutes late after the
  // gateway clock stepped back a minute. Only strictly more than 5 minutes on both counts is late.
  for (const [lastActivity, written] of [[NOW - 5 * 60_000, 10], [NOW + 60_000, 5]]) {
    const { d, store, calls } = flowDeps();
    await store.set('sess:c@c.us', { sessionId: 'S1', awaiting: choiceStep!, lastActivity });
    await handleTurn(d, 'sess', 'Engine', msg({ body: '2', timestamp: ago(written) }));
    assert.deepEqual(calls.answers, ['Support'], `written ${written} minutes ago`);
  }
});

test('a missing, unusable or future send time counts as now', async () => {
  for (const timestamp of [undefined, 0, -1, NaN, null, 1e30, ago(-60)]) {
    const { d, store, calls } = flowDeps();
    await store.set('sess:c@c.us', { sessionId: 'S1', awaiting: choiceStep!, lastActivity: NOW });
    await handleTurn(d, 'sess', 'Engine', msg({ body: '2', timestamp: timestamp as number }));
    assert.equal(calls.starts, 0, `timestamp ${timestamp}`);
    assert.deepEqual(calls.answers, ['Support'], `timestamp ${timestamp}`);
  }
});

test('at an optional file step a late skip word is ignored and a live one skips', async () => {
  const { d, sent, store, calls } = flowDeps();
  await store.set('sess:c@c.us', { sessionId: 'S1', awaiting: { kind: 'file', blockId: 'f', skipLabel: 'Lewati' }, lastActivity: NOW });
  await handleTurn(d, 'sess', 'Engine', msg({ body: 'Lewati', timestamp: ago(60) }));
  assert.deepEqual(sent, [], 'the late one gets no answer, not even a fallback');
  assert.deepEqual(calls.answers, []);
  await handleTurn(d, 'sess', 'Engine', msg({ body: 'Lewati', timestamp: ago(0) }));
  assert.deepEqual(calls.answers, [undefined]);
});

test('unsupported input delivers its notice and clears stored session so subsequent turns start fresh', async () => {
  let starts = 0;
  let continues = 0;
  const { d, sent, store } = deps({
    startChat: () => {
      starts++;
      return starts === 1
        ? {
            sessionId: 'S-UNSUP',
            bubbles: [{ kind: 'text', markdown: 'Checkout' }],
            input: { kind: 'unsupported', blockId: 'pay1', typeLabel: 'payment input' },
          }
        : {
            sessionId: 'S-FRESH',
            bubbles: [{ kind: 'text', markdown: 'Welcome back' }],
            input: { kind: 'text', blockId: 'b2', attachmentsEnabled: false },
          };
    },
    continueChat: () => {
      continues++;
      return { bubbles: [], input: undefined };
    },
  });

  await handleTurn(d, 'sess', 'Engine', msg({ body: 'buy' }));
  assert.equal(sent.length, 2);
  assert.match(sent[1].text ?? '', /can't be shown on WhatsApp/);
  assert.equal(await store.get('sess:c@c.us'), null, 'unsupported input must not remain persisted as awaiting');

  await handleTurn(d, 'sess', 'Engine', msg({ body: 'hi again' }));
  assert.equal(continues, 0, 'next message must not call continueChat on the unsupported block');
  assert.equal(starts, 2, 'next message starts a fresh flow');
});

test('changing publicId or apiHost invalidates stored session from the previous bot', async () => {
  let starts = 0;
  let continues = 0;
  const storage = fakeStorage();
  const first = deps({
    startChat: () => {
      starts++;
      return {
        sessionId: `S-${starts}`,
        bubbles: [{ kind: 'text', markdown: `Bot ${starts}` }],
        input: { kind: 'text', blockId: 'b', attachmentsEnabled: false },
      };
    },
    continueChat: () => {
      continues++;
      return { bubbles: [], input: undefined };
    },
  }, storage);

  await handleTurn(first.d, 'sess', 'Engine', msg({ body: 'hello' }));
  assert.equal(starts, 1);
  assert.equal((await first.store.get('sess:c@c.us'))?.sessionId, 'S-1');

  const secondCfg: TypebotConfig = { ...cfg, publicId: 'other-bot' };
  await handleTurn({ ...first.d, cfg: secondCfg }, 'sess', 'Engine', msg({ body: 'next' }));
  assert.equal(continues, 0, 'must not continue S-1 against a newly configured publicId');
  assert.equal(starts, 2, 'starts a fresh session on the new bot');
  assert.equal((await first.store.get('sess:c@c.us'))?.sessionId, 'S-2');
});

test('a stale stored row with no awaiting field is idle-reset instead of throwing', async () => {
  let starts = 0;
  const { d, store } = deps({ startChat: () => (starts++, undefined) });
  await store.set('sess:c@c.us', { sessionId: 'OLD', lastActivity: -10_000_000 } as never);
  await handleTurn(d, 'sess', 'Engine', msg({ body: 'hello' }));
  assert.equal(starts, 1, 'the corrupt idle row is discarded and the flow starts from the top');
});

test('duplicate non-empty msg.id does not advance an active Typebot session twice', async () => {
  let continues = 0;
  const { d, store } = deps({
    startChat: { sessionId: 'S1', bubbles: [{ kind: 'text', markdown: 'Ask' }], input: { kind: 'text', blockId: 'b1', attachmentsEnabled: false } },
    continueChat: () => {
      continues++;
      return { bubbles: [{ kind: 'text', markdown: 'Next' }], input: { kind: 'text', blockId: 'b2', attachmentsEnabled: false } };
    },
  });
  await handleTurn(d, 'sess', 'Engine', msg({ id: 'm1', body: 'hi' }));
  await handleTurn(d, 'sess', 'Engine', msg({ id: 'm2', body: 'answer' }));
  await handleTurn(d, 'sess', 'Engine', msg({ id: 'm2', body: 'answer' }));
  assert.equal(continues, 1);
  assert.equal((await store.get('sess:c@c.us'))?.awaiting.blockId, 'b2');
});

test('expired session (400/404) during uploadFile clears state and restarts the flow instead of looping', async () => {
  for (const status of [400, 404]) {
    let starts = 0;
    const { d, store, sent } = deps({
      uploadFile: () => {
        throw new TypebotHttpError(status, 'Session not found');
      },
      startChat: () => {
        starts++;
        return {
          sessionId: 'S-NEW',
          bubbles: [{ kind: 'text', markdown: 'Welcome back' }],
          input: { kind: 'text', blockId: 'b-start', attachmentsEnabled: false },
        };
      },
    });
    await store.set('sess:c@c.us', {
      sessionId: 'S-EXPIRED',
      awaiting: { kind: 'file', blockId: 'b-file' },
      lastActivity: 1_000_000,
      botKey: `${cfg.apiHost}|${cfg.publicId}`,
    });
    await handleTurn(
      d,
      'sess',
      'Engine',
      msg({
        id: `m-${status}`,
        type: 'image',
        body: '',
        media: { mimetype: 'image/png', data: Buffer.from('x').toString('base64'), filename: 'a.png' },
      }),
    );
    assert.equal(starts, 1);
    assert.equal((await store.get('sess:c@c.us'))?.sessionId, 'S-NEW');
    assert.equal(sent.some(s => s.text === 'Welcome back'), true);
  }
});
