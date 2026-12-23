import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleInbound } from './inbound.ts';
import { handleSent } from './sent.ts';
import { handleOutbound, type OutboundDeps } from './outbound.ts';
import type { InboundDeps } from './relay.ts';
import { KeyedAsyncLock } from './chat-lock.ts';
import { MappingStore, type ChatLink } from './mapping-store.ts';
import { hostMappings } from './fixtures/host-mappings.ts';
import { pluginWorld } from './fixtures/plugin-world.ts';
import type { IncomingMessage, PluginStorage, WebhookRequest } from '../types/openwa';

// Which conversation a WhatsApp message goes to, and which chat an agent's reply: all three handlers over one store,
// with a Chatwoot that keeps contacts and conversations and a gateway that keeps its mapping table.

const PHONE = '62811@c.us';
const LID = '99@lid';

interface Contact { id: number; identifier?: string; name: string; phone?: string }
interface Conversation { id: number; contact: Contact; open: boolean; agent: boolean; thread: string[] }

const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve)); };

function world() {
  const data = new Map<string, unknown>();
  const storage: PluginStorage = {
    get: async <T>(k: string) => structuredClone(data.get(k) ?? null) as T | null,
    set: async (k, v) => void data.set(k, structuredClone(v)),
    delete: async k => void data.delete(k),
    list: async (prefix = '') => [...data.keys()].filter(k => k.startsWith(prefix)),
  };
  const deleted: string[] = [];
  const store = new MappingStore(storage, hostMappings(deleted)).forDestination({ baseUrl: 'https://chat.example.com', accountId: 3, inboxId: 7 });
  const contacts: Contact[] = [];
  const conversations: Conversation[] = [];
  const sent: string[] = [];
  const statuses: string[] = [];
  const held: Record<string, string> = {};
  const heard = new Set<string>();
  const phones: Record<string, string> = { [LID]: PHONE };
  const asked: number[] = [];
  let ids = 0;
  let scoped: string | undefined;
  // What the adapter's own client makes of Chatwoot's answers.
  const client = {
    assignNew: false,
    searchContact: async (identifier: string) => {
      const c = contacts.find(x => x.identifier === identifier);
      return c ? { id: c.id, sourceId: `src${c.id}` } : null;
    },
    createContact: async (identifier: string, name: string, phone?: string) => {
      // Chatwoot has one contact per identifier and per number; refused, the client takes the one that is there.
      let c = contacts.find(x => x.identifier === identifier || (phone !== undefined && x.phone === phone));
      if (!c) contacts.push((c = { id: ++ids, identifier, name, phone }));
      return { id: c.id, sourceId: `src${c.id}` };
    },
    ensureContactInbox: async (id: number) => `src${id}-2`,
    updateContact: async () => {},
    findOpenConversation: async (contactId: number, except: number[] = []) =>
      conversations.find(c => c.contact.id === contactId && c.open && !except.includes(c.id))?.id ?? null,
    createConversation: async (contactId: number) => begin(contactId, client.assignNew).id,
    hasAgent: async (id: number) => {
      asked.push(id);
      return conversations.find(c => c.id === id)!.agent;
    },
    postText: async (id: number, text: string) => {
      const c = conversations.find(x => x.id === id);
      if (!c) throw Object.assign(new Error(`Chatwoot POST /conversations/${id}/messages -> 404`), { status: 404, gone: true });
      c.thread.push(text);
      return { id: ++ids };
    },
    sourceIds: async () => [],
    setMessageStatus: async (_conversation: number, _message: string, status: string, error?: string) =>
      void statuses.push([status, error].filter(Boolean).join(': ')),
  };
  /** A conversation somebody starts in Chatwoot. */
  const begin = (contactId: number, agent = true): Conversation => {
    const c = { id: ++ids + 100, contact: contacts.find(x => x.id === contactId)!, open: true, agent, thread: [] };
    conversations.push(c);
    return c;
  };
  const engine = {
    canonicalChatId: async (s: string, c: string) => {
      if (deleted.includes(s)) throw new Error(`Session ${s} has no active engine (unknown or not started)`);
      return phones[c] ?? c;
    },
    getContactById: async (_s: string, _c: string): Promise<unknown> => null,
  };
  const lock = new KeyedAsyncLock();
  const handover = { set: async (key: { sessionId: string; chatId: string }, state: string) => void (held[`${key.sessionId} ${key.chatId}`] = state) };
  const log = () => {};
  const inbound = (sessionId: string) =>
    ({
      lock, client, store, engine, handover, instanceId: sessionId, relayGroups: true, relayMedia: true, relayOwnMessages: true,
      backfillLimit: 0, backfillAllOnce: false, log, onInboundLost: () => {}, onRelayError: () => {}, onBackfillExhausted: () => {},
    }) as unknown as InboundDeps;
  const outbound = {
    lock, store, engine, handover, inboxId: 7, log, onReply: () => {}, clientFor: () => client, sessions: () => [...heard],
    conversations: {
      send: async (env: { sessionId: string; chatId: string; text?: string }) => {
        if (deleted.includes(env.sessionId)) throw new Error(`Session ${env.sessionId} has no active engine (unknown or not started)`);
        assert.equal(env.sessionId, scoped ?? env.sessionId); // an instance sends from its own session only
        sent.push(`${env.sessionId} ${env.chatId} ${env.text}`);
        return { messageId: `WA${++ids}` };
      },
    },
  } as unknown as OutboundDeps;
  const message = (chatId: string, body: string, fromMe: boolean) =>
    ({ id: `m${++ids}`, from: chatId, to: 'me', chatId, body, type: 'chat', timestamp: 1, fromMe, isGroup: false }) as IncomingMessage;
  const webhook = async (scope: string | undefined, event: Record<string, unknown>): Promise<string> => {
    const body = JSON.stringify({ account: { id: 3 }, inbox: { id: 7 }, ...event });
    const req = { instanceId: 'i', sessionId: scope, method: 'POST', headers: {}, query: {}, body, rawBody: body, verified: true, deliveryId: 'd' } as WebhookRequest;
    scoped = scope;
    const result = await handleOutbound(outbound, req).then(() => 'taken', (err: Error) => err.message);
    await settle();
    return result;
  };
  return {
    store, client, engine, contacts, conversations, sent, statuses, held, phones, deleted, heard, asked, begin, webhook,
    threads: () => conversations.map(c => c.thread),
    receive: (sessionId: string, chatId: string, body: string) => {
      heard.add(sessionId);
      return handleInbound(inbound(sessionId), sessionId, 'Engine', message(chatId, body, false));
    },
    own: (sessionId: string, chatId: string, body: string) => {
      heard.add(sessionId);
      return handleSent(inbound(sessionId), sessionId, 'Engine', message(chatId, body, true));
    },
    /** An agent's reply, announced to the instances with these session scopes. */
    reply: async (conversation: Conversation, content: string, ...scopes: Array<string | undefined>): Promise<string[]> => {
      const { id, identifier, phone } = conversation.contact;
      const event = {
        event: 'message_created', message_type: 'outgoing', private: false, id: ++ids, content,
        conversation: { id: conversation.id, contact_inbox: { source_id: `src${id}` }, meta: { sender: { id, identifier: identifier ?? null, phone_number: phone ?? null } } },
      };
      const results: string[] = [];
      for (const scope of scopes.length ? scopes : ['s1']) results.push(await webhook(scope, event));
      return results;
    },
  };
}

