import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUDI, pluginWorld as setup, RINA, type Answer } from './fixtures/plugin-world.ts';
import type { PluginContext } from '../types/openwa';

// What becomes of a message Chatwoot does not take, or not yet.

for (const [name, answer] of [
  ['it cannot be reached', 'no answer'],
  ['its proxy answers 502', { status: 502, body: '<html>Bad Gateway</html>' }],
  ['its proxy answers 404', { status: 404, body: '<html>Not Found</html>' }],
  ['it does not accept the API token', { status: 401, body: '{"error":"Invalid Access Token"}' }],
] as Array<[string, Answer]>) {
  test(`messages wait while Chatwoot is away, however long, and then arrive in their order (${name})`, async t => {
    const w = setup(t);
    await w.start();
    await w.write('hello');
    w.refuse = () => answer;
    await w.write('is this still available?');
    await w.write('hello?', { chatId: BUDI });
    await w.write('It is.', { fromMe: true });
    await w.wait(12);
    await w.write('great');
    const during = await w.health();
    assert.equal(during.healthy, false);
    assert.match(during.message ?? '', /4 message\(s\) pending retry.*last error/);

    w.refuse = null;
    await w.wait(1);
    assert.deepEqual(w.threads(), [['hello', 'is this still available?', 'It is.', 'great'], ['hello?']]);
    assert.equal(w.queued(), 0);
    assert.deepEqual(await w.health(), { healthy: true, message: undefined });
  });
}

test('one failed request does not change the order of a chat', async t => {
  const w = setup(t);
  await w.start();
  await w.write('hello');
  let failures = 1;
  w.refuse = (method, path) => (method === 'POST' && path.endsWith('/messages') && failures-- > 0 ? { status: 502 } : null);
  await w.write('please cancel order 7');
  await w.write('no wait, keep it');
  await w.write('Order 7 stays.', { fromMe: true });
  assert.deepEqual(w.threads(), [['hello', 'please cancel order 7', 'no wait, keep it', 'Order 7 stays.']]);
  assert.equal(w.queued(), 0);
});

test('messages of both sides that come in at once, as after a reconnect, keep their order', async t => {
  const w = setup(t);
  await w.start();
  await w.write('hello');
  await Promise.all(['one', 'Two.', 'three', 'Four.', 'five'].map(body => w.write(body, { fromMe: body.endsWith('.') })));
  assert.deepEqual(w.threads(), [['hello', 'one', 'Two.', 'three', 'Four.', 'five']]);
});

for (const fromMe of [false, true]) {
  const whose = fromMe ? 'an own message' : 'a message';
  test(`${whose} on its way when the plugin stops arrives after the restart, once`, async t => {
    for (const moment of ['before Chatwoot has it', 'after Chatwoot has it']) {
      const w = setup(t);
      await w.start();
      await w.write('hello');
      // The plugin stops while the request is under way, before or after Chatwoot has done its work.
      let stops = 1;
      const stop = (method: string, path: string): boolean => {
        if (method !== 'POST' || !path.endsWith('/messages') || stops-- <= 0) return false;
        w.stop();
        return true;
      };
      if (moment.startsWith('before')) w.refuse = (method, path) => (stop(method, path) ? 'no answer' : null);
      else w.lose = stop;
      await w.write('see you at eight', { fromMe });
      await w.write('or nine', { fromMe });

      await w.start();
      await w.emit('session:ready', 's1');
      await w.wait(1);
      assert.deepEqual(w.threads(), [['hello', 'see you at eight']], moment);
      assert.equal(w.queued(), 0);
      await w.wait(3);
      assert.deepEqual(w.threads(), [['hello', 'see you at eight']], moment);
      t.mock.timers.reset();
    }
  });
}

test('a post whose answer is lost every time is there once', async t => {
  const w = setup(t);
  await w.start();
  await w.write('hello');
  w.lose = (method, path) => method === 'POST' && path.endsWith('/messages');
  await w.write('one');
  await w.write('two');
  await w.wait(8);
  assert.deepEqual(w.threads(), [['hello', 'one', 'two']]);
  assert.equal(w.queued(), 0);
});

