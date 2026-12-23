import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleSent } from './sent.ts';
import { handleInbound } from './inbound.ts';
import { handleOutbound, type OutboundDeps } from './outbound.ts';
import { relayMessage, type InboundDeps } from './relay.ts';
import { backfillHistory } from './backfill.ts';
import { KeyedAsyncLock } from './chat-lock.ts';
import { MappingStore } from './mapping-store.ts';
import type {
  IncomingMessage,
  WebhookRequest,
  PluginStorage,
  PluginMappingsCapability,
} from '../types/openwa';

// The WhatsApp -> Chatwoot -> WhatsApp echo loop (#615 regression).
//
// handleSent mirrors an own send into Chatwoot as 'outgoing'. Chatwoot then fires message_created for
// that very mirror, and it is 'outgoing' + non-private + in our inbox — so shouldRelayOutbound passes it
// and the adapter sends it to WhatsApp AGAIN. The recipient really does get two messages.
//
// The reverse direction was already guarded (outbound marks the WA id it sends, so handleSent skips its
// own agent replies). These tests exercise the missing half end-to-end: both handlers over ONE real
// MappingStore and ONE lock, so the marker's storage key — and its session scope — are the real ones.

const CONVERSATION_ID = 55;
const INBOX_ID = 7;
const CHAT_ID = '621@c.us';

const own = {
  id: 'o1', from: 'me@c.us', to: CHAT_ID, chatId: CHAT_ID, body: 'from my phone', type: 'chat',
  timestamp: 0, fromMe: true, isGroup: false,
} as IncomingMessage;

function fakeStorage(): PluginStorage {
  const m = new Map<string, unknown>();
  return {
    get: async <T>(k: string) => (m.has(k) ? (m.get(k) as T) : null),
    set: async (k: string, v: unknown) => void m.set(k, v),
    delete: async (k: string) => void m.delete(k),
    list: async (prefix?: string) => [...m.keys()].filter(k => !prefix || k.startsWith(prefix)),
  };
}
const fakeMappings: PluginMappingsCapability = {
  upsert: async () => {}, get: async () => null, getByProvider: async () => null,
};

// One store + one lock shared by both directions, as in the running plugin.
async function wire(sessionId = 'sess') {
  const store = new MappingStore(fakeStorage(), fakeMappings);
  const lock = new KeyedAsyncLock();
  const engine = { canonicalChatId: async (_s: string, c: string) => c };
  // Chatwoot assigns an autoincrement id to every message the adapter posts.
  let nextChatwootId = 4242;
  const posted: Array<{ conversationId: number; content: string; messageType?: string; id: number }> = [];
  const client = {
    postText: async (conversationId: number, content: string, o?: { messageType?: string }) => {
      const id = nextChatwootId++;
      posted.push({ conversationId, content, messageType: o?.messageType, id });
      return { id };
    },
    postMedia: async (conversationId: number, content: string, _f: unknown, o?: { messageType?: string }) => {
      const id = nextChatwootId++;
      posted.push({ conversationId, content, messageType: o?.messageType, id });
      return { id };
    },
  };

  // The chat is already mapped — handleSent relays into an existing conversation, never creates.
  await store.link(sessionId, CHAT_ID, 'inst', {
    conversationId: CONVERSATION_ID, contactId: 9, sourceId: 'src', name: 'Budi',
  });

  const inbound = {
    lock, client, store, engine, instanceId: 'inst',
    relayGroups: true, relayMedia: true, relayOwnMessages: true, backfillLimit: 0, backfillAllOnce: false, log: () => {},
    // Both callbacks are required on InboundDeps; the cast would hide an omitted one.
    onInboundLost: () => {},
    onRelayError: () => {},
    onBackfillExhausted: () => {},
  } as unknown as InboundDeps;

  const sent: Array<{ chatId?: string; text?: string }> = [];
  const outbound = {
    lock, store, engine,
    conversations: { send: async (e: { chatId?: string; text?: string }) => { sent.push(e); return { messageId: 'wa-reply' }; } },
    handover: { set: async () => {} },
    inboxId: INBOX_ID,
    wait: async () => {},
    log: () => {},
    onReply: () => {},
    clientFor: () => ({ setMessageStatus: async () => {}, hasAgent: async () => false }), sessions: () => [],
  } as unknown as OutboundDeps;

  return { store, inbound, outbound, posted, sent };
}

