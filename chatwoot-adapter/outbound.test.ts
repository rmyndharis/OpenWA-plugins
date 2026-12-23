import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { handleOutbound, type OutboundDeps } from './outbound.ts';
import { KeyedAsyncLock } from './chat-lock.ts';
import { MappingStore } from './mapping-store.ts';
import { hostMappings } from './fixtures/host-mappings.ts';
import type { WebhookRequest, PluginStorage, PluginMappingsCapability, HandoverState } from '../types/openwa';

function req(body: unknown): WebhookRequest {
  const s = JSON.stringify(body);
  return { instanceId: 'inst', sessionId: 'sess', method: 'POST', headers: {}, query: {}, body: s, rawBody: s, verified: true, deliveryId: 'd1' };
}
function reqScoped(sessionId: string, body: unknown): WebhookRequest {
  const s = JSON.stringify(body);
  return { instanceId: sessionId, sessionId, method: 'POST', headers: {}, query: {}, body: s, rawBody: s, verified: true, deliveryId: 'd1' };
}

function fakeStorage(): PluginStorage {
  const m = new Map<string, unknown>();
  return {
    get: async <T>(k: string) => (m.has(k) ? (m.get(k) as T) : null),
    set: async (k: string, v: unknown) => void m.set(k, v),
    delete: async (k: string) => void m.delete(k),
    list: async () => [...m.keys()],
  };
}
const fakeMappings: PluginMappingsCapability = { upsert: async () => {}, get: async () => null, getByProvider: async () => null };

// `rejectReplyTo` models the engine refusing one specific quote target (a message outside the
// engine's retained window), the way ctx.conversations.send surfaces MessageNotFoundError.
function deps(
  over: {
    store?: Record<string, unknown>;
    link?: Record<string, unknown> | null;
    rejectReplyTo?: string;
    handoverState?: HandoverState | null;
    mappings?: PluginMappingsCapability | null;
  } = {},
) {
  const sent: Array<{ sessionId?: string; chatId?: string; type: string; text?: string }> = [];
  const handovers: Array<[unknown, string]> = [];
  let currentState: HandoverState | null = over.handoverState ?? null;
  let link: Record<string, unknown> | null =
    over.link === null ? null : { conversationId: 55, contactId: 1, sourceId: 's', ...(over.link ?? {}) };
  const defaultMappings: PluginMappingsCapability = {
    upsert: async () => {},
    get: async () => (currentState ? { providerConversationId: '55', handoverState: currentState } : null),
    getByProvider: async () => null,
  };
  const d = {
    lock: new KeyedAsyncLock(),
    conversations: {
      // Mirrors the host facade (core conversation-send-facade.ts): a media envelope carrying BOTH a
      // mediaUrl and a replyTo is rejected outright — the engine media path cannot quote. Modelling it
      // here is what stops a "quoted attachment" envelope from passing the suite and dead-lettering live.
      send: async (e: { sessionId?: string; chatId?: string; type: string; text?: string; mediaUrl?: string; replyTo?: string }) => {
        if (e.replyTo && e.mediaUrl && e.type !== 'text') {
          throw new Error('conversation.send: replyTo is not supported for media messages');
        }
        if (e.replyTo && e.replyTo === over.rejectReplyTo) throw new Error(`Message ${e.replyTo} not found`);
        sent.push(e);
      },
    },
    handover: {
      set: async (k: unknown, s: HandoverState) => {
        currentState = s;
        handovers.push([k, s]);
      },
    },
    mappings: over.mappings === null ? undefined : (over.mappings ?? defaultMappings),
    engine: { canonicalChatId: async (_s: string, c: string) => c },
    store: {
      hasSeen: async () => false,
      markSeen: async () => {},
      owner: async () => ({ sessionId: 'sess', chatId: 'c@wa' }),
      linkedChats: async () => [],
      getByConversation: async () => ({ sessionId: 'sess', chatId: 'c@wa' }),
      getByChat: async () => link,
      patch: async (_s: string, _c: string, p: Record<string, unknown>) => {
        if (link) link = { ...link, ...p };
      },
      ...over.store,
    },
    inboxId: 7,
    wait: async () => {},
    log: () => {},
    onReply: () => {},
    clientFor: () => ({ setMessageStatus: async () => {}, hasAgent: async () => false }), sessions: () => [],
  } as unknown as OutboundDeps;
  return { sent, handovers, getState: () => currentState, getLink: () => link, deps: d };
}

test('relays an outgoing agent reply with an explicit chatId', async () => {
  const { deps: d, sent } = deps();
  const r = await handleOutbound(
    d,
    req({ event: 'message_created', message_type: 'outgoing', private: false, id: 5, content: 'hi', inbox: { id: 7 }, conversation: { id: 55 } }),
  );
  assert.deepEqual(r, { status: 200 });
  assert.deepEqual(sent, [{ sessionId: 'sess', chatId: 'c@wa', type: 'text', text: 'hi' }]);
});

test('a delivery the host could not verify neither sends nor changes handover', async () => {
  // Signed routes never verify a query string, so an empty-bodied request with one reaches the handler
  // with `verified: false`. The body here parses on purpose: the guard must not rely on parsing failing.
  const { deps: d, sent } = deps();
  const r = await handleOutbound(d, {
    ...req({ event: 'message_created', message_type: 'outgoing', private: false, id: 5, content: 'hi', inbox: { id: 7 }, conversation: { id: 55 } }),
    verified: false,
  });
  assert.deepEqual(r, { status: 401 });
  assert.deepEqual(sent, []);
});

test('a scoped webhook cannot send or change handover through another session legacy mapping', async () => {
  const store = new MappingStore(fakeStorage(), hostMappings());
  await store.link('sessA', 'alice@wa', 'sessA', { conversationId: 55, contactId: 1, sourceId: 'a' });
  const { deps: d, sent, handovers } = deps();
  d.store = store;
  await handleOutbound(d, reqScoped('sessB', {
    event: 'message_created', message_type: 'outgoing', private: false,
    id: 999, content: 'Private reply', inbox: { id: 7 }, conversation: { id: 55 },
  }));
  await handleOutbound(d, reqScoped('sessB', {
    event: 'conversation_updated',
    conversation: { id: 55, inbox_id: 7, meta: { assignee: { id: 3 } } },
    changed_attributes: [{ assignee_id: { previous_value: null, current_value: 3 } }],
  }));
  assert.deepEqual(sent, []);
  assert.deepEqual(handovers, []);
});

test('an agent "Reply to" rides out as a WhatsApp quote (replyTo = quoted source_id)', async () => {
  const { deps: d, sent } = deps();
  await handleOutbound(
    d,
    req({
      event: 'message_created', message_type: 'outgoing', private: false, id: 6, content: 'quoted answer',
      inbox: { id: 7 }, conversation: { id: 55 },
      content_attributes: { in_reply_to: 41, in_reply_to_external_id: 'WA_QUOTED_1' },
    }),
  );
  assert.deepEqual(sent, [{ sessionId: 'sess', chatId: 'c@wa', type: 'text', text: 'quoted answer', replyTo: 'WA_QUOTED_1' }]);
});

test('a reply whose quoted message has no external id goes unquoted, not dropped', async () => {
  const { deps: d, sent } = deps();
  await handleOutbound(
    d,
    req({
      event: 'message_created', message_type: 'outgoing', private: false, id: 7, content: 'plain',
      inbox: { id: 7 }, conversation: { id: 55 },
      content_attributes: { in_reply_to: 41 },
    }),
  );
  assert.deepEqual(sent, [{ sessionId: 'sess', chatId: 'c@wa', type: 'text', text: 'plain' }]);
});

test('a quoted reply with an attachment omits replyTo — the media envelope must not carry a quote', async () => {
  // The engine media path cannot quote, and the host REJECTS an envelope that carries both (see the
  // fake send above). Delivering the attachment unquoted beats dead-lettering it for a quote decoration.
  const { deps: d, sent } = deps();
  await handleOutbound(
    d,
    req({
      event: 'message_created', message_type: 'outgoing', private: false, id: 10, content: 'see this',
      inbox: { id: 7 }, conversation: { id: 55 },
      attachments: [{ id: 1, file_type: 'image', data_url: 'https://chat.acme.com/blob/x.jpg' }],
      content_attributes: { in_reply_to_external_id: 'WA_QUOTED_2' },
    }),
  );
  assert.deepEqual(sent, [
    { sessionId: 'sess', chatId: 'c@wa', type: 'image', mediaUrl: 'https://chat.acme.com/blob/x.jpg', text: 'see this' },
  ]);
});