test('a post whose answer is lost is there once, however many messages follow it before the next try', async t => {
  const w = setup(t);
  w.slow = 240;
  await w.start();
  for (let i = 0; i < 25; i++) await w.write('earlier');
  await w.wait(100);
  w.refuse = () => 'no answer';
  const waiting = Array.from({ length: 45 }, (_, i) => `message ${i}`);
  for (const text of waiting) await w.write(text);
  w.refuse = null;
  w.lose = (method, path, body) => method === 'POST' && body.includes('"message 0"');
  await w.wait(2);
  assert.deepEqual(w.thread(RINA).slice(25), waiting);
  assert.equal(w.queued(), 0);
  await w.wait(20);
  w.refuse = () => 'no answer';
  await w.write('later');
  w.refuse = null;
  w.requests.length = 0;
  await w.wait(1);
  assert.equal(w.requests.filter(r => r.startsWith('GET') && r.endsWith('/messages')).length, 1, 'it looks no further back than it has to');
});

for (const chat of ['a new chat', 'a chat whose conversation was deleted', 'a message without an id']) {
  test(`a message waits as long as its session has no engine to look up its lid, and is not given up (${chat})`, async t => {
    const w = setup(t);
    await w.start();
    if (chat === 'a chat whose conversation was deleted') await w.write('hello', { chatId: '99@lid' });
    w.conversations.clear();
    const { lookup } = w;
    w.lookup = async () => { throw new Error('Session s1 has no active engine (unknown or not started)'); };
    await w.write('are you open?', { chatId: '99@lid', ...(chat === 'a message without an id' ? { id: '' } : {}) });
    await w.wait(8);
    assert.deepEqual([w.threads(), w.queued()], [[], 1]);
    w.lookup = lookup;
    await w.wait(1);
    assert.deepEqual([w.threads(), w.queued()], [[['are you open?']], 0]);
    assert.equal((await w.health()).healthy, true);
  });
}

test('a message Chatwoot refuses holds up no other one, and is given up after five tries', async t => {
  const w = setup(t);
  await w.start();
  await w.write('hello');
  let tries = 0;
  w.refuse = (method, path, body) => {
    if (method !== 'POST' || !path.endsWith('/messages') || !body.includes('bad')) return null;
    tries++;
    return { status: 422, body: '{"error":"Validation failed"}' };
  };
  await w.write('bad');
  await w.write('good');
  assert.deepEqual(w.threads(), [['hello', 'good']]);
  await w.wait(8);
  assert.equal(tries, 5);
  assert.equal(w.queued(), 0);
  const { healthy, message } = await w.health();
  assert.equal(healthy, false);
  assert.match(message ?? '', /1 dead-lettered/);
});

const forbidden = { status: 403, body: '<html><title>403 Forbidden</title></html>' };

test('a message a firewall in front of Chatwoot blocks holds up no other one of its chat, and arrives when it is let through', async t => {
  const w = setup(t);
  await w.start();
  await w.write('hello');
  w.refuse = (method, path, body) => (method === 'POST' && path.endsWith('/messages') && body.includes('SELECT') ? forbidden : null);
  await w.write('SELECT * FROM orders');
  await w.write('one');
  await w.write('Two is on its way.', { fromMe: true });
  assert.deepEqual(w.threads(), [['hello', 'one', 'Two is on its way.']]);
  await w.wait(12);
  await w.write('three');
  assert.deepEqual(w.threads(), [['hello', 'one', 'Two is on its way.', 'three']]);
  assert.equal(w.queued(), 1);
  assert.equal((await w.health()).healthy, false);
  w.refuse = null;
  await w.wait(2);
  assert.deepEqual(w.threads(), [['hello', 'one', 'Two is on its way.', 'three', 'SELECT * FROM orders']]);
  assert.equal(w.queued(), 0);
});