// The webhook Chatwoot fires for a message the ADAPTER just created via postText.
function mirrorWebhook(chatwootMessageId: number, sessionId?: string): WebhookRequest {
  const body = JSON.stringify({
    event: 'message_created',
    message_type: 'outgoing', // the mirror is 'outgoing' — shouldRelayOutbound does NOT drop it
    private: false,
    id: chatwootMessageId,
    content: own.body,
    inbox: { id: INBOX_ID },
    conversation: { id: CONVERSATION_ID },
  });
  return {
    instanceId: 'inst', sessionId, method: 'POST', headers: {}, query: {},
    body, rawBody: body, verified: true, deliveryId: 'd1',
  };
}

test('an own send mirrored into Chatwoot is NOT sent back to WhatsApp (session-scoped delivery)', async () => {
  const { inbound, outbound, posted, sent } = await wire();

  await handleSent(inbound, 'sess', 'Engine', own);
  assert.equal(posted.length, 1, 'the own send should be mirrored into Chatwoot exactly once');
  assert.equal(posted[0].messageType, 'outgoing');

  const res = await handleOutbound(outbound, mirrorWebhook(posted[0].id, 'sess'));

  assert.deepEqual(res, { status: 200 });
  assert.deepEqual(sent, [], 'the mirror bounced back out of Chatwoot and was re-sent — the recipient gets two messages');
});

test('an own send mirrored into Chatwoot is NOT sent back to WhatsApp (delivery with NO session scope)', async () => {
  // An integration instance without a session scope yields sessionId: undefined on every delivery
  // (ingress.service: `instance.sessionScope ?? undefined`). The guard must not depend on that value:
  // outbound.relay scopes its dedup on target.sessionId, resolved from the conversation mapping, which
  // is the same scope relayMessage marked the mirror under. Keying on the delivery scope instead would
  // read a different marker here and loop.
  const { inbound, outbound, posted, sent } = await wire();

  await handleSent(inbound, 'sess', 'Engine', own);
  const res = await handleOutbound(outbound, mirrorWebhook(posted[0].id, undefined));

  assert.deepEqual(res, { status: 200 });
  assert.deepEqual(sent, [], 'an unscoped delivery missed the session-scoped marker and re-sent the mirror');
});

test('a genuine agent reply from Chatwoot IS still relayed to WhatsApp', async () => {
  // The guard must suppress only the adapter's own mirror, not a real agent reply — which carries a
  // Chatwoot id the adapter never created.
  const { outbound, sent } = await wire();

  await handleOutbound(outbound, mirrorWebhook(999, 'sess'));

  assert.equal(sent.length, 1, 'a real agent reply must still reach WhatsApp');
});