test('an unresolvable quote target still delivers the reply, unquoted', async () => {
  // The quoted message can fall outside the engine's retained window (wwjs keeps ~100 per chat, Baileys
  // 5000 overall), and Chatwoot happily hands back its id anyway. Losing the quote is acceptable; losing
  // the agent's reply to the dead-letter queue is not.
  const { deps: d, sent } = deps({ rejectReplyTo: 'WA_GONE' });
  await handleOutbound(
    d,
    req({
      event: 'message_created', message_type: 'outgoing', private: false, id: 11, content: 'still answers',
      inbox: { id: 7 }, conversation: { id: 55 },
      content_attributes: { in_reply_to: 41, in_reply_to_external_id: 'WA_GONE' },
    }),
  );
  assert.deepEqual(sent, [{ sessionId: 'sess', chatId: 'c@wa', type: 'text', text: 'still answers' }]);
});

for (const [name, type] of [['a.ogg', 'voice'], ['a.OGA?x=1', 'voice'], ['a.opus', 'voice'], ['recording.mp3', 'audio'], ['a.m4a', 'audio'], ['ogg', 'audio']]) {
  test(`relays an audio attachment "${name}" as ${type === 'voice' ? 'a voice note' : 'an audio file, which plays, not as a voice note, which would not'}`, async () => {
    const { deps: d, sent } = deps();
    await handleOutbound(
      d,
      req({
        event: 'message_created', message_type: 'outgoing', private: false, id: 8, inbox: { id: 7 }, conversation: { id: 55 },
        attachments: [{ id: 1, file_type: 'audio', data_url: `https://chat.acme.com/blob/${name}` }],
      }),
    );
    assert.deepEqual(sent, [{ sessionId: 'sess', chatId: 'c@wa', type, mediaUrl: `https://chat.acme.com/blob/${name}` }]);
  });
}

test('the text of a reply with an audio attachment goes out as its own message first, with the quote', async () => {
  const { deps: d, sent } = deps();
  await handleOutbound(
    d,
    req({
      event: 'message_created', message_type: 'outgoing', private: false, id: 8, content: 'We are next to the station', inbox: { id: 7 }, conversation: { id: 55 },
      content_attributes: { in_reply_to_external_id: 'WA_Q' },
      attachments: [{ id: 1, file_type: 'audio', data_url: 'https://chat.acme.com/blob/a.mp3' }],
    }),
  );
  assert.deepEqual(sent, [
    { sessionId: 'sess', chatId: 'c@wa', type: 'text', text: 'We are next to the station', replyTo: 'WA_Q' },
    { sessionId: 'sess', chatId: 'c@wa', type: 'audio', mediaUrl: 'https://chat.acme.com/blob/a.mp3' },
  ]);
});

test('the formatting of the Chatwoot editor arrives as WhatsApp formatting, in a text and in a caption', async () => {
  const { deps: d, sent } = deps();
  const content = 'Hello Rina, \\\nyour order is **ready**, please come *today*';
  const wanted = 'Hello Rina, \nyour order is *ready*, please come _today_';
  const reply = { event: 'message_created', message_type: 'outgoing', private: false, content, inbox: { id: 7 }, conversation: { id: 55 } };
  await handleOutbound(d, req({ ...reply, id: 8 }));
  await handleOutbound(d, req({ ...reply, id: 9, attachments: [{ id: 1, file_type: 'image', data_url: 'https://chat.acme.com/blob/x.jpg' }] }));
  assert.deepEqual(sent.map(s => s.text), [wanted, wanted]);
});

test('a picture the engine cannot decode goes out as a file, with its caption', async () => {
  const { deps: d, sent } = deps();
  const send = d.conversations.send;
  d.conversations = {
    send: async env => {
      if (env.type === 'image' && env.mediaUrl?.endsWith('.bmp')) {
        throw new Error('The picture could not be read as an image (SVG is not accepted): Input buffer contains unsupported image format');
      }
      if (env.type === 'image') throw new Error('Session is not connected.');
      return send(env);
    },
  };
  const picture = (id: number, file: string) =>
    req({
      event: 'message_created', message_type: 'outgoing', private: false, id, content: 'the plan', inbox: { id: 7 }, conversation: { id: 55 },
      attachments: [{ id: 1, file_type: 'image', data_url: `https://chat.acme.com/blob/${file}` }],
    });
  await handleOutbound(d, picture(8, 'plan.bmp'));
  assert.deepEqual(sent, [{ sessionId: 'sess', chatId: 'c@wa', type: 'file', mediaUrl: 'https://chat.acme.com/blob/plan.bmp', text: 'the plan' }]);
  await assert.rejects(handleOutbound(d, picture(9, 'plan.jpg')), /not connected/);
  assert.equal(sent.length, 1);
});

test('relays an outbound image attachment with its caption (#607)', async () => {
  const { deps: d, sent } = deps();
  await handleOutbound(
    d,
    req({
      event: 'message_created', message_type: 'outgoing', private: false, id: 9, content: 'look', inbox: { id: 7 }, conversation: { id: 55 },
      attachments: [{ id: 1, file_type: 'image', data_url: 'https://chat.acme.com/blob/x.jpg' }],
    }),
  );
  assert.deepEqual(sent, [
    { sessionId: 'sess', chatId: 'c@wa', type: 'image', mediaUrl: 'https://chat.acme.com/blob/x.jpg', text: 'look' },
  ]);
});

test('drops the incoming echo and private notes', async () => {
  const { deps: d, sent } = deps();
  await handleOutbound(d, req({ message_type: 'incoming', inbox: { id: 7 }, conversation: { id: 55 }, content: 'x' }));
  await handleOutbound(d, req({ message_type: 'outgoing', private: true, inbox: { id: 7 }, conversation: { id: 55 }, content: 'note' }));
  assert.equal(sent.length, 0);
});

test('handover: assign sets human, unassign sets bot, and resolving while assigned leaves handover unchanged', async () => {
  const { deps: d, handovers } = deps();
  await handleOutbound(d, req({ event: 'conversation_updated', conversation: { id: 55, inbox_id: 7, meta: { assignee: { id: 3 } } }, changed_attributes: [{ assignee_id: { previous_value: null, current_value: 3 } }] }));
  await handleOutbound(d, req({ event: 'conversation_updated', conversation: { id: 55, inbox_id: 7, meta: { assignee: null } }, changed_attributes: [{ assignee_id: { previous_value: 3, current_value: null } }] }));
  await handleOutbound(d, req({ event: 'conversation_updated', conversation: { id: 55, inbox_id: 7, status: 'resolved', meta: { assignee: { id: 3 } } }, changed_attributes: [{ status: { previous_value: 'open', current_value: 'resolved' } }] }));
  await handleOutbound(d, req({ event: 'conversation_status_changed', id: 55, inbox_id: 7, status: 'resolved', meta: { assignee: { id: 3 } }, changed_attributes: null }));
  assert.deepEqual(handovers.map(h => h[1]), ['human', 'bot']);
});

test('root conversation updates apply assignment, removal and resolve-time unassignment in the configured account and inbox', async () => {
  const { deps: d, handovers } = deps();
  d.accountId = 3;
  for (const [status, assignee] of [['open', 3], ['open', null], ['resolved', null]] as const) {
    await handleOutbound(d, req({
      event: 'conversation_updated', id: 55, inbox_id: 7, account_id: 3, status,
      meta: { assignee: assignee ? { id: assignee, name: 'Sam' } : null },
      changed_attributes: [
        ...(status === 'resolved' ? [{ status: { previous_value: 'open', current_value: 'resolved' } }] : []),
        { assignee_id: { previous_value: 3, current_value: assignee } },
      ],
    }));
  }
  assert.deepEqual(handovers.map(h => h[1]), ['human', 'bot', 'bot']);
});

test('conversation updates from another account or inbox never change handover', async () => {
  const { deps: d, handovers } = deps();
  d.accountId = 3;
  const changed_attributes = [{ assignee_id: { previous_value: null, current_value: 3 } }];
  for (const body of [
    { event: 'conversation_updated', id: 55, inbox_id: 8, account_id: 3, changed_attributes },
    { event: 'conversation_updated', id: 55, inbox_id: 7, account_id: 4, changed_attributes },
    { event: 'conversation_updated', conversation: { id: 55, inbox_id: 8 }, account: { id: 3 }, changed_attributes },
    { event: 'conversation_updated', conversation: { id: 55 }, inbox: { id: 7 }, account: { id: 4 }, changed_attributes },
  ]) await handleOutbound(d, req(body));
  assert.deepEqual(handovers, []);
});