test('an attachment Chatwoot cannot store holds up no text of its chat', async t => {
  const w = setup(t);
  await w.start();
  await w.write('hello');
  w.refuse = (method, path, body) => (method === 'POST' && path.endsWith('/messages') && body.includes('filename=') ? { status: 500 } : null);
  await w.write('look', { type: 'image', media: { mimetype: 'image/jpeg', filename: 'a.jpg', data: 'AAAA' } });
  await w.write('it is broken');
  await w.write('can you help?');
  assert.deepEqual(w.threads(), [['hello', 'it is broken', 'can you help?']]);
  await w.wait(8);
  w.refuse = null;
  await w.wait(1);
  assert.deepEqual(w.threads(), [['hello', 'it is broken', 'can you help?', 'look']]);
});

test('contacts Chatwoot cannot create do not count as an outage for the other chats', async t => {
  const w = setup(t);
  await w.start();
  await w.write('hello', { chatId: BUDI });
  w.refuse = () => 'no answer';
  for (const chatId of ['62833@c.us', '62844@c.us', '62855@c.us', BUDI]) await w.write('are you open?', { chatId });
  w.refuse = (method, path) => (method === 'POST' && path === '/contacts' ? { status: 500 } : null);
  await w.wait(1);
  assert.deepEqual(w.threads(), [['hello', 'are you open?']]);
  await w.wait(8);
  assert.equal(w.queued(), 3);
  w.refuse = null;
  await w.wait(1);
  assert.deepEqual(w.threads(), [['hello', 'are you open?'], ['are you open?'], ['are you open?'], ['are you open?']]);
});

test('a message that was blocked for long and that Chatwoot then refuses is given up', async t => {
  const w = setup(t);
  await w.start();
  await w.write('hello');
  let answer: Answer = forbidden;
  w.refuse = (method, path) => (method === 'POST' && path.endsWith('/messages') ? answer : null);
  await w.write('SELECT * FROM orders');
  await w.wait(20);
  assert.equal(w.queued(), 1);
  answer = { status: 422 };
  await w.wait(1);
  assert.equal(w.queued(), 0);
  assert.match((await w.health()).message ?? '', /1 dead-lettered/);
});

test('waiting messages arrive in a conversation whose messages Chatwoot cannot list', async t => {
  const w = setup(t);
  await w.start();
  await w.write('hello');
  w.refuse = () => ({ status: 502 });
  await w.write('one');
  await w.write('two');
  w.refuse = (method, path) => (method === 'GET' && path.endsWith('/messages') ? { status: 500 } : null);
  await w.wait(1);
  assert.deepEqual(w.threads(), [['hello', 'one', 'two']]);
});

test('a chat keeps its order when the first message of a new one fails once', async t => {
  const w = setup(t);
  await w.start();
  let failures = 1;
  w.refuse = (method, path) => (method === 'POST' && path.endsWith('/messages') && failures-- > 0 ? { status: 502 } : null);
  await w.write('please cancel order 7');
  await w.write('no wait, keep it');
  assert.deepEqual(w.threads(), [['please cancel order 7', 'no wait, keep it']]);
});

test('one chat that Chatwoot fails on does not keep the waiting messages of the others', async t => {
  const w = setup(t);
  await w.start();
  await w.write('hello');
  await w.write('hello', { chatId: BUDI });
  w.refuse = () => ({ status: 502 });
  await w.write('first', { chatId: BUDI });
  await w.write('second');
  const [, budi] = [...w.conversations.keys()];
  w.refuse = (_method, path) => (path.startsWith(`/conversations/${budi}/`) ? { status: 500 } : null);
  await w.wait(1);
  assert.deepEqual(w.threads(), [['hello', 'second'], ['hello']]);
  assert.equal(w.queued(), 1);
});