test("one tenant's mirror marker does not suppress another tenant's reply with the same Chatwoot id", async () => {
  // Chatwoot message ids are per-account autoincrement, so two tenants collide on low ids routinely.
  // The echo marker must therefore never live in a global namespace keyed by the bare id — suppressing a
  // genuine agent reply is a worse failure than the duplicate this guard exists to prevent.
  const shared = new MappingStore(fakeStorage(), fakeMappings);
  const [storeA, storeB] = [1, 2].map(accountId => shared.forDestination({ baseUrl: 'https://chat.example.com', accountId, inboxId: INBOX_ID }));
  const lock = new KeyedAsyncLock();
  const engine = { canonicalChatId: async (_s: string, c: string) => c };
  // Two WA sessions whose Chatwoot accounts both number this conversation 55.
  await storeA.link('sessA', 'alice@c.us', 'instA', { conversationId: 55, contactId: 1, sourceId: 'a' });
  await storeB.link('sessB', 'bob@c.us', 'instB', { conversationId: 55, contactId: 2, sourceId: 'b' });

  // Tenant A mirrors an own send; Chatwoot numbers it 60, and the guard marks it.
  const posted: Array<{ id: number }> = [];
  const inboundA = {
    lock, store: storeA, engine, instanceId: 'instA', relayGroups: true, relayMedia: true, relayOwnMessages: true,
    backfillLimit: 0, backfillAllOnce: false, log: () => {},
    client: { postText: async () => { posted.push({ id: 60 }); return { id: 60 }; }, postMedia: async () => ({ id: 60 }) },
    // Both callbacks are required on InboundDeps; the cast would hide an omitted one.
    onInboundLost: () => {},
    onRelayError: () => {},
    onBackfillExhausted: () => {},
  } as unknown as InboundDeps;
  await handleSent(inboundA, 'sessA', 'Engine', { ...own, chatId: 'alice@c.us' } as IncomingMessage);
  assert.equal(posted.length, 1);

  // Tenant B's agent now replies, and Chatwoot happens to number THAT message 60 as well. The delivery
  // carries B's scope, so the marker lookup is `seen:sessB:cw:60` and tenant A's marker cannot reach it.
  // A guard keyed on the bare id would fall back to a global `seen:cw:60` and find A's marker there.
  const sent: Array<{ chatId?: string }> = [];
  const outboundB = {
    lock, store: storeB, engine, inboxId: INBOX_ID, log: () => {},
    conversations: { send: async (e: { chatId?: string }) => { sent.push(e); return { messageId: 'wa-b' }; } },
    handover: { set: async () => {} },
    onReply: () => {},
    clientFor: () => ({ setMessageStatus: async () => {}, hasAgent: async () => false }), sessions: () => [],
  } as unknown as OutboundDeps;
  await handleOutbound(outboundB, mirrorWebhook(60, 'sessB'));

  assert.equal(sent.length, 1, "tenant B's genuine reply was suppressed by tenant A's echo marker");
  assert.equal(sent[0].chatId, 'bob@c.us');
});

test('an echo webhook processed while the adapter post is still in flight is NOT re-sent (backfill race)', async () => {
  // relayMessage marks the 'cw' echo marker AFTER the POST returns. Backfill holds the RAW chat lock
  // while outbound.relay dedups under the CANONICAL lock — two different locks — so a Chatwoot
  // message_created webhook processed inside that window (the webhook can arrive before the POST
  // response does) would see no marker and re-send a backfilled message to the customer.
  const store = new MappingStore(fakeStorage(), fakeMappings);
  const lock = new KeyedAsyncLock();
  const engine = { canonicalChatId: async (_s: string, c: string) => c };
  await store.link('sess', CHAT_ID, 'inst', {
    conversationId: CONVERSATION_ID, contactId: 9, sourceId: 'src', name: 'Budi',
  });

  let releasePost = (): void => {};
  const postGate = new Promise<void>((resolve) => { releasePost = resolve; });
  const client = {
    postText: async () => { await postGate; return { id: 4242 }; },
    postMedia: async () => { throw new Error('unused in this test'); },
  };
  const inbound = {
    lock, client, store, engine, instanceId: 'inst',
    relayGroups: true, relayMedia: true, relayOwnMessages: true, backfillLimit: 0, backfillAllOnce: false, log: () => {},
    // Both callbacks are required on InboundDeps; the cast would hide an omitted one.
    onInboundLost: () => {},
    onRelayError: () => {},
    onBackfillExhausted: () => {},
  } as unknown as InboundDeps;
  const sent: Array<{ chatId?: string }> = [];
  const outbound = {
    lock, store, engine,
    conversations: { send: async (e: { chatId?: string }) => { sent.push(e); return { messageId: 'wa-r' }; } },
    handover: { set: async () => {} },
    inboxId: INBOX_ID,
    log: () => {},
    onReply: () => {},
    clientFor: () => ({ setMessageStatus: async () => {}, hasAgent: async () => false }), sessions: () => [],
  } as unknown as OutboundDeps;

  // The relay runs with no shared lock held (the backfill case: raw-key lock, which outbound never
  // takes), and the echo webhook is processed while the POST is still in flight.
  const relayPromise = relayMessage(inbound, 'sess', CONVERSATION_ID, own, 'outgoing');
  const echoPromise = handleOutbound(outbound, mirrorWebhook(4242, 'sess'));
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r)); // let the echo race ahead
  releasePost();
  await Promise.all([relayPromise, echoPromise]);

  assert.deepEqual(sent, [], 'the echo was processed before the marker landed and got re-sent to WhatsApp');
});