test('a chat linked under its phone number keeps its thread when WhatsApp names it by lid, also after the link was lost', async () => {
  for (const lost of [false, true]) {
    const w = world();
    await w.receive('s1', PHONE, 'first');
    if (lost) await w.store.unlinkByChatId('s1', PHONE);
    await w.receive('s1', LID, 'second');
    await w.receive('s1', LID, 'third');
    assert.deepEqual(w.threads(), [['first', 'second', 'third']]);
    assert.deepEqual(await w.reply(w.conversations[0], 'answer'), ['taken']);
    assert.deepEqual(w.sent, [`s1 ${PHONE} answer`]);
  }
});

test('a chat linked under its lid takes messages that name the contact by phone number', async () => {
  const w = world();
  await w.receive('s1', LID, 'where is my order?');
  await w.own('s1', PHONE, 'It has left our store.');
  await w.receive('s1', PHONE, 'thank you');
  assert.deepEqual(w.threads(), [['where is my order?', 'It has left our store.', 'thank you']]);
});

test('a lid link of an earlier version, which has only the number sent to Chatwoot, takes them too', async () => {
  const w = world();
  w.contacts.push({ id: 1, identifier: LID, name: 'Rina', phone: '+62811' });
  const conversation = w.begin(1, false);
  await w.store.link('s1', LID, 's1', { conversationId: conversation.id, contactId: 1, sourceId: 'src1', name: 'Rina', phone: '+62811' });
  await w.own('s1', PHONE, 'It has left our store.');
  assert.deepEqual(w.threads(), [['It has left our store.']]);
});