test('chats that Chatwoot always fails on do not keep the waiting messages of the others for good', async t => {
  const w = setup(t);
  await w.start();
  const chats = Array.from({ length: 5 }, (_, i) => `6283${i}@c.us`);
  for (const chatId of chats) await w.write('hello', { chatId });
  w.refuse = () => ({ status: 502 });
  for (const chatId of chats) await w.write('still there?', { chatId });
  const broken = [...w.conversations.keys()].slice(0, 3);
  w.refuse = (_method, path) => (broken.some(id => path.startsWith(`/conversations/${id}/`)) ? { status: 500 } : null);
  await w.wait(3);
  assert.deepEqual(w.threads().slice(3), [['hello', 'still there?'], ['hello', 'still there?']]);
  assert.equal(w.queued(), 3);
});

test('messages that cannot be relayed with the present settings do not make the plugin unhealthy', async t => {
  const w = setup(t);
  await w.start();
  w.refuse = () => 'no answer';
  await w.write('hello');
  await w.wait(8);
  assert.equal((await w.health()).healthy, false);
  w.config = { ...w.config, inboxId: 8 };
  await w.plugin.onConfigChange({} as PluginContext, w.config);
  await w.wait(1);
  const { healthy, message } = await w.health();
  assert.equal(healthy, true);
  assert.match(message ?? '', /1 message\(s\) pending retry/);
});

test('while Chatwoot is away a pass asks it for two chats and leaves the others', async t => {
  const w = setup(t);
  await w.start();
  w.refuse = () => 'no answer';
  for (let i = 0; i < 6; i++) await w.write('hello', { chatId: `6283${i}@c.us` });
  w.requests.length = 0;
  await w.wait(1);
  assert.equal(w.requests.length, 2);
  assert.equal(w.queued(), 6);
});

test('waiting messages go on with a new API token as soon as it is saved', async t => {
  const w = setup(t);
  await w.start();
  await w.write('hello');
  w.refuse = () => (w.config.apiToken === 'token' ? { status: 401 } : null);
  await w.write('is anybody there?');
  w.config = { ...w.config, apiToken: 'new token' };
  await w.plugin.onConfigChange({} as PluginContext, w.config);
  await w.wait(1);
  assert.deepEqual(w.threads(), [['hello', 'is anybody there?']]);
});

test('a second report of a waiting message does not post it twice', async t => {
  const w = setup(t);
  await w.start();
  await w.write('hello');
  w.refuse = () => 'no answer';
  const message = await w.write('is anybody there?');
  await w.emit('message:received', 's1', message);
  w.refuse = null;
  await w.emit('message:received', 's1', message);
  await w.wait(2);
  assert.deepEqual(w.threads(), [['hello', 'is anybody there?']]);
});

test('a waiting message of a kind the settings exclude by now is dropped', async t => {
  const w = setup(t);
  await w.start();
  await w.write('hello');
  await w.write('hello all', { chatId: '1203@g.us', isGroup: true });
  w.refuse = () => 'no answer';
  await w.write('from my phone', { fromMe: true });
  await w.write('in the group', { chatId: '1203@g.us', isGroup: true });
  w.refuse = null;
  w.config = { ...w.config, relayOwnMessages: false, relayGroups: false };
  await w.emit('session:ready', 's1');
  await w.wait(1);
  assert.equal(w.queued(), 0);
  assert.deepEqual(w.threads().flat().filter(text => /phone|in the group/.test(text)), []);
});

test('a copy in another quality an earlier version queued is dropped, also when its chat goes on', async t => {
  const w = setup(t);
  await w.start();
  await w.write('hello');
  w.refuse = () => 'no answer';
  await w.write('a photo', { type: 'image' });
  const [key, entry] = [...w.data].find(([k]) => k.startsWith('retry:'))! as [string, { msg: object }];
  w.data.set(key, { ...entry, msg: { ...entry.msg, hdCopyOf: 'the first' } });
  w.refuse = null;
  await w.write('did you get it?');
  assert.deepEqual(w.threads(), [['hello', 'did you get it?']]);
  assert.equal(w.queued(), 0);
});