// What Chatwoot does with a post of the adapter: it stores the message, announces it with the `source_id` it was given,
// and only then answers, if the answer arrives at all.
async function wireChatwoot(answer: 'arrives' | 'is lost') {
  const { store, inbound, outbound, sent } = await wire();
  const announced: unknown[] = [];
  let nextId = 7000;
  const post = async (conversationId: number, content: string, o?: { messageType?: string; sourceId?: string }) => {
    const id = nextId++;
    announced.push({
      event: 'message_created', message_type: o?.messageType, private: false, id, content, source_id: o?.sourceId ?? null,
      inbox: { id: INBOX_ID }, conversation: { id: conversationId },
    });
    if (answer === 'is lost') throw Object.assign(new Error('The operation was aborted due to timeout'), { status: 0 });
    return { id };
  };
  inbound.client = {
    postText: post,
    postMedia: (c: number, content: string, _file: unknown, o?: { messageType?: string; sourceId?: string }) => post(c, content, o),
  } as unknown as InboundDeps['client'];
  const deliver = async () => {
    for (const evt of announced) {
      const body = JSON.stringify(evt);
      await handleOutbound(outbound, { ...mirrorWebhook(1, 'sess'), body, rawBody: body });
    }
  };
  return { store, inbound, outbound, sent, deliver };
}

for (const [engine, id] of [
  ['whatsapp-web.js', 'true_621@c.us_3EB0C767D097B7C7C2A5'],
  ['Baileys', '3EB0C767D097B7C7C2A5'],
  ['an engine that gave no id', ''],
  ['an engine with ids of another shape', 'msg-000123'],
]) {
  test(`an own send is not sent to the customer again when Chatwoot's answer to the post is lost (${engine})`, async () => {
    const { inbound, sent, deliver } = await wireChatwoot('is lost');
    await handleSent(inbound, 'sess', 'Engine', { ...own, id });
    await deliver();
    assert.deepEqual(sent, []);
  });

  test(`an imported own message is not sent to the customer again when Chatwoot's answer to the post is lost (${engine})`, async () => {
    const { inbound, sent, deliver } = await wireChatwoot('is lost');
    const old = { ...own, id, body: 'the old price' } as IncomingMessage;
    inbound.engine = { ...inbound.engine, getChatHistory: async () => [old] } as InboundDeps['engine'];
    inbound.backfillLimit = 10;
    await backfillHistory(inbound, 'sess', CHAT_ID, CONVERSATION_ID);
    await deliver();
    assert.deepEqual(sent, []);
  });
}

test('a message another program posted through the Chatwoot API with an id of its own is still sent', async () => {
  const { outbound, sent } = await wire();
  for (const [i, sourceId] of ['order-4711', '1187654321098765432', 'b7c1f0de-5a4b-4a3e-9c1d-2f3a4b5c6d7e', '507f1f77bcf86cd799439011'].entries()) {
    const body = JSON.stringify({ ...JSON.parse(mirrorWebhook(800 + i, 'sess').rawBody), source_id: sourceId });
    await handleOutbound(outbound, { ...mirrorWebhook(1, 'sess'), body, rawBody: body });
  }
  assert.equal(sent.length, 4);
});

const turns = async (n = 40) => { for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve)); };
const agentReply = (id: number, over: Record<string, unknown> = {}): WebhookRequest => {
  const body = JSON.stringify({ ...JSON.parse(mirrorWebhook(id, 'sess').rawBody), content: 'Your order is ready.', ...over });
  return { ...mirrorWebhook(id, 'sess'), body, rawBody: body };
};
const photo = [{ id: 1, file_type: 'image', data_url: 'https://chat.acme.com/blob/a.jpg' }];