test('message events from another account never send a WhatsApp reply', async () => {
  const { deps: d, sent } = deps();
  d.accountId = 3;
  await handleOutbound(d, req({
    event: 'message_created', id: 9, message_type: 'outgoing', private: false,
    account: { id: 4 }, inbox: { id: 7 }, conversation: { id: 55 }, content: 'private reply',
  }));
  assert.deepEqual(sent, []);
});

test('malformed conversation change lists are ignored without retrying the delivery', async () => {
  const { deps: d, handovers } = deps();
  for (const changed_attributes of [null, {}, 'assignee_id', [null, { assignee_id: null }]]) {
    await handleOutbound(d, req({ event: 'conversation_updated', id: 55, inbox_id: 7, changed_attributes }));
  }
  assert.deepEqual(handovers, []);
});

test('status→open with no assignee change is a no-op (never infer human from status)', async () => {
  const { deps: d, handovers } = deps();
  await handleOutbound(d, req({ event: 'conversation_updated', conversation: { id: 55, inbox_id: 7, status: 'open' }, changed_attributes: [{ status: { previous_value: 'pending', current_value: 'open' } }] }));
  assert.equal(handovers.length, 0);
});

test('golden: a captured Chatwoot message_created drives exactly one conversations.send', async () => {
  const { deps: d, sent } = deps();
  const raw = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures/message_created.json'), 'utf8');
  const r = await handleOutbound(d, { instanceId: 'inst', method: 'POST', headers: {}, query: {}, body: raw, rawBody: raw, verified: true, deliveryId: 'g1' });
  assert.deepEqual(r, { status: 200 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, 'Hi! How can I help you today?');
});

test('the ingress route names the conversation of a message, so the host orders replies per conversation', () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as { ingress: Array<{ conversationId?: { jsonPointer?: string } }> };
  const pointer = manifest.ingress[0].conversationId?.jsonPointer ?? '';
  const at = (doc: unknown) => pointer.split('/').slice(1).reduce<unknown>((v, k) => (v as Record<string, unknown> | undefined)?.[k], doc);
  assert.equal(at(JSON.parse(readFileSync(join(dir, 'fixtures/message_created.json'), 'utf8'))), 55);
});

test('cross-tenant: two accounts sharing conversation id 55 route to the correct WA chat, no dedup cross-drop', async () => {
  const shared = new MappingStore(fakeStorage(), fakeMappings);
  const [storeA, storeB] = [1, 2].map(accountId => shared.forDestination({ baseUrl: 'https://chat.example.com', accountId, inboxId: 7 }));
  await storeA.link('sessA', 'alice@wa', 'instA', { conversationId: 55, contactId: 1, sourceId: 'a' });
  await storeB.link('sessB', 'bob@wa', 'instB', { conversationId: 55, contactId: 2, sourceId: 'b' });
  const sent: Array<{ sessionId?: string; chatId?: string; text?: string }> = [];
  const depsFor = (store: MappingStore) => ({
    lock: new KeyedAsyncLock(),
    conversations: { send: async (e: { sessionId?: string; chatId?: string; text?: string }) => void sent.push(e) },
    handover: { set: async () => {} },
    engine: { canonicalChatId: async (_s: string, c: string) => c },
    store,
    inboxId: 7,
    log: () => {},
    onReply: () => {},
    clientFor: () => ({ setMessageStatus: async () => {}, hasAgent: async () => false }), sessions: () => [],
  }) as unknown as OutboundDeps;
  const evt = (content: string) => ({ event: 'message_created', message_type: 'outgoing', private: false, id: 5, content, inbox: { id: 7 }, conversation: { id: 55 } });
  await handleOutbound(depsFor(storeA), reqScoped('sessA', evt('for alice')));
  await handleOutbound(depsFor(storeB), reqScoped('sessB', evt('for bob'))); // same conversation id 55 AND same message id 5
  assert.deepEqual(sent, [
    { sessionId: 'sessA', chatId: 'alice@wa', type: 'text', text: 'for alice' },
    { sessionId: 'sessB', chatId: 'bob@wa', type: 'text', text: 'for bob' },
  ]);
});

test('a reply whose link cannot be read fails, so the host delivers it again', async () => {
  // Up to OpenWA 0.41.3 a failed read answers null, which looked like a conversation nobody linked: answered
  // with a 200, the reply was gone while Chatwoot showed it sent.
  const inner = fakeStorage();
  let failing = false;
  const storage: PluginStorage = { ...inner, get: async <T>(k: string) => (failing ? null : inner.get<T>(k)) };
  const store = new MappingStore(storage, fakeMappings);
  await store.link('sess', 'c@wa', 'inst', { conversationId: 55, contactId: 1, sourceId: 'a' });
  const { deps: d, sent } = deps();
  d.store = store;
  const body = { event: 'message_created', message_type: 'outgoing', private: false, id: 9, content: 'hi', inbox: { id: 7 }, conversation: { id: 55 } };
  failing = true;
  await assert.rejects(handleOutbound(d, reqScoped('sess', body)));
  failing = false;
  await handleOutbound(d, reqScoped('sess', body));
  assert.deepEqual(sent.map(e => e.text), ['hi']);
});

test('a transient send failure does not poison dedup: the retry re-sends the reply', async () => {
  const store = new MappingStore(fakeStorage(), fakeMappings);
  await store.link('sess', 'c@wa', 'inst', { conversationId: 55, contactId: 1, sourceId: 'a' });
  let fail = true;
  const sent: Array<{ text?: string }> = [];
  const d = {
    lock: new KeyedAsyncLock(),
    conversations: {
      send: async (e: { text?: string }) => {
        if (fail) { fail = false; throw new Error('session down'); }
        sent.push(e);
      },
    },
    handover: { set: async () => {} },
    engine: { canonicalChatId: async (_s: string, c: string) => c },
    store,
    inboxId: 7,
    log: () => {},
    onReply: () => {},
    clientFor: () => ({ setMessageStatus: async () => {}, hasAgent: async () => false }), sessions: () => [],
  } as unknown as OutboundDeps;
  const body = { event: 'message_created', message_type: 'outgoing', private: false, id: 9, content: 'hi', inbox: { id: 7 }, conversation: { id: 55 } };
  await assert.rejects(handleOutbound(d, reqScoped('sess', body))); // first attempt throws → surfaces for retry
  await handleOutbound(d, reqScoped('sess', body)); // retry: NOT suppressed by a premature dedup mark
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, 'hi');
});

test('marks the WA send id as seen (scoped by the WA session) so message:sent does not echo the agent reply', async () => {
  const marks: Array<[string, string, string | undefined]> = [];
  const d = {
    lock: new KeyedAsyncLock(),
    // conversations.send returns { messageId, timestamp } — the engine's serialized id of the sent
    // message, which is the same id the subsequent message:sent event carries.
    conversations: { send: async () => ({ messageId: 'WA_9', timestamp: 0 }) },
    handover: { set: async () => {} },
    engine: { canonicalChatId: async (_s: string, c: string) => c },
    store: {
      hasSeen: async () => false,
      markSeen: async (kind: string, id: string, scope?: string) => void marks.push([kind, id, scope]),
      owner: async () => ({ sessionId: 'sess', chatId: 'c@wa' }),
    },
    inboxId: 7,
    log: () => {},
    onReply: () => {},
    clientFor: () => ({ setMessageStatus: async () => {}, hasAgent: async () => false }), sessions: () => [],
  } as unknown as OutboundDeps;
  await handleOutbound(
    d,
    req({ event: 'message_created', message_type: 'outgoing', private: false, id: 5, content: 'reply', inbox: { id: 7 }, conversation: { id: 55 } }),
  );
  assert.ok(
    marks.some(([k, id, scope]) => k === 'wa' && id === 'WA_9' && scope === 'sess'),
    `expected a wa:WA_9 marker scoped by the WA session, got ${JSON.stringify(marks)}`,
  );
});

test('relay canonicalizes the WA chat id (via engine.canonicalChatId) so its lock serializes with the own-send handler', async () => {
  const calls: Array<[string, string]> = [];
  const d = {
    lock: new KeyedAsyncLock(),
    conversations: { send: async () => ({ messageId: 'X', timestamp: 0 }) },
    handover: { set: async () => {} },
    engine: {
      canonicalChatId: async (s: string, c: string) => {
        calls.push([s, c]);
        return c === '628@lid' ? '628@c.us' : c;
      },
    },
    store: {
      hasSeen: async () => false,
      markSeen: async () => {},
      owner: async () => ({ sessionId: 'sess', chatId: '628@lid' }),
    },
    inboxId: 7,
    log: () => {},
    onReply: () => {},
    clientFor: () => ({ setMessageStatus: async () => {}, hasAgent: async () => false }), sessions: () => [],
  } as unknown as OutboundDeps;
  await handleOutbound(
    d,
    req({ event: 'message_created', message_type: 'outgoing', private: false, id: 5, content: 'r', inbox: { id: 7 }, conversation: { id: 55 } }),
  );
  assert.deepEqual(calls, [['sess', '628@lid']]); // canonicalized with the target's session + raw chatId, before locking
});