test('an answer sent while the first message of a chat is on its way stands below it', async () => {
  const w = world();
  const { createContact } = w.client;
  let open!: () => void;
  const gate = new Promise<void>(resolve => (open = resolve));
  w.client.createContact = async (...args) => { await gate; return createContact(...args); };
  const first = w.receive('s1', LID, 'are you open?');
  await settle();
  const answer = w.own('s1', LID, 'Yes, until eight.');
  await settle();
  open();
  await Promise.all([first, answer]);
  assert.deepEqual(w.threads(), [['are you open?', 'Yes, until eight.']]);
});

test('while the gateway cannot look a lid up, a message of an unknown one is queued instead of starting a second thread', async () => {
  const w = world();
  await w.receive('s1', PHONE, 'first');
  const { canonicalChatId } = w.engine;
  w.engine.canonicalChatId = async () => { throw new Error('capability call rejected: too many concurrent capability calls'); };
  await w.receive('s1', LID, 'second');
  assert.deepEqual([w.contacts.length, w.threads()], [1, [['first']]]);
  assert.deepEqual((await w.store.listRetries()).map(r => r.msg.body), ['second']);
  // A chat that is linked under the id it is named by needs no lookup.
  await w.receive('s1', PHONE, 'third');
  assert.deepEqual(w.threads(), [['first', 'third']]);
  w.engine.canonicalChatId = canonicalChatId;
});

test('the contact list of the engine names the number of a lid the gateway has no pair for', async () => {
  const w = world();
  await w.receive('s1', PHONE, 'first');
  delete w.phones[LID];
  w.engine.getContactById = async (_s, c) => (c === LID ? { id: PHONE, name: 'Rina' } : null);
  await w.receive('s1', LID, 'second');
  assert.deepEqual(w.threads(), [['first', 'second']]);

  // It does not know the number, or cannot be asked: the chat gets its own thread, as before.
  for (const answer of [async () => null, async () => ({ id: '7@lid' }), async () => { throw new Error('Session s1 has no active engine'); }]) {
    w.engine.getContactById = answer;
    const chats = w.conversations.length;
    await w.receive('s1', `7${chats}@lid`, 'hello');
    assert.equal(w.conversations.length, chats + 1);
  }
});

test('a chat Chatwoot assigned to an agent as it was created is held for the agent', async () => {
  const w = world();
  w.client.assignNew = true;
  await w.receive('s1', PHONE, 'hello');
  assert.deepEqual(w.held, { [`s1 ${PHONE}`]: 'human' });
});

test('so is a chat that is linked to a conversation an agent already has', async () => {
  const w = world();
  w.contacts.push({ id: 1, identifier: PHONE, name: 'Rina', phone: '+62811' });
  w.begin(1, true);
  await w.receive('s1', PHONE, 'hello');
  assert.deepEqual([w.held, w.threads()], [{ [`s1 ${PHONE}`]: 'human' }, [['hello']]]);
});

test('the assignee is read once per conversation, and again after a failed read', async () => {
  const w = world();
  const { hasAgent } = w.client;
  w.client.hasAgent = async () => { throw new Error('Chatwoot GET /conversations/101 -> 502'); };
  await w.receive('s1', PHONE, 'first');
  w.client.hasAgent = hasAgent;
  await w.receive('s1', PHONE, 'second');
  await w.receive('s1', PHONE, 'third');
  assert.deepEqual([w.asked.length, w.held, w.threads()], [1, {}, [['first', 'second', 'third']]]);
});