for (const [what, over, asMessage] of [
  ['text', {}, { type: 'text', body: 'Your order is ready.' }],
  ['photo', { attachments: photo }, { type: 'image', body: 'Your order is ready.' }],
  ['photo without a caption', { attachments: photo, content: '' }, { type: 'image', body: '' }],
] as const) {
  test(`a reply that went out although its send ended with a timeout is neither mirrored nor sent again (${what})`, async () => {
    const { inbound, outbound, posted } = await wire();
    let sends = 0;
    outbound.conversations = {
      send: async () => {
        sends++;
        throw new Error("capability 'conversation.send' timed out after 120000ms");
      },
    };
    await assert.rejects(handleOutbound(outbound, agentReply(70, over)));
    await handleSent(inbound, 'sess', 'Engine', { ...own, ...asMessage, id: '3EB0AAAA0000BBBB' } as IncomingMessage);
    assert.deepEqual(posted, [], 'the reply stands in Chatwoot already');
    await handleOutbound(outbound, agentReply(70, over));
    assert.equal(sends, 1, 'the repeated delivery sent it a second time');

    await handleSent(inbound, 'sess', 'Engine', { ...own, ...asMessage, id: '3EB0AAAA0000CCCC' } as IncomingMessage);
    assert.equal(posted.length, 1, 'the same words typed on the phone later are a message of their own');
  });
}

test('a refused reply does not swallow the same text typed on the phone', async () => {
  const { inbound, outbound, posted } = await wire();
  outbound.conversations = { send: async () => { throw new Error('Session is not connected.'); } };
  await assert.rejects(handleOutbound(outbound, agentReply(71)));
  await handleSent(inbound, 'sess', 'Engine', { ...own, body: 'Your order is ready.', id: '3EB0AAAA0000DDDD' });
  assert.equal(posted.length, 1);
});

test('a reply the engine sent without naming its id is not mirrored back', async () => {
  const { inbound, outbound, posted } = await wire();
  outbound.conversations = { send: async () => ({ messageId: '' }) };
  await handleOutbound(outbound, agentReply(72));
  await handleSent(inbound, 'sess', 'Engine', { ...own, body: 'Your order is ready.', id: '' });
  assert.deepEqual(posted, []);
});

test('a reply that is sent but cannot be recorded is neither repeated nor mirrored back', async () => {
  const { store, inbound, outbound, posted } = await wire();
  const markSeen = store.markSeen.bind(store);
  let failing = true;
  store.markSeen = async (...args) => {
    if (failing) throw new Error('EIO: i/o error, write');
    return markSeen(...args);
  };
  assert.deepEqual(await handleOutbound(outbound, agentReply(73)), { status: 200 });
  failing = false;
  await handleSent(inbound, 'sess', 'Engine', { ...own, body: 'Your order is ready.', id: 'wa-reply' });
  assert.deepEqual(posted, []);
});

test('an agent reply and an assignment do not wait for the history import of their chat', async () => {
  const { store, inbound, outbound, sent } = await wire();
  await store.patch('sess', CHAT_ID, { backfillDone: false, linkedAt: Date.now() });
  let release!: () => void;
  const slow = new Promise<void>(resolve => (release = resolve));
  let posts = 0;
  inbound.client = {
    postText: async () => {
      if (++posts === 2) await slow;
      return { id: 9000 + posts };
    },
    sourceIds: async () => [],
  } as unknown as InboundDeps['client'];
  Object.assign(inbound, { backfillLimit: 10, importPauses: new Map(), onBackfillDone: () => {} });
  inbound.engine = {
    ...inbound.engine,
    getChatHistory: async () => [1, 2, 3, 4].map(n => ({ ...own, fromMe: false, id: `h${n}`, body: `old ${n}`, timestamp: n })),
  } as InboundDeps['engine'];
  const handovers: string[] = [];
  outbound.handover = { set: async (_key, state) => void handovers.push(state) };
  const incoming = handleInbound(inbound, 'sess', 'Engine', { ...own, id: 'live', fromMe: false, body: 'hello', timestamp: 9 });
  await turns();
  assert.equal(posts, 2, 'the import is under way');

  void handleOutbound(outbound, agentReply(74));
  const assigned = JSON.stringify({
    event: 'conversation_updated', id: CONVERSATION_ID, inbox_id: INBOX_ID,
    changed_attributes: [{ assignee_id: { previous_value: null, current_value: 3 } }],
  });
  void handleOutbound(outbound, { ...mirrorWebhook(1, 'sess'), body: assigned, rawBody: assigned });
  await turns();
  const during = { sent: sent.length, handovers: [...handovers] };
  release();
  await incoming;
  assert.deepEqual(during, { sent: 1, handovers: ['human'] });
});