test('handover guards a non-object changed_attributes element (no throw / retry loop)', async () => {
  const { deps: d, handovers } = deps();
  const r = await handleOutbound(d, req({ event: 'conversation_updated', conversation: { id: 55, inbox_id: 7 }, changed_attributes: [null, 'x', { assignee_id: { current_value: 3 } }] }));
  assert.deepEqual(r, { status: 200 });
  assert.deepEqual(handovers.map(h => h[1]), ['human']); // the valid element is still read
});

test('every attachment of a multi-attachment agent reply reaches WhatsApp', async () => {
  // Chatwoot models attachments as a has_many on ONE message_created, so an agent sending three files
  // produces one webhook carrying three. Relaying only the first dropped the rest with no log, and the
  // 'cw' marker written straight after made the loss permanent: a re-delivery short-circuits as seen.
  const { deps: d, sent } = deps();
  await handleOutbound(
    d,
    req({
      event: 'message_created', message_type: 'outgoing', private: false, id: 21, content: 'here are both',
      inbox: { id: 7 }, conversation: { id: 55 },
      attachments: [
        { id: 1, file_type: 'image', data_url: 'https://chat.acme.com/blob/a.jpg' },
        { id: 2, file_type: 'file', data_url: 'https://chat.acme.com/blob/b.pdf' },
      ],
    }),
  );
  assert.equal(sent.length, 2, 'one WhatsApp message per attachment');
  // The caption rides the first only: repeating it would post the agent's text once per file.
  assert.deepEqual(sent, [
    { sessionId: 'sess', chatId: 'c@wa', type: 'image', mediaUrl: 'https://chat.acme.com/blob/a.jpg', text: 'here are both' },
    { sessionId: 'sess', chatId: 'c@wa', type: 'file', mediaUrl: 'https://chat.acme.com/blob/b.pdf' },
  ]);
});

test('when one of several attachments fails, the retry sends that one and does not repeat the others', async () => {
  const store = new MappingStore(fakeStorage(), fakeMappings);
  await store.link('sess', 'c@wa', 'inst', { conversationId: 55, contactId: 1, sourceId: 's' });
  const { deps: d } = deps();
  d.store = store;
  const sent: string[] = [];
  let refused = false;
  d.conversations = {
    send: async env => {
      if (env.mediaUrl?.endsWith('b.jpg') && !refused) {
        refused = true;
        throw new Error('Session is not connected.');
      }
      sent.push(String(env.mediaUrl).slice(-5));
      return { messageId: `WA${sent.length}` };
    },
  };
  const delivery = req({
    event: 'message_created', message_type: 'outgoing', private: false, id: 31, inbox: { id: 7 },
    conversation: { id: 55 },
    attachments: ['a', 'b', 'c'].map((n, i) => ({ id: i, file_type: 'image', data_url: `https://chat.acme.com/blob/${n}.jpg` })),
  });
  await assert.rejects(handleOutbound(d, delivery), /not connected/);
  assert.deepEqual(sent, ['a.jpg']);
  assert.equal(await store.hasSeen('wa', 'WA1', 'sess'), true, 'the attachment that went out is not mirrored back');
  await handleOutbound(d, delivery);
  assert.deepEqual(sent, ['a.jpg', 'b.jpg', 'c.jpg']);
  await handleOutbound(d, delivery);
  assert.equal(sent.length, 3, 'a complete reply is not sent again');
});

test('replies of one conversation keep their order when looking up the chat takes longer for the first', async () => {
  let release!: () => void;
  const slow = new Promise<void>(resolve => (release = resolve));
  let lookups = 0;
  const { deps: d, sent } = deps({
    store: {
      owner: async () => {
        if (++lookups === 1) await slow;
        return { sessionId: 'sess', chatId: 'c@wa' };
      },
    },
  });
  const say = (id: number, content: string) =>
    handleOutbound(d, req({ event: 'message_created', message_type: 'outgoing', private: false, id, content, inbox: { id: 7 }, conversation: { id: 55 } }));
  const both = [say(1, 'first'), say(2, 'second')];
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  release();
  await Promise.all(both);
  assert.deepEqual(sent.map(s => s.text), ['first', 'second']);
});


test('explicit unassignment wins over stale assignee metadata', async () => {
  const { deps: d, handovers } = deps();
  await handleOutbound(d, req({ event: 'conversation_updated', id: 55, inbox_id: 7, status: 'open', meta: { assignee: { id: 3 } }, changed_attributes: [{ assignee_id: { previous_value: 3, current_value: null } }] }));
  assert.deepEqual(handovers.map(h => h[1]), ['bot']);
});

test('incomplete or malformed assignee transitions never release a handover', async () => {
  const { deps: d, handovers } = deps();
  for (const value of [{}, [], { current_value: '3' }, { current_value: false }]) {
    await handleOutbound(d, req({ event: 'conversation_updated', id: 55, inbox_id: 7, status: 'open', changed_attributes: [{ assignee_id: value }] }));
  }
  assert.deepEqual(handovers, []);
});

test('conflicting account and inbox identifiers are ignored', async () => {
  const { deps: d, sent, handovers } = deps();
  d.accountId = 3;
  await handleOutbound(d, req({
    event: 'conversation_updated', id: 55, account: { id: 3 }, account_id: 4, inbox_id: 7,
    changed_attributes: [{ assignee_id: { previous_value: null, current_value: 3 } }],
  }));
  await handleOutbound(d, req({ event: 'message_created', id: 9, content: 'private', message_type: 'outgoing', private: false, inbox: { id: 7 }, conversation: { id: 55, inbox_id: 8 } }));
  assert.deepEqual(sent, []);
  assert.deepEqual(handovers, []);
});

test('unassigning after a conversation is already resolved releases handover to bot', async () => {
  const { deps: d, handovers } = deps();
  await handleOutbound(d, req({
    event: 'conversation_updated', id: 55, inbox_id: 7, status: 'resolved',
    meta: { assignee: null },
    changed_attributes: [{ assignee_id: { previous_value: 3, current_value: null } }],
  }));
  assert.deepEqual(handovers.map(h => h[1]), ['bot']);
});

test('unassigning before resolving keeps handover at bot', async () => {
  const { deps: d, handovers, getState } = deps({ handoverState: 'human' });
  await handleOutbound(d, req({
    event: 'conversation_updated', id: 55, inbox_id: 7, status: 'open',
    meta: { assignee: null },
    changed_attributes: [{ assignee_id: { previous_value: 3, current_value: null } }],
  }));
  await handleOutbound(d, req({
    event: 'conversation_updated', id: 55, inbox_id: 7, status: 'resolved',
    meta: { assignee: null },
    changed_attributes: [{ status: { previous_value: 'open', current_value: 'resolved' } }],
  }));
  assert.deepEqual(handovers.map(h => h[1]), ['bot']);
  assert.equal(getState(), 'bot');
});

test('resolving a conversation that was never assigned never writes closed', async () => {
  for (const handoverState of [null, 'bot'] as const) {
    const { deps: d, handovers } = deps({ handoverState });
    await handleOutbound(d, req({
      event: 'conversation_updated', id: 55, inbox_id: 7, status: 'resolved',
      meta: { assignee: null },
      changed_attributes: [{ status: { previous_value: 'open', current_value: 'resolved' } }],
    }));
    await handleOutbound(d, req({
      event: 'conversation_status_changed', id: 55, inbox_id: 7, status: 'resolved',
      meta: { assignee: null },
      changed_attributes: null,
    }));
    assert.deepEqual(handovers, []);
  }
});

test('assigning an agent while status is resolved hands the conversation to human', async () => {
  const { deps: d, handovers } = deps();
  await handleOutbound(d, req({
    event: 'conversation_updated', id: 55, inbox_id: 7, status: 'resolved',
    meta: { assignee: { id: 3 } },
    changed_attributes: [{ assignee_id: { previous_value: null, current_value: 3 } }],
  }));
  assert.deepEqual(handovers.map(h => h[1]), ['human']);
});