test('an assignment that is announced while the assignee is read wins', async () => {
  const w = world();
  w.client.hasAgent = async id => {
    await w.webhook('s1', {
      event: 'conversation_updated', id, inbox_id: 7, meta: { assignee: null },
      changed_attributes: [{ assignee_id: { previous_value: 4, current_value: null } }],
    });
    return true;
  };
  await w.receive('s1', PHONE, 'hello');
  assert.deepEqual(w.held, { [`s1 ${PHONE}`]: 'bot' });
});

test('a customer who writes to two numbers has a conversation with each, and a reply goes out once, from its own number', async () => {
  for (const scopes of [['s1', 's2'], ['s2', 's1'], [undefined]]) {
    const w = world();
    await w.receive('s1', PHONE, 'to number one');
    await w.receive('s2', PHONE, 'to number two');
    assert.deepEqual(w.threads(), [['to number one'], ['to number two']]);
    await w.reply(w.conversations[0], 'one', ...scopes);
    await w.reply(w.conversations[1], 'two', ...scopes);
    assert.deepEqual(w.sent, [`s1 ${PHONE} one`, `s2 ${PHONE} two`]);
  }
});

test('a session that was deleted and paired again takes over its conversations, before or after the customer writes', async () => {
  for (const scope of [undefined, 's2']) {
    const w = world();
    await w.receive('s1', PHONE, 'first');
    await w.receive('s1', '62822@c.us', 'hello');
    w.deleted.push('s1');
    await w.receive('s2', PHONE, 'second');
    assert.deepEqual(w.threads(), [['first', 'second'], ['hello']]);
    assert.deepEqual(await w.reply(w.conversations[0], 'written after', scope), ['taken']);
    assert.deepEqual(await w.reply(w.conversations[1], 'written before', scope), ['taken']);
    assert.deepEqual(w.sent, [`s2 ${PHONE} written after`, 's2 62822@c.us written before']);
    await w.receive('s2', '62822@c.us', 'thank you');
    assert.deepEqual(w.threads(), [['first', 'second'], ['hello', 'thank you']]);
  }
});

test('a file of an agent goes out two seconds after Chatwoot has announced it', async t => {
  const w = pluginWorld(t);
  await w.start();
  await w.write('hello');
  const attachments = [{ file_type: 'file', data_url: 'https://chat.example.com/rails/active_storage/blobs/redirect/x/offer.pdf' }];
  const delivery = w.webhook(PHONE, { event: 'message_created', message_type: 'outgoing', id: 900, content: 'our offer', attachments });
  await settle();
  t.mock.timers.tick(1_900);
  await settle();
  assert.equal(w.sent.length, 0);
  t.mock.timers.tick(100);
  await delivery;
  assert.deepEqual(w.sent.map(e => [e.type, e.text, e.mediaUrl]), [['file', 'our offer', attachments[0].data_url]]);
});

test('a session that connects leaves its number', async t => {
  const w = pluginWorld(t);
  await w.start();
  await w.emit('session:ready', 's1', { phone: '62899', pushName: 'Shop' });
  await w.emit('session:ready', 's2', { phone: null, pushName: null });
  assert.deepEqual(w.data.get('numbers'), { s1: '62899' });
});

test('a session that was connected before its instance was made leaves its number with the first message', async t => {
  const w = pluginWorld(t);
  await w.start();
  await w.write('seen by nobody', { sessionId: 's1', chatId: 'status@broadcast', to: 'status@broadcast', isStatusBroadcast: true });
  await w.write('to its privacy id', { sessionId: 's1', to: '77@lid' });
  assert.equal(w.data.has('numbers'), false);
  await w.write('hello', { sessionId: 's1', to: '62899@c.us' });
  await w.write('in a group', { sessionId: 's2', chatId: '120363@g.us', from: '120363@g.us', isGroup: true, to: '62888@c.us' });
  assert.deepEqual(w.data.get('numbers'), { s1: '62899', s2: '62888' });
});

test('the conversation of a deleted session goes to the number the customer also writes to', async () => {
  const w = world();
  await w.receive('s1', PHONE, 'to the old number');
  await w.receive('s2', PHONE, 'to number two');
  await w.receive('s3', '62822@c.us', 'to number three');
  w.deleted.push('s1');
  assert.deepEqual(await w.reply(w.conversations[0], 'answer', 's3', 's2'), ['taken', 'taken']);
  assert.deepEqual(w.sent, [`s2 ${PHONE} answer`]);
});