test('a message that finds the queue full is relayed all the same, and takes the place of the oldest only if it fails', async t => {
  const w = setup(t);
  await w.start();
  await w.write('hello');
  w.refuse = () => 'no answer';
  for (let i = 0; i < 80; i++) await w.write(`waits ${i}`, { chatId: `6283${i}@c.us` });
  w.refuse = (_method, path) => (path.startsWith('/contacts') ? { status: 502 } : null);
  await w.write('goes through');
  assert.deepEqual(w.threads(), [['hello', 'goes through']]);
  assert.equal(w.queued(), 80);

  w.refuse = () => 'no answer';
  await w.write('has to wait');
  assert.equal(w.queued(), 80);
  w.refuse = null;
  await w.wait(1);
  assert.equal(w.queued(), 0);
  const threads = w.threads();
  assert.deepEqual(threads[0], ['hello', 'goes through', 'has to wait']);
  assert.deepEqual(threads.slice(1).map(([text]) => text), Array.from({ length: 79 }, (_, i) => `waits ${i + 1}`));
});

test('at the storage limit new and known chats go on in both directions, and the health says so', async t => {
  const w = setup(t);
  w.config.backfillLimit = 5;
  w.history.set(BUDI, [w.message('last week', { chatId: BUDI, timestamp: 1_799_400_000 })]);
  await w.start();
  await w.write('hello');
  w.fill();
  await w.write('are you open?');
  await w.write('We are.', { fromMe: true });
  await w.write('hi', { chatId: BUDI });
  await w.write('and tomorrow?', { chatId: BUDI });
  await w.write('Tomorrow too.', { chatId: BUDI, fromMe: true });
  assert.deepEqual(w.thread(RINA), ['hello', 'are you open?', 'We are.']);
  assert.deepEqual(w.thread(BUDI), ['last week', 'hi', 'and tomorrow?', 'Tomorrow too.']);
  await w.reply('Shall I book it?', BUDI);
  assert.deepEqual(w.sent.map(s => [s.chatId, s.text]), [[BUDI, 'Shall I book it?']]);
  const health = await w.health();
  assert.equal(health.healthy, false);
  assert.match(health.message ?? '', /storage is full.*PLUGIN_STORAGE_MAX_BYTES/);
  assert.doesNotMatch(health.message ?? '', /LOST/);
});

test('at the storage limit nothing is posted or sent a second time', async t => {
  const w = setup(t);
  await w.start();
  await w.write('hello');
  w.fill();
  await w.emit('message:received', 's1', await w.write('are you open?')); // WhatsApp delivers it twice
  assert.deepEqual(w.thread(RINA), ['hello', 'are you open?']);
  await w.reply('Yes, until eight.');
  const reply = { ...[...w.conversations.values()][0].thread.at(-1)!, content_attributes: {} };
  await w.webhook(RINA, { event: 'message_updated', ...reply }); // Chatwoot shows it as sent
  await w.webhook(RINA, { event: 'message_created', ...reply }); // the gateway repeats its delivery
  assert.deepEqual(w.sent.map(s => s.text), ['Yes, until eight.']);
  assert.match(w.log.join('\n'), /a sent reply could not be recorded .*storage quota exceeded/);
});

test('what the full storage refused is stored once there is room, and not lost with the next restart', async t => {
  const w = setup(t);
  await w.start();
  await w.write('hello');
  w.fill();
  await w.write('hi', { chatId: BUDI });
  assert.equal((await w.health()).healthy, false);
  w.quota = Infinity;
  await w.wait(121); // an hour
  assert.deepEqual(await w.health(), { healthy: true, message: undefined });
  await w.start();
  await w.reply('Good morning.', BUDI);
  assert.deepEqual(w.sent.map(s => [s.chatId, s.text]), [[BUDI, 'Good morning.']]);
});