test('an assignee change wins over the status-change release when one event carries both', async () => {
  const { deps: d, handovers } = deps({ handoverState: 'closed' });
  await handleOutbound(d, req({
    event: 'conversation_updated', id: 55, inbox_id: 7, status: 'open',
    meta: { assignee: null },
    changed_attributes: [
      { status: { previous_value: 'resolved', current_value: 'open' } },
      { assignee_id: { previous_value: null, current_value: 3 } },
    ],
  }));
  assert.deepEqual(handovers.map(h => h[1]), ['human']);
});

test('reopening a conversation with an existing assignee and no assignee change does not write handover', async () => {
  const { deps: d, handovers } = deps();
  await handleOutbound(d, req({
    event: 'conversation_updated', id: 55, inbox_id: 7, status: 'open',
    meta: { assignee: { id: 3 } },
    changed_attributes: [{ status: { previous_value: 'resolved', current_value: 'open' } }],
  }));
  await handleOutbound(d, req({
    event: 'conversation_status_changed', id: 55, inbox_id: 7, status: 'open',
    meta: { assignee: { id: 3 } },
    changed_attributes: null,
  }));
  assert.deepEqual(handovers, []);
});

test('a stale status-change webhook with meta.assignee null arriving after an assignment keeps handover at human', async () => {
  const { deps: d, handovers, getState } = deps({ handoverState: 'bot' });
  await handleOutbound(d, req({
    event: 'conversation_updated', id: 55, inbox_id: 7, status: 'open',
    meta: { assignee: { id: 3, type: 'user' } },
    changed_attributes: [{ assignee_id: { previous_value: null, current_value: 3 } }],
  }));
  await handleOutbound(d, req({
    event: 'conversation_status_changed', id: 55, inbox_id: 7, status: 'open',
    meta: { assignee: null },
    changed_attributes: null,
  }));
  await handleOutbound(d, req({
    event: 'conversation_updated',
    conversation: { id: 55, inbox_id: 7, status: 'open', meta: { assignee: null } },
    changed_attributes: [{ status: { previous_value: 'resolved', current_value: 'open' } }],
  }));
  assert.deepEqual(handovers.map(h => h[1]), ['human']);
  assert.equal(getState(), 'human');
});

test('a parked chat is released once, then a stale status webhook after an assignment leaves it with the agent', async () => {
  const { deps: d, handovers, getState } = deps({ handoverState: 'closed' });
  const stale = { id: 55, inbox_id: 7, status: 'open', meta: { assignee: null } };
  await handleOutbound(d, req({ event: 'conversation_status_changed', ...stale, changed_attributes: null }));
  await handleOutbound(d, req({
    event: 'conversation_updated', id: 55, inbox_id: 7, status: 'open',
    meta: { assignee: { id: 3, type: 'user' } },
    changed_attributes: [{ assignee_id: { previous_value: null, current_value: 3 } }],
  }));
  await handleOutbound(d, req({
    event: 'conversation_updated', ...stale,
    changed_attributes: [{ status: { previous_value: 'resolved', current_value: 'open' } }],
  }));
  assert.deepEqual(handovers.map(h => h[1]), ['bot', 'human']);
  assert.equal(getState(), 'human');
});

test('status changes on a conversation with meta.assignee null release a parked closed handover to bot once', async () => {
  const first = deps({ handoverState: 'closed' });
  first.deps.accountId = 3;
  await handleOutbound(first.deps, req({
    event: 'conversation_status_changed', id: 55, account: { id: 3 }, inbox_id: 7, status: 'resolved',
    meta: { assignee: null },
    changed_attributes: null,
  }));
  await handleOutbound(first.deps, req({
    event: 'conversation_updated',
    conversation: { id: 55, inbox_id: 7, account_id: 3, status: 'open', meta: { assignee: null } },
    changed_attributes: [{ status: { previous_value: 'resolved', current_value: 'open' } }],
  }));
  assert.deepEqual(first.handovers.map(h => h[1]), ['bot']);
  assert.equal(first.getState(), 'bot');

  const second = deps({ handoverState: 'closed' });
  second.deps.accountId = 3;
  await handleOutbound(second.deps, req({
    event: 'conversation_updated',
    conversation: { id: 55, inbox_id: 7, account_id: 3, status: 'open', meta: { assignee: null } },
    changed_attributes: [{ status: { previous_value: 'resolved', current_value: 'open' } }],
  }));
  assert.deepEqual(second.handovers.map(h => h[1]), ['bot']);
  assert.equal(second.getState(), 'bot');
});

test('status changes with meta.assignee null never write when stored handover state is bot or human', async () => {
  for (const initialState of ['bot', 'human'] as const) {
    const { deps: d, handovers, getState } = deps({ handoverState: initialState });
    await handleOutbound(d, req({
      event: 'conversation_status_changed', id: 55, inbox_id: 7, status: 'open',
      meta: { assignee: null },
      changed_attributes: null,
    }));
    await handleOutbound(d, req({
      event: 'conversation_updated', id: 55, inbox_id: 7, status: 'resolved',
      meta: { assignee: null },
      changed_attributes: [{ status: { previous_value: 'open', current_value: 'resolved' } }],
    }));
    assert.deepEqual(handovers, []);
    assert.equal(getState(), initialState);
  }
});

test('status changes on a closed chat with a human assignee never release handover', async () => {
  for (const assignee of [{ id: 3, type: 'user' }, { id: 3 }, { id: 3, type: 'custom' }]) {
    const { deps: d, handovers, getState } = deps({ handoverState: 'closed' });
    await handleOutbound(d, req({
      event: 'conversation_status_changed', id: 55, inbox_id: 7, status: 'open',
      meta: { assignee },
      changed_attributes: null,
    }));
    await handleOutbound(d, req({
      event: 'conversation_updated', id: 55, inbox_id: 7, status: 'open',
      meta: { assignee },
      changed_attributes: [{ status: { previous_value: 'resolved', current_value: 'open' } }],
    }));
    assert.deepEqual(handovers, []);
    assert.equal(getState(), 'closed');
  }
});

test('status changes on a closed chat with an agent_bot or captain_assistant assignee release handover to bot', async () => {
  const botCase = deps({ handoverState: 'closed' });
  await handleOutbound(botCase.deps, req({
    event: 'conversation_status_changed', id: 55, inbox_id: 7, status: 'pending',
    meta: { assignee: { id: 2, type: 'agent_bot' } },
    changed_attributes: null,
  }));
  assert.deepEqual(botCase.handovers.map(h => h[1]), ['bot']);

  const captainCase = deps({ handoverState: 'closed' });
  await handleOutbound(captainCase.deps, req({
    event: 'conversation_updated', id: 55, inbox_id: 7, status: 'resolved',
    meta: { assignee: { id: 1, type: 'captain_assistant' } },
    changed_attributes: [{ status: { previous_value: 'pending', current_value: 'resolved' } }],
  }));
  assert.deepEqual(captainCase.handovers.map(h => h[1]), ['bot']);
});

test('assigneeChange fallback ignores agent_bot and captain_assistant in meta.assignee while accepting human assignees', async () => {
  for (const botAssignee of [{ id: 2, type: 'agent_bot' }, { id: 1, type: 'captain_assistant' }]) {
    const { deps: d, handovers } = deps();
    await handleOutbound(d, req({
      event: 'conversation_updated', id: 55, inbox_id: 7, status: 'pending',
      meta: { assignee: botAssignee },
      changed_attributes: [{ assignee_id: { previous_value: null } }],
    }));
    assert.deepEqual(handovers, []);
  }
  const { deps: d, handovers } = deps();
  for (const humanAssignee of [{ id: 3, type: 'user' }, { id: 4 }]) {
    await handleOutbound(d, req({
      event: 'conversation_updated', id: 55, inbox_id: 7, status: 'open',
      meta: { assignee: humanAssignee },
      changed_attributes: [{ assignee_id: { previous_value: null } }],
    }));
  }
  assert.deepEqual(handovers.map(h => h[1]), ['human', 'human']);

  // Human -> bot hand-back with current_value omitted still releases to bot when previous_value was a human.
  for (const nextAssignee of [null, { id: 2, type: 'agent_bot' }, { id: 1, type: 'captain_assistant' }]) {
    const release = deps();
    await handleOutbound(release.deps, req({
      event: 'conversation_updated', id: 55, inbox_id: 7, status: 'pending',
      meta: { assignee: nextAssignee },
      changed_attributes: [{ assignee_id: { previous_value: 7 } }],
    }));
    assert.deepEqual(release.handovers.map(h => h[1]), ['bot']);
  }
});