test('a session paired again keeps the conversation of its number when the customer writes to another number too', async () => {
  for (const scopes of [[undefined], ['s2', 's4'], ['s4', 's2']]) {
    const w = world();
    await w.store.noteNumber('s2', '62888');
    for (const session of ['s1', 's4', 's3', 'silent', 'elsewhere']) await w.store.noteNumber(session, '62899');
    await w.receive('s1', PHONE, 'to number one');
    await w.receive('s2', PHONE, 'to number two');
    await w.receive('s3', '62822@c.us', 'hello');
    await w.receive('s4', '62833@c.us', 'hello');
    w.heard.add('silent');
    w.deleted.push('s1', 's3', 'silent');
    assert.ok((await w.reply(w.conversations[0], 'answer', ...scopes)).every(result => result === 'taken'));
    assert.deepEqual(w.sent, [`s4 ${PHONE} answer`]);
    await w.receive('s4', PHONE, 'thanks');
    await w.receive('s2', PHONE, 'and you?');
    assert.deepEqual(w.threads().slice(0, 2), [['to number one', 'thanks'], ['to number two', 'and you?']]);
  }
});

test('so it does after the plugin has been started again and has not heard from it since', async () => {
  for (const heard of [[], ['s2']]) for (const scopes of [[undefined], ['s2', 's3'], ['s3', 's2']]) {
    const w = world();
    await w.store.noteNumber('s2', '62888');
    for (const session of ['s1', 's3']) await w.store.noteNumber(session, '62899');
    await w.receive('s1', PHONE, 'to number one');
    await w.receive('s2', PHONE, 'to number two');
    await w.receive('s3', '62822@c.us', 'hello');
    w.deleted.push('s1');
    w.heard.clear();
    for (const session of heard) w.heard.add(session);
    assert.ok((await w.reply(w.conversations[0], 'answer', ...scopes)).every(result => result === 'taken'));
    assert.deepEqual(w.sent, [`s3 ${PHONE} answer`]);
  }
});

test('the number of a session that was given up does not hold back an answer', async () => {
  for (const scopes of [[undefined], ['s2']]) {
    const w = world();
    for (const session of ['s1', 'silent']) await w.store.noteNumber(session, '62899');
    await w.receive('s1', PHONE, 'to number one');
    await w.receive('s2', PHONE, 'to number two');
    w.heard.add('silent');
    w.deleted.push('s1', 'silent');
    assert.deepEqual(await w.reply(w.conversations[0], 'answer', ...scopes), ['taken']);
    assert.deepEqual(w.sent, [`s2 ${PHONE} answer`]);
  }
});

test('a message in a conversation an agent starts reaches the contact, and the answer comes back into it', async () => {
  for (const chatId of [PHONE, LID]) {
    const w = world();
    await w.receive('s1', chatId, 'my phone is broken');
    w.conversations[0].open = false;
    const started = w.begin(w.contacts[0].id);
    assert.deepEqual(await w.reply(started, 'It is repaired.'), ['taken']);
    assert.deepEqual(w.sent, [`s1 ${chatId} It is repaired.`]);
    await w.receive('s1', chatId, 'on my way');
    assert.deepEqual(w.threads(), [['my phone is broken'], ['on my way']]);
    // The agent has the new conversation, so the bots stay out of it.
    assert.equal(w.held[`s1 ${chatId}`], 'human');
    // The resolved one still reaches the customer.
    await w.reply(w.conversations[0], 'Bring the receipt.');
    assert.deepEqual(w.sent.slice(1), [`s1 ${chatId} Bring the receipt.`]);
  }
});

