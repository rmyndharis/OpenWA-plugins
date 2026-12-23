import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BUDI, pluginWorld, RINA } from './fixtures/plugin-world.ts';

// What version 0.9.31 left behind in the plugin storage, in the gateway's mapping table and in Chatwoot, written by that
// version itself. It had imported the history of all chats, an agent held RINA's, two contacts were known by a privacy id
// (DEWI by nothing else, since she had not written again), BUDI had written to both sessions, and a message each of RINA
// and SITI waited for a Chatwoot that was away.
const saved = JSON.parse(readFileSync(new URL('./fixtures/stored-by-0.9.31.json', import.meta.url), 'utf8'));

const LID = '99@lid';
const DEWI = '88@lid';
const SITI = '62844@c.us';
const NUMBERS: Record<string, string> = { [LID]: '62833@c.us', [DEWI]: '62855@c.us' };

async function updated(t: TestContext) {
  const w = pluginWorld(t);
  const { storage, rows, contacts, conversations, lastId, handover } = structuredClone(saved);
  for (const [key, value] of Object.entries(storage)) w.data.set(key, value);
  for (const [id, conversation] of conversations) w.conversations.set(id, conversation);
  w.rows.push(...rows);
  w.contacts.push(...contacts);
  Object.assign(w, { lastId, handover });
  w.config.baseUrl = 'https://chat.example.com';
  w.lookup = async (_session, chatId) => NUMBERS[chatId] ?? chatId;
  await w.start();
  return w;
}

test('messages 0.9.31 had queued arrive after the update', async t => {
  const w = await updated(t);
  assert.equal(w.queued(), 2);
  await w.emit('session:ready', 's1');
  await w.wait(1);
  assert.deepEqual(w.thread(RINA).slice(-2), ['Good morning, Rina.', 'where are you?']);
  assert.deepEqual(w.thread(SITI), ['my order please']);
  assert.equal(w.queued(), 0);
});

test('nothing 0.9.31 had relayed is relayed again', async t => {
  const w = await updated(t);
  const before = w.threads();
  await w.emit('message:received', 's1', saved.relayed);
  await w.emit('message:sent', 's1', { ...saved.relayed, id: saved.replied.id, body: saved.replied.text, fromMe: true });
  const answer = w.conversations.get(2)!.thread.find(p => p.content === saved.replied.text)!;
  await w.webhook(RINA, { event: 'message_created', ...answer });
  assert.deepEqual(w.threads(), before);
  assert.deepEqual(w.sent, []);
});

test('no chat 0.9.31 had linked is imported once more', async t => {
  const w = await updated(t);
  Object.assign(w.config, { backfillLimit: 10, backfillAllOnce: true });
  const before = [RINA, BUDI, LID].map(chatId => w.thread(chatId));
  for (const [chatId, lines] of [[RINA, before[0]], [BUDI, before[1]], [LID, before[2]]] as const) {
    w.history.set(chatId, lines.map(line => w.message(line, { chatId, timestamp: 1_799_000_000 })));
    await w.write('hello again', { chatId, from: chatId });
  }
  await w.wait(1);
  assert.deepEqual([RINA, BUDI, LID].map(chatId => w.thread(chatId).filter(line => line !== 'where are you?')), before.map(lines => [...lines, 'hello again']));
});

test('a chat 0.9.31 linked by privacy id takes what is sent to its phone number, and an answer reaches it', async t => {
  const w = await updated(t);
  await w.write('Yes, until nine.', { chatId: '62833@c.us', fromMe: true });
  assert.deepEqual(w.thread(LID), ['good evening', 'are you open?', 'Yes, until nine.']);
  await w.wait(1);
  await w.write('Your order is on its way.', { chatId: '62855@c.us', fromMe: true });
  assert.deepEqual(w.thread(DEWI), ['thanks', 'Your order is on its way.']);
  await w.reply('Come in.', LID);
  assert.deepEqual(w.sent.map(s => `${s.sessionId} ${s.chatId} ${s.text}`), [`s1 ${LID} Come in.`]);
});

test('a conversation 0.9.31 gave to two numbers answers from one of them, and the other gets its own', async t => {
  const w = await updated(t);
  await w.reply('How can I help?', BUDI, ['s1', 's2']);
  assert.equal(w.sent.length, 1);
  for (const sessionId of ['s1', 's2']) await w.write(`to ${sessionId}`, { chatId: BUDI, from: BUDI, sessionId });
  const threads = w.threads().slice(3);
  assert.deepEqual(threads.map(thread => thread.filter(line => line.startsWith('to '))).sort(), [['to s1'], ['to s2']]);
});

test('a hold 0.9.31 recorded ends when the agent is taken off', async t => {
  const taken = (at: number) =>
    ({ event: 'conversation_updated', changed_attributes: [{ assignee_id: { previous_value: 5, current_value: null } }, { updated_at: { current_value: new Date(at).toISOString() } }] });
  const w = await updated(t);
  await w.webhook(RINA, taken(1_799_996_000_000));
  assert.equal(w.handover[`s1 ${RINA}`], 'human'); // Chatwoot committed this one before the assignment
  await w.webhook(RINA, taken(1_799_999_000_000));
  assert.equal(w.handover[`s1 ${RINA}`], 'bot');
});

test('and with the conversation it was made in', async t => {
  const w = await updated(t);
  w.conversations.delete(2);
  await w.write('hello again');
  assert.equal(w.thread(RINA).at(-1), 'hello again');
  assert.equal(w.handover[`s1 ${RINA}`], 'bot');
});

test('an agent reply in a conversation linked before 0.9.14 goes to the contact it names', async t => {
  const w = await updated(t);
  for (const key of [...w.data.keys()]) if (key.startsWith('mapb:')) w.data.delete(key);
  // A link that names neither the Chatwoot nor the account it belongs to.
  w.rows.splice(0, w.rows.length, { sessionId: 's1', chatId: RINA, instanceId: 's1', id: '2' });
  w.data.set(`conv:s1:${RINA}`, { conversationId: 2, contactId: 1, sourceId: 'src1' });
  for (const key of ['wa:2', 'wa:s1:2']) w.data.set(key, { sessionId: 's1', chatId: RINA });
  await w.reply('It is ready.');
  assert.deepEqual(w.sent.map(s => `${s.sessionId} ${s.chatId} ${s.text}`), [`s1 ${RINA} It is ready.`]);
  await w.write('thank you');
  assert.deepEqual(w.thread(RINA).slice(-3), ['It is ready.', 'where are you?', 'thank you']);
});