test('conversation_updated without assignee or status change returns without reading storage or failing on a legacy mapping', async () => {
  let reads = 0;
  const rawStorage = fakeStorage();
  const countedStorage: PluginStorage = {
    get: async <T>(k: string) => {
      reads++;
      return rawStorage.get<T>(k);
    },
    set: rawStorage.set,
    delete: rawStorage.delete,
    list: rawStorage.list,
  };
  await new MappingStore(countedStorage, fakeMappings).link('sess', 'c@wa', 'sess', { conversationId: 55, contactId: 1, sourceId: 's' });
  const cfg = { baseUrl: 'https://chat.acme.com', accountId: 3, inboxId: 7 };
  const destStore = new MappingStore(countedStorage, fakeMappings).forDestination(cfg);
  const { deps: d, handovers } = deps({ store: destStore as unknown as Record<string, unknown> });
  d.store = destStore;
  reads = 0;

  const r = await handleOutbound(d, req({
    event: 'conversation_updated', id: 55, inbox_id: 7, status: 'open',
    meta: { assignee: null },
    changed_attributes: [{ waiting_since: { previous_value: 10, current_value: null } }, { label_list: { previous_value: [], current_value: ['vip'] } }],
  }));
  assert.deepEqual(r, { status: 200 });
  assert.equal(reads, 0);
  assert.deepEqual(handovers, []);

  await assert.rejects(
    handleOutbound(d, req({
      event: 'conversation_updated', id: 55, inbox_id: 7, status: 'open',
      meta: { assignee: { id: 3, type: 'user' } },
      changed_attributes: [{ assignee_id: { previous_value: null, current_value: 3 } }],
    })),
    /current destination/,
  );
});

test('status entries whose previous_value equals current_value or are not objects are not treated as status changes', async () => {
  const { deps: d, handovers, getState } = deps({ handoverState: 'closed' });
  for (const statusEntry of [
    { previous_value: 'open', current_value: 'open' },
    null,
    'open',
    [],
  ]) {
    await handleOutbound(d, req({
      event: 'conversation_updated', id: 55, inbox_id: 7, status: 'open',
      meta: { assignee: null },
      changed_attributes: [{ status: statusEntry }],
    }));
  }
  assert.deepEqual(handovers, []);
  assert.equal(getState(), 'closed');
});

test('status-change release does not write when the mappings capability or mapping row is absent', async () => {
  const noCap = deps({ mappings: null });
  await handleOutbound(noCap.deps, req({
    event: 'conversation_status_changed', id: 55, inbox_id: 7, status: 'resolved',
    meta: { assignee: null },
    changed_attributes: null,
  }));
  assert.deepEqual(noCap.handovers, []);

  const noRow = deps({ handoverState: null });
  await handleOutbound(noRow.deps, req({
    event: 'conversation_status_changed', id: 55, inbox_id: 7, status: 'resolved',
    meta: { assignee: null },
    changed_attributes: null,
  }));
  await handleOutbound(noRow.deps, req({
    event: 'conversation_updated', id: 55, inbox_id: 7, status: 'resolved',
    meta: { assignee: null },
    changed_attributes: [{ status: { previous_value: 'open', current_value: 'resolved' } }],
  }));
  assert.deepEqual(noRow.handovers, []);
});

test('status changes without meta or without an assignee key never write handover', async () => {
  const { deps: d, handovers } = deps({ handoverState: 'closed' });
  d.accountId = 3;
  for (const body of [
    {
      event: 'conversation_status_changed', id: 55, account: { id: 3 }, inbox_id: 7, status: 'resolved',
      changed_attributes: null,
    },
    {
      event: 'conversation_status_changed', id: 55, account: { id: 3 }, inbox_id: 7, status: 'open',
      meta: {} as { assignee?: null },
      changed_attributes: null,
    },
    {
      event: 'conversation_updated', id: 55, account_id: 3, inbox_id: 7, status: 'resolved',
      changed_attributes: [{ status: { previous_value: 'open', current_value: 'resolved' } }],
    },
    {
      event: 'conversation_updated',
      conversation: { id: 55, account_id: 3, inbox_id: 7, status: 'open', meta: {} as { assignee?: null } },
      changed_attributes: [{ status: { previous_value: 'resolved', current_value: 'open' } }],
    },
  ]) await handleOutbound(d, req(body));
  assert.deepEqual(handovers, []);
});

test('wildcard sessionId="*" ingress delivery resolves mapped conversation like unscoped delivery', async () => {
  const store = new MappingStore(fakeStorage(), fakeMappings);
  await store.link('sess', 'c@wa', 'sess', { conversationId: 55, contactId: 1, sourceId: 'a' });
  const sent: unknown[] = [];
  const handovers: Array<[unknown, string]> = [];
  const d = {
    lock: new KeyedAsyncLock(),
    conversations: { send: async (e: unknown) => { sent.push(e); return { messageId: 'WA_W', timestamp: 0 }; } },
    handover: { set: async (k: unknown, s: string) => void handovers.push([k, s]) },
    engine: { canonicalChatId: async (_s: string, c: string) => c },
    store,
    inboxId: 7,
    log: () => {},
    onReply: () => {},
    clientFor: () => ({ setMessageStatus: async () => {}, hasAgent: async () => false }), sessions: () => [],
  } as unknown as OutboundDeps;

  await handleOutbound(
    d,
    reqScoped('*', { event: 'message_created', message_type: 'outgoing', private: false, id: 77, content: 'wildcard reply', inbox: { id: 7 }, conversation: { id: 55 } }),
  );
  await handleOutbound(
    d,
    reqScoped('*', {
      event: 'conversation_updated', id: 55, inbox_id: 7, status: 'open',
      meta: { assignee: { id: 3 } },
      changed_attributes: [{ assignee_id: { previous_value: null, current_value: 3 } }],
    }),
  );
  assert.deepEqual(sent, [{ sessionId: 'sess', chatId: 'c@wa', type: 'text', text: 'wildcard reply' }]);
  assert.deepEqual(handovers.map(h => h[1]), ['human']);
});

// Chatwoot's `changed_attributes` carries the `updated_at` the change was committed with. The payload's
// own `updated_at` is read when the webhook is built, so it says nothing about the order of two changes.
const iso = (ms: number): string => new Date(ms).toISOString();
const committed = (ms: number) => ({ updated_at: { previous_value: iso(ms - 1), current_value: iso(ms) } });
const assignEvt = (ms: number, extra: Record<string, unknown> = {}) => ({
  event: 'conversation_updated',
  id: 55,
  inbox_id: 7,
  meta: { assignee: { id: 9, type: 'user' } },
  changed_attributes: [{ assignee_id: { previous_value: null, current_value: 9 } }, committed(ms)],
  ...extra,
});
const unassignEvt = (ms: number, extra: Record<string, unknown> = {}) => ({
  event: 'conversation_updated',
  id: 55,
  inbox_id: 7,
  meta: { assignee: null },
  changed_attributes: [{ assignee_id: { previous_value: 9, current_value: null } }, committed(ms)],
  ...extra,
});

test('an unassignment delivered before the assignment it followed stays in force', async () => {
  const { deps: d, handovers, getState, getLink } = deps();
  await handleOutbound(d, req(unassignEvt(2000)));
  await handleOutbound(d, req(assignEvt(1000)));
  assert.equal(getState(), 'bot');
  assert.equal(getLink()?.handoverAt, 2000);
  assert.deepEqual(handovers.map(h => h[1]), ['bot']);
});

test('an assignment delivered before the unassignment it followed stays in force', async () => {
  const { deps: d, handovers, getState, getLink } = deps();
  await handleOutbound(d, req(assignEvt(2000)));
  await handleOutbound(d, req(unassignEvt(1000)));
  assert.equal(getState(), 'human');
  assert.equal(getLink()?.handoverAt, 2000);
  assert.deepEqual(handovers.map(h => h[1]), ['human']);
});

test('events are ordered by when the change was committed, not by the payload updated_at', async () => {
  // The unassignment was committed first but its webhook was built last, after the agent who then took
  // the conversation touched it: its payload carries the newest updated_at and the new assignee.
  const lateBuiltUnassign = unassignEvt(1000, { updated_at: 3, meta: { assignee: { id: 4, type: 'user' } } });
  const assign = assignEvt(2000, { updated_at: 2 });

  const inOrder = deps();
  await handleOutbound(inOrder.deps, req(lateBuiltUnassign));
  await handleOutbound(inOrder.deps, req(assign));
  assert.equal(inOrder.getState(), 'human');

  const reversed = deps();
  await handleOutbound(reversed.deps, req(assign));
  await handleOutbound(reversed.deps, req(lateBuiltUnassign));
  assert.equal(reversed.getState(), 'human');
  assert.deepEqual(reversed.handovers.map(h => h[1]), ['human']);
});