test('an agent can start a conversation with a contact that has only a phone number', async () => {
  const w = world();
  await w.receive('s1', '62822@c.us', 'hello');
  w.contacts.push({ id: 50, name: 'New customer', phone: '+62 811' });
  assert.deepEqual(await w.reply(w.begin(50), 'Welcome!'), ['taken']);
  assert.deepEqual(w.sent, [`s1 ${PHONE} Welcome!`]);
  assert.equal((await w.store.getByChat('s1', PHONE))?.backfillDone, false); // its history comes with the answer
  await w.receive('s1', LID, 'thanks');
  assert.deepEqual(w.threads(), [['hello'], ['thanks']]);
  w.contacts.push({ id: 51, name: 'Another', phone: '+62 833' });
  w.client.sourceIds = async () => { throw new Error('Chatwoot GET /conversations/104/messages -> 502'); };
  assert.deepEqual(await w.reply(w.begin(51), 'Welcome!'), ['taken']);
  assert.deepEqual(w.sent.slice(1), ['s1 62833@c.us Welcome!']);
});

test('a conversation an agent starts after changing the phone number of the contact goes to the new number', async () => {
  for (const [identifier, phone, to] of [
    [PHONE, '+62 899', '62899@c.us'],
    [LID, '+62 899', '62899@c.us'], // the gateway knows that this is PHONE
    ['77@lid', '+62 899', '77@lid'], // it does not know whose this is
    ['551187654321@c.us', '+55 11 98765-4321', '551187654321@c.us'], // the same number as WhatsApp writes it
  ]) {
    const w = world();
    await w.receive('s1', '62822@c.us', 'hello');
    w.contacts.push({ id: 50, name: 'Rina', identifier, phone });
    assert.deepEqual(await w.reply(w.begin(50), 'It is repaired.'), ['taken']);
    assert.deepEqual(w.sent, [`s1 ${to} It is repaired.`]);
  }
});

test('a conversation an agent starts goes out although the first session heard from is gone', async () => {
  for (const relayed of [true, false]) for (const [phone, to] of [['+62 811', LID], ['+62 899', '62899@c.us']]) {
    const w = world();
    if (relayed) await w.receive('s1', '62822@c.us', 'hello');
    else w.heard.add('s1');
    await w.receive('s2', '62833@c.us', 'hello');
    w.deleted.push('s1');
    w.contacts.push({ id: 50, name: 'Rina', identifier: LID, phone }); // the gateway knows LID as +62 811
    assert.deepEqual(await w.reply(w.begin(50), 'It is repaired.', undefined), ['taken']);
    assert.deepEqual(w.sent, [`s2 ${to} It is repaired.`]);
  }
});

test('with several numbers on one inbox a started conversation goes out from the one that knows the contact, once', async () => {
  for (const scopes of [['s2', 's1'], [undefined]]) {
    const w = world();
    await w.receive('s1', PHONE, 'hello');
    await w.receive('s2', '62822@c.us', 'hello');
    w.conversations[0].open = false;
    await w.reply(w.begin(w.contacts[0].id), 'It is repaired.', ...scopes);
    assert.deepEqual(w.sent, [`s1 ${PHONE} It is repaired.`]);
  }
});

test('a reply that cannot be routed fails with the reason instead of looking sent', async () => {
  const w = world();
  await w.receive('s1', PHONE, 'hello');
  await w.receive('s2', '62822@c.us', 'hello');
  w.contacts.push({ id: 50, identifier: 'crm-4711', name: 'Website visitor' }, { id: 51, name: 'New customer', phone: '+62833' });
  assert.deepEqual(await w.reply(w.begin(50), 'Hi'), ['the contact of this conversation has neither a WhatsApp id nor a phone number']);
  assert.deepEqual(await w.reply(w.begin(51), 'Hi', undefined), ['more than one WhatsApp session could send this message']);
  assert.deepEqual(w.sent, []);
  assert.deepEqual(w.statuses, [
    'failed: the contact of this conversation has neither a WhatsApp id nor a phone number',
    'failed: more than one WhatsApp session could send this message',
  ]);
});

test('after a restart an instance for all sessions still finds the only one that has chats', async () => {
  const w = world();
  const link: ChatLink = { conversationId: 7, contactId: 1, sourceId: 'src1', assigneeRead: true };
  await w.store.link('s1', '62822@c.us', 's1', link);
  w.contacts.push({ id: 50, name: 'New customer', phone: '+62811' });
  assert.deepEqual(await w.reply(w.begin(50), 'Welcome!', undefined), ['taken']);
  assert.deepEqual(w.sent, [`s1 ${PHONE} Welcome!`]);
});