test('a handover event that carries no commit time applies and keeps the stored one', async () => {
  const { deps: d, getState, getLink } = deps();
  await handleOutbound(d, req(assignEvt(2000)));
  await handleOutbound(d, req({
    event: 'conversation_updated',
    id: 55,
    inbox_id: 7,
    updated_at: 1,
    meta: { assignee: null },
    changed_attributes: [{ assignee_id: { previous_value: 9, current_value: null } }],
  }));
  assert.equal(getState(), 'bot');
  assert.equal(getLink()?.handoverAt, 2000);
  assert.equal(getLink()?.handoverState, 'bot');
});

test('a commit time that is not an ISO string is not used to order', async () => {
  for (const bad of [1000, 'not a date', null, { current_value: iso(1000) }]) {
    const { deps: d, getState, getLink } = deps({ link: { handoverAt: 5000 } });
    await handleOutbound(d, req({
      ...assignEvt(1000),
      changed_attributes: [{ assignee_id: { previous_value: null, current_value: 9 } }, { updated_at: { current_value: bad } }],
    }));
    assert.equal(getState(), 'human');
    assert.equal(getLink()?.handoverAt, 5000);
  }
});

test('two deliveries with the same commit time both apply', async () => {
  const { deps: d, handovers, getState, getLink } = deps();
  await handleOutbound(d, req(assignEvt(2000)));
  await handleOutbound(d, req(assignEvt(2000)));
  assert.equal(getState(), 'human');
  assert.equal(getLink()?.handoverAt, 2000);
  assert.deepEqual(handovers.map(h => h[1]), ['human', 'human']);
});

test('the release of a parked chat is not ordered and stamps nothing', async () => {
  const { deps: d, getState, getLink } = deps({ handoverState: 'closed', link: { handoverAt: 5000 } });
  await handleOutbound(d, req({
    event: 'conversation_status_changed',
    id: 55,
    inbox_id: 7,
    status: 'open',
    updated_at: 1,
    meta: { assignee: null },
    changed_attributes: null,
  }));
  assert.equal(getState(), 'bot');
  assert.equal(getLink()?.handoverAt, 5000);
  assert.equal(getLink()?.handoverState, 'bot');

  // An assignment committed before the stored mark is still stale.
  await handleOutbound(d, req(assignEvt(4000)));
  assert.equal(getState(), 'bot');

  // A status change reported by conversation_updated carries a commit time; a release still ignores it.
  const parked = deps({ handoverState: 'closed', link: { handoverAt: 5000 } });
  await handleOutbound(parked.deps, req({
    event: 'conversation_updated',
    id: 55,
    inbox_id: 7,
    status: 'open',
    meta: { assignee: null },
    changed_attributes: [{ status: { previous_value: 'resolved', current_value: 'open' } }, committed(1000)],
  }));
  assert.equal(parked.getState(), 'bot');
  assert.equal(parked.getLink()?.handoverAt, 5000);
});

test('the applied handover is recorded on the link of the conversation it came through', async () => {
  const patches: unknown[][] = [];
  const { deps: d } = deps({
    store: { patch: async (...args: unknown[]) => void patches.push(args) },
  });
  await handleOutbound(d, req(assignEvt(2000)));
  await handleOutbound(d, req(unassignEvt(3000)));
  assert.deepEqual(patches, [
    ['sess', 'c@wa', { handoverState: 'human', handoverAt: 2000 }, 55],
    ['sess', 'c@wa', { handoverState: 'bot', handoverAt: 3000 }, 55],
  ]);
});

test('quoted reply resends unquoted only for quote-target errors and rethrows other errors', async () => {
  const { deps: dNotFound, sent: sentNotFound } = deps({ rejectReplyTo: 'WA_GONE' });
  await handleOutbound(dNotFound, req({
    event: 'message_created',
    message_type: 'outgoing',
    private: false,
    id: 601,
    content: 'hi again',
    content_attributes: { in_reply_to_external_id: 'WA_GONE' },
    inbox: { id: 7 },
    conversation: { id: 55 },
  }));
  assert.equal(sentNotFound.length, 1);
  assert.equal('replyTo' in sentNotFound[0], false);

  const sentUnsupported: unknown[] = [];
  const { deps: dUnsupported } = deps();
  let calls = 0;
  dUnsupported.conversations = {
    send: async (e: { replyTo?: string }) => {
      calls++;
      if (e.replyTo) throw new Error('conversation.send: replyTo is not supported for media messages');
      sentUnsupported.push(e);
    },
  };
  await handleOutbound(dUnsupported, req({
    event: 'message_created',
    message_type: 'outgoing',
    private: false,
    id: 602,
    content: 'caption',
    content_attributes: { in_reply_to_external_id: 'WA_1' },
    inbox: { id: 7 },
    conversation: { id: 55 },
  }));
  assert.equal(calls, 2);
  assert.equal(sentUnsupported.length, 1);

  const { deps: dTransient } = deps();
  let transientCalls = 0;
  dTransient.conversations = {
    send: async () => {
      transientCalls++;
      throw new Error('WhatsApp session is not connected');
    },
  };
  await assert.rejects(
    () =>
      handleOutbound(dTransient, req({
        event: 'message_created',
        message_type: 'outgoing',
        private: false,
        id: 603,
        content: 'important',
        content_attributes: { in_reply_to_external_id: 'WA_2' },
        inbox: { id: 7 },
        conversation: { id: 55 },
      })),
    /WhatsApp session is not connected/,
  );
  assert.equal(transientCalls, 1);
});

test('handover ignores events without inbox id and relay ignores invalid conversation ids', async () => {
  const { deps: d, handovers, sent } = deps({ handoverState: 'closed' });
  await handleOutbound(d, req({
    event: 'conversation_updated',
    id: 55,
    updated_at: 200,
    meta: { assignee: { id: 9, type: 'User' } },
    changed_attributes: [{ assignee_id: { previous_value: null, current_value: 9 } }],
  }));
  await handleOutbound(d, req({
    event: 'conversation_status_changed',
    id: 55,
    status: 'open',
    updated_at: 200,
    meta: { assignee: null },
  }));
  assert.deepEqual(handovers, []);

  for (const [idx, badId] of ([0, -5, 1.5, '55', null] as unknown[]).entries()) {
    await handleOutbound(d, req({
      event: 'message_created',
      message_type: 'outgoing',
      private: false,
      id: 700 + idx,
      content: 'hello',
      inbox: { id: 7 },
      conversation: { id: badId as number },
    }));
  }
  assert.deepEqual(sent, []);
});

test('nested conversation envelope takes precedence over root event id', async () => {
  const { deps: d, handovers, getState, getLink } = deps({
    store: {
      getByConversation: async (id: number) => (id === 55 ? { sessionId: 'sess', chatId: 'c@wa' } : null),
    },
  });
  await handleOutbound(d, req({
    id: 99001,
    event: 'conversation_updated',
    conversation: {
      id: 55,
      inbox_id: 7,
      meta: { assignee: { id: 9, type: 'User' } },
    },
    changed_attributes: [{ assignee_id: { previous_value: null, current_value: 9 } }, committed(3000)],
  }));
  assert.equal(getState(), 'human');
  assert.equal(getLink()?.handoverAt, 3000);
  assert.equal(handovers.length, 1);
});

test('a failed record write does not fail an applied handover event', async () => {
  const logs: string[] = [];
  const { deps: d, getState } = deps({
    store: { patch: async () => { throw new Error('storage quota exceeded'); } },
  });
  d.log = m => void logs.push(m);
  const r = await handleOutbound(d, req(assignEvt(2000)));
  assert.deepEqual(r, { status: 200 });
  assert.equal(getState(), 'human');
  assert.deepEqual(logs, ['handover record write failed']);
});

// A reply in a chat with a real link, the status requests it leads to, and a WhatsApp that fails as told.
async function replyTo(fail: () => string | null) {
  const store = new MappingStore(fakeStorage(), fakeMappings);
  await store.link('sess', '62811@c.us', 'inst', { conversationId: 55, contactId: 1, sourceId: 's' });
  const { deps: d } = deps();
  const statuses: unknown[][] = [];
  const outcomes: unknown[][] = [];
  const sent: string[] = [];
  Object.assign(d, {
    store,
    conversations: {
      send: async (env: { text?: string }) => {
        const error = fail();
        if (error) throw new Error(error);
        sent.push(String(env.text));
        return { messageId: `WA${sent.length}` };
      },
    },
    clientFor: (sessionId: string) => ({ setMessageStatus: async (...args: unknown[]) => void statuses.push([sessionId, ...args]), hasAgent: async () => false }),
    sessions: () => [],
    onReply: (id: string, err?: unknown) => {
      const last = outcomes.filter(o => o[0] === id).at(-1);
      outcomes.push([id, err instanceof Error]);
      return last?.[1] === true;
    },
  });
  const deliver = async (over: Record<string, unknown> = {}) => {
    const result = await handleOutbound(d, req({
      event: 'message_created', message_type: 'outgoing', private: false, id: 31, content: 'Yes, until eight.', inbox: { id: 7 }, conversation: { id: 55 }, ...over,
    })).then(r => r.status, (err: Error) => err.message);
    for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
    return result;
  };
  return { d, statuses, outcomes, sent, deliver };
}

test('a reply the gateway refuses is shown as failed in Chatwoot, and as sent once a repeated delivery gets through', async () => {
  let error: string | null = 'Sends are paused during quiet hours (22:00 to 07:00 Asia/Jakarta)';
  const { statuses, outcomes, sent, deliver } = await replyTo(() => error);
  assert.match(String(await deliver()), /quiet hours/, 'the delivery fails, so the host repeats it');
  assert.deepEqual(statuses, [['sess', 55, '31', 'failed', 'Sends are paused during quiet hours (22:00 to 07:00 Asia/Jakarta)']]);
  error = 'WhatsApp reports recipient 6281234567890@c.us is not registered';
  await deliver();
  assert.deepEqual(statuses[1], ['sess', 55, '31', 'failed', 'WhatsApp reports recipient ***7890@c.us is not registered']);
  error = null;
  assert.equal(await deliver(), 200);
  assert.deepEqual(statuses.slice(2), [['sess', 55, '31', 'sent', undefined]]);
  assert.deepEqual(outcomes, [['31', true], ['31', true], ['31', false]]);
  assert.equal(sent.length, 1);
});

const offer = [{ file_type: 'file', data_url: 'https://chat.acme.com/rails/active_storage/blobs/redirect/x/offer.pdf' }];

test('a file is asked for once Chatwoot has had time to store it, and again while it is not there', async () => {
  // Chatwoot's own storage answers 404 for a file it does not have yet, and S3 403 when nobody may list the bucket.
  for (const missing of ['Media fetch failed with status 404', 'Media fetch failed with status 403']) {
    const steps: string[] = [];
    let tries = 0;
    const { d, sent, statuses, deliver } = await replyTo(() => { steps.push('send'); return ++tries < 3 ? missing : null; });
    d.wait = async ms => void steps.push(`${ms} ms`);
    assert.equal(await deliver({ attachments: offer }), 200);
    assert.deepEqual(steps, ['2000 ms', 'send', '2000 ms', 'send', '2000 ms', 'send']);
    assert.deepEqual([sent, statuses], [['Yes, until eight.'], []]);
    steps.length = 0;
    await deliver({ id: 32 });
    await deliver({ attachments: offer }); // delivered again
    assert.deepEqual(steps, ['send'], 'a text and a reply that is sent wait for no file');
  }
});

test('a reply with an attachment the gateway cannot fetch is shown as failed in Chatwoot', async () => {
  for (const [error, tries] of [['Media fetch failed with status 404', 4], ['Media fetch failed with status 500', 1]] as const) {
    let sends = 0;
    const { statuses, deliver } = await replyTo(() => { sends++; return error; });
    assert.equal(await deliver({ attachments: offer }), error);
    assert.deepEqual([sends, statuses], [tries, [['sess', 55, '31', 'failed', error]]]);
  }
});

test('a failed reply is shown, and taken back, also when the storage takes no marker for it', async () => {
  let error: string | null = 'Session is not connected.';
  const { d, statuses, deliver } = await replyTo(() => error);
  Object.assign(d.store, { markSeen: async () => { throw new Error('Plugin chatwoot-adapter storage quota exceeded: ...'); } });
  await deliver();
  error = null;
  assert.equal(await deliver(), 200);
  assert.deepEqual(statuses.map(s => s[3]), ['failed', 'sent']);
});

test('a reply that was sent at once needs no status, and one that may have gone out is not shown as failed', async () => {
  let error: string | null = null;
  const { statuses, outcomes, deliver } = await replyTo(() => error);
  await deliver();
  error = "capability 'conversation.send' timed out after 120000ms";
  await deliver({ id: 32 });
  assert.deepEqual(statuses, []);
  assert.deepEqual(outcomes, [['31', false], ['32', true]]);
});

test('a status Chatwoot does not take changes nothing about the delivery', async () => {
  let error: string | null = 'Session is not connected.';
  const { d, sent, deliver } = await replyTo(() => error);
  let asked = 0;
  d.clientFor = () => ({ setMessageStatus: async () => { asked++; throw new Error('Chatwoot PATCH -> 403'); }, hasAgent: async () => false, sourceIds: async () => [] });
  assert.equal(await deliver(), 'Session is not connected.');
  error = null;
  assert.equal(await deliver(), 200);
  assert.equal(sent.length, 1);
  assert.equal(asked, 2);
});

test('"Retry" on a failed message in Chatwoot sends it, once', async () => {
  let error: string | null = 'Session is not connected.';
  const { sent, deliver } = await replyTo(() => error);
  await deliver();
  error = null;
  const update = (content_attributes: Record<string, unknown>, id = 31) => deliver({ event: 'message_updated', id, content_attributes });
  await update({ external_error: 'Session is not connected.' }); // the adapter's own status request
  await update({}, 32); // a message that never failed
  assert.deepEqual(sent, []);
  await update({});
  await update({});
  assert.deepEqual(sent, ['Yes, until eight.']);
});

test('a failed reply the agent deletes is not sent by a repeated delivery, and leaves the health', async () => {
  let error: string | null = 'Session is not connected.';
  const { sent, statuses, outcomes, deliver } = await replyTo(() => error);
  await deliver();
  error = null;
  await deliver({ event: 'message_updated', content: 'This message was deleted', content_attributes: { deleted: true } });
  assert.equal(await deliver(), 200);
  assert.deepEqual(sent, []);
  assert.deepEqual(statuses.map(s => s[3]), ['failed']);
  assert.deepEqual(outcomes, [['31', true], ['31', false], ['31', false]], 'also when it failed after the agent deleted it');
  await deliver({ id: 32 });
  assert.equal(sent.length, 1);
});

const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

test('"Retry" sends a reply that never reached the adapter, because OpenWA was down when it was written', async () => {
  const { sent, deliver } = await replyTo(() => null);
  // Chatwoot clears the status and the content attributes one after the other, so two updates arrive.
  const retry = (over: Record<string, unknown> = {}) => deliver({ event: 'message_updated', content_attributes: {}, created_at: ago(2), ...over });
  await Promise.all([retry(), retry()]);
  assert.deepEqual(sent, ['Yes, until eight.']);
  await retry({ id: 32, created_at: Math.floor(Date.now() / 1000) - 60 });
  assert.equal(sent.length, 2, 'a time in seconds counts as well');
  await retry({ id: 33, created_at: ago(25) });
  await retry({ id: 34, created_at: undefined });
  await retry({ id: 35, content_attributes: { external_error: 'Net::ReadTimeout' } });
  await retry({ id: 36, private: true });
  await retry({ id: 37, source_id: '3EB0C767D26A8B2F4A11' });
  assert.equal(sent.length, 2, 'old, unknown, failed, private and mirrored messages stay where they are');
});

test('an update of a reply does not send it a second time, whenever it arrives', async () => {
  let release: () => void = () => undefined;
  const { d, sent, deliver } = await replyTo(() => null);
  const send = d.conversations.send;
  d.conversations.send = async env => { await new Promise<void>(resolve => (release = resolve)); return send(env); };
  const update = (id: number) => deliver({ event: 'message_updated', id, content_attributes: {}, created_at: ago(0) });
  const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve)); };

  const during = [deliver({ created_at: ago(0) }), update(31)]; // while the reply is being sent
  await settle();
  release();
  await Promise.all(during);
  await update(31); // after it
  const before = [update(32), deliver({ id: 32, created_at: ago(0) })]; // ahead of the reply's own event
  await settle();
  release();
  await Promise.all(before);
  assert.deepEqual(sent, ['Yes, until eight.', 'Yes, until eight.']);
});

test('a reply that took longer than Chatwoot waits is shown as sent, whatever Chatwoot made of the wait', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { d, statuses, deliver } = await replyTo(() => null);
  const send = d.conversations.send;
  d.conversations.send = env => { t.mock.timers.tick(8_000); return send(env); };
  assert.equal(await deliver(), 200);
  assert.deepEqual(statuses, [['sess', 55, '31', 'sent', undefined]]);
});
