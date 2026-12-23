import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUDI, pluginWorld, RINA, settle } from './fixtures/plugin-world.ts';
import type { PluginContext, IncomingMessage } from '../types/openwa';

// The history of a chat in Chatwoot: what is imported, where it stands, and what is left out.

const DAY = 24 * 60 * 60_000;
const ago = (seconds: number) => Math.floor(Date.now() / 1000) - seconds;
const isPost = (method: string, path: string) => method === 'POST' && path.endsWith('/messages');
const pdf = { mimetype: 'application/pdf', filename: 'order.pdf', data: 'AAAA' };

test('the first message of a chat stands below what came before it and above what followed it', async t => {
  const w = pluginWorld(t);
  w.config.backfillLimit = 20;
  await w.start();
  const chat = [w.message('Your order is ready.', { fromMe: true, timestamp: ago(300) }), w.message('thanks', { timestamp: ago(200) })];
  let read!: () => void;
  const reading = new Promise<void>(resolve => (read = resolve));
  w.readHistory = async () => { await reading; return chat; };
  const live = [
    w.message('hello', { timestamp: ago(3) }),
    w.message('Hi, how can we help?', { fromMe: true, timestamp: ago(2) }),
    w.message('my order', { type: 'document', timestamp: ago(1), media: pdf }),
    w.message('it is broken', { timestamp: ago(0) }),
  ];
  for (const m of live) await w.emit(m.fromMe ? 'message:sent' : 'message:received', 's1', m);
  // The window holds them all by the time it is read. A large file is left out of it.
  chat.push(...live.map(m => (m.media ? { ...m, media: undefined } : m)));
  read();
  await settle();
  assert.deepEqual(w.thread(RINA), ['Your order is ready.', 'thanks', 'hello', 'Hi, how can we help?', 'my order<order.pdf>', 'it is broken']);
  assert.equal(w.queued(), 0);
});

test('a message the engine does not list yet keeps its place as well', async t => {
  const w = pluginWorld(t);
  w.config.backfillLimit = 20;
  await w.start();
  w.history.set(RINA, [w.message('one', { timestamp: ago(500) }), w.message('two', { timestamp: ago(400) }), w.message('four', { timestamp: ago(200) })]);
  await w.write('three', { timestamp: ago(300) });
  assert.deepEqual(w.thread(RINA), ['one', 'two', 'three', 'four']);
});

test('what came in while the plugin was off follows the message it had kept', async t => {
  const w = pluginWorld(t);
  w.config.backfillLimit = 20;
  await w.start();
  w.refuse = () => 'no answer';
  const first = await w.write('hello');
  w.stop();
  await w.wait(20);
  w.refuse = null;
  w.history.set(RINA, [first, w.message('anybody there?', { timestamp: ago(400) }), w.message('Yes, sorry.', { fromMe: true, timestamp: ago(300) })]);
  await w.start();
  await w.emit('session:ready', 's1');
  await w.wait(1);
  assert.deepEqual(w.thread(RINA), ['hello', 'anybody there?', 'Yes, sorry.']);
});

test('an outage during an import loses neither the history nor its place above the message', async t => {
  const w = pluginWorld(t);
  w.config.backfillLimit = 20;
  await w.start();
  const older = ['one', 'two', 'three', 'four', 'five', 'six'];
  w.history.set(RINA, older.map((body, i) => w.message(body, { timestamp: ago(300 - i) })));
  let posts = 0;
  w.refuse = (method, path) => (isPost(method, path) && ++posts >= 2 ? { status: 502 } : posts >= 2 ? 'no answer' : null);
  await w.write('seven');
  for (let outage = 1; outage <= 3; outage++) {
    await w.wait(3);
    assert.equal(w.thread(RINA).length, outage);
    posts = 0; // Chatwoot is back, and takes one message before it is away again
  }
  w.refuse = null;
  await w.wait(1);
  assert.deepEqual(w.thread(RINA), [...older, 'seven']);
});

test('an import goes on after a time in which Chatwoot took no posts, but still answered', async t => {
  for (const [passes, bodies] of [[0, ['hello']], [0, ['hello', 'anybody there?', 'hello?']], [20, ['hello', 'anybody there?', 'hello?']]] as const) {
    const w = pluginWorld(t);
    w.config.backfillLimit = 20;
    await w.start();
    const older = Array.from({ length: 8 }, (_, i) => `older ${i}`);
    w.history.set(RINA, older.map((body, i) => w.message(body, { timestamp: ago(300 - i) })));
    const { readHistory } = w;
    let reads = 0;
    w.readHistory = (...args) => { reads++; return readHistory(...args); };
    let posts = 0;
    w.refuse = (method, path) => (isPost(method, path) && ++posts > 3 ? { status: 500 } : null);
    for (const body of bodies) await w.write(body);
    await w.wait(passes);
    assert.ok(reads <= 4, `${reads} reads`);
    w.refuse = null;
    await w.wait(1);
    const thread = w.thread(RINA);
    if (bodies.length > 1) thread.sort((a, b) => Number(b.startsWith('older')) - Number(a.startsWith('older'))); // the message that waited came first
    assert.deepEqual(thread, [...older, ...bodies]);
    assert.deepEqual(await w.health(), { healthy: true, message: undefined });
    t.mock.timers.reset();
  }
});

test('an import gives up a message Chatwoot refuses after three tries, and one it cannot take now after twelve', async t => {
  for (const [answer, tries] of [[{ status: 422 }, 3], [{ status: 503 }, 12], ['no answer', 12]] as const) {
    for (const recovers of [true, false]) {
      const w = pluginWorld(t);
      w.config.backfillLimit = 20;
      await w.start();
      w.history.set(RINA, [w.message('one', { timestamp: ago(300) }), w.message('two', { timestamp: ago(200) })]);
      // The file store of Chatwoot is down, or a firewall blocks a text: one post fails and the others get through.
      w.refuse = (method, path, body) => (isPost(method, path) && body.includes('two') ? answer : null);
      for (let i = 1; i < tries; i++) {
        await w.write(`try ${i}`);
        await w.wait(10);
      }
      if (recovers) w.refuse = null;
      await w.write('thanks');
      assert.equal(w.thread(RINA).includes('two'), recovers);
      assert.equal(/gave up on history import/.test((await w.health()).message ?? ''), !recovers);
      t.mock.timers.reset();
    }
  }
});

test('an import that has failed twice is tried again every five minutes, and what the contact writes in between goes out at once', async t => {
  const w = pluginWorld(t);
  w.config.backfillLimit = 20;
  await w.start();
  w.history.set(RINA, [w.message('old', { timestamp: ago(400) }), w.message('', { type: 'document', media: pdf, timestamp: ago(300) })]);
  w.history.set(BUDI, [w.message('old', { chatId: BUDI, timestamp: ago(400) })]);
  const { readHistory } = w;
  let reads = 0;
  w.readHistory = (...args) => { reads++; return readHistory(...args); };
  w.refuse = (method, path, body) => (isPost(method, path) && body.includes('order.pdf') ? { status: 502 } : null);
  const texts = Array.from({ length: 21 }, (_, i) => `text ${i}`);
  for (const text of texts) {
    await w.write(text);
    assert.equal(w.thread(RINA).at(-1), text);
    await w.wait(2);
  }
  assert.equal(reads, 5); // for the texts 0, 1, 6, 11 and 16
  // A restart ends the pause, and the first try after it begins the next one.
  w.stop();
  await w.start();
  for (const text of ['back', 'again']) {
    texts.push(text);
    await w.write(text);
  }
  assert.equal(reads, 6);
  // Another chat does not wait for that.
  await w.write('hello', { chatId: BUDI });
  assert.deepEqual(w.thread(BUDI), ['old', 'hello']);
  w.refuse = null;
  await w.wait(10);
  await w.write('thanks');
  assert.deepEqual(w.thread(RINA), ['old', ...texts, '<order.pdf>', 'thanks']);
});

test('an import is not given up while Chatwoot takes no messages at all, however long that is', async t => {
  const w = pluginWorld(t);
  w.config.backfillLimit = 20;
  await w.start();
  const older = ['one', 'two', 'three', 'four'];
  w.history.set(RINA, older.map((body, i) => w.message(body, { timestamp: ago(300 - i) })));
  const { readHistory } = w;
  let reads = 0;
  w.readHistory = (...args) => { reads++; return readHistory(...args); };
  let posts = 0;
  w.refuse = (method, path) => (isPost(method, path) && ++posts > 1 ? { status: 500 } : null);
  const texts = Array.from({ length: 60 }, (_, i) => `text ${i}`);
  for (const text of texts) {
    await w.write(text);
    await w.wait(6);
  }
  assert.ok(reads <= 40, `${reads} reads in three hours`);
  w.refuse = null;
  await w.wait(1);
  assert.deepEqual(w.thread(RINA).sort(), [...older, ...texts].sort());
  assert.deepEqual(await w.health(), { healthy: true, message: undefined });
});

test('messages that waited for Chatwoot do not use up the tries of an import', async t => {
  const w = pluginWorld(t);
  w.config.backfillLimit = 20;
  await w.start();
  w.history.set(RINA, [w.message('old', { timestamp: ago(400) }), w.message('', { type: 'document', media: pdf, timestamp: ago(300) })]);
  const { readHistory } = w;
  let reads = 0;
  w.readHistory = (...args) => { reads++; return readHistory(...args); };
  w.refuse = () => 'no answer';
  const texts = Array.from({ length: 15 }, (_, i) => `text ${i}`);
  for (const text of texts) await w.write(text);
  // Chatwoot is back, but not its file store.
  w.refuse = (method, path, body) => (isPost(method, path) && body.includes('order.pdf') ? { status: 502 } : null);
  await w.wait(1);
  assert.deepEqual(w.thread(RINA), ['old', ...texts]);
  assert.equal(reads, 2);
  w.refuse = null;
  await w.wait(10);
  await w.write('thanks');
  assert.deepEqual(w.thread(RINA), ['old', ...texts, '<order.pdf>', 'thanks']);
});

test('the pause of an import that goes on failing ends with its conversation', async t => {
  const w = pluginWorld(t);
  w.config.backfillLimit = 20;
  await w.start();
  w.history.set(RINA, [w.message('old', { timestamp: ago(400) }), w.message('', { type: 'document', media: pdf, timestamp: ago(300) })]);
  w.refuse = (method, path, body) => (isPost(method, path) && body.includes('order.pdf') ? { status: 502 } : null);
  for (const text of ['one', 'two', 'three']) await w.write(text);
  assert.deepEqual(w.thread(RINA), ['old', 'one', 'two', 'three']);
  w.conversations.clear();
  await w.write('four');
  assert.deepEqual(w.thread(RINA), ['old', 'four']);
});

test('files that Chatwoot cannot take do not make each of them read the history again', async t => {
  const w = pluginWorld(t);
  w.config.backfillLimit = 20;
  await w.start();
  w.history.set(RINA, [w.message('', { type: 'document', media: pdf, timestamp: ago(300) })]);
  const { readHistory } = w;
  let reads = 0;
  w.readHistory = (...args) => { reads++; return readHistory(...args); };
  w.refuse = (method, path, body) => (isPost(method, path) && body.includes('filename=') ? { status: 500 } : null);
  const photos = Array.from({ length: 20 }, (_, i) => `${i}.jpg`);
  for (const filename of photos) {
    await w.write('', { type: 'image', media: { mimetype: 'image/jpeg', filename, data: 'AAAA' } });
    await w.wait(2);
  }
  assert.ok(reads <= 6, `${reads} reads`);
  w.refuse = null;
  await w.wait(1);
  assert.deepEqual(w.thread(RINA).sort(), ['order.pdf', ...photos].map(name => `<${name}>`).sort());
  assert.deepEqual(await w.health(), { healthy: true, message: undefined });
});

test('the health forgets a chat whose import is completed after all', async t => {
  const w = pluginWorld(t);
  Object.assign(w.config, { backfillLimit: 20, backfillAllOnce: true });
  await w.start();
  for (const chatId of [RINA, BUDI]) w.history.set(chatId, [w.message('one', { chatId, timestamp: ago(300) }), w.message('two', { chatId, timestamp: ago(200) })]);
  w.refuse = (method, path, body) => (isPost(method, path) && body.includes('two') ? { status: 422 } : null);
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(5 * 60_000);
    await w.write('hello', { chatId: '62833@c.us' });
    await settle();
  }
  assert.match((await w.health()).message ?? '', /2 chat\(s\) gave up on history import/);
  w.refuse = null;
  await w.write('thanks');
  assert.deepEqual(w.thread(RINA), ['one', 'two', 'thanks']);
  assert.match((await w.health()).message ?? '', /1 chat\(s\) gave up on history import/);
  await w.write('thanks', { chatId: BUDI });
  assert.deepEqual(await w.health(), { healthy: true, message: undefined });
});

test('while Chatwoot is away no history is read for a message that waits', async t => {
  const w = pluginWorld(t);
  await w.start();
  w.config.backfillLimit = 20;
  let reads = 0;
  w.readHistory = async () => { reads++; return [w.message('earlier', { timestamp: ago(90) })]; };
  let away = false;
  w.refuse = (method, path) => (away || isPost(method, path) ? ((away = true), 'no answer') : null);
  await w.write('hello');
  assert.equal(reads, 1);
  await w.wait(10);
  assert.equal(reads, 1);
});

test('the history is read once for a message that is blocked for long', async t => {
  const w = pluginWorld(t);
  w.config.backfillLimit = 20;
  await w.start();
  let reads = 0;
  w.readHistory = async () => { reads++; return [w.message('earlier', { timestamp: ago(90) })]; };
  w.refuse = (method, path, body) => (isPost(method, path) && body.includes('SELECT') ? { status: 403 } : null);
  await w.write('SELECT * FROM orders');
  await w.wait(10);
  assert.equal(reads, 1);
  w.refuse = null;
  await w.wait(1);
  assert.deepEqual(w.thread(RINA), ['earlier', 'SELECT * FROM orders']);
});

test('an imported message whose answer is lost is not posted a second time', async t => {
  const w = pluginWorld(t);
  w.config.backfillLimit = 20;
  await w.start();
  w.history.set(RINA, ['one', 'two', 'bad', 'three'].map((body, i) => w.message(body, { timestamp: ago(300 - i) })));
  w.lose = (method, path, body) => isPost(method, path) && body.includes('two');
  w.refuse = (method, path, body) => (isPost(method, path) && body.includes('bad') ? { status: 422, body: '{"error":"Validation failed"}' } : null);
  for (const body of ['four', 'five', 'six', 'seven']) await w.write(body);
  assert.deepEqual(w.thread(RINA), ['one', 'two', 'three', 'four', 'five', 'six', 'seven']);
});

test('with own messages switched off the history leaves them out too', async t => {
  const w = pluginWorld(t);
  Object.assign(w.config, { backfillLimit: 20, backfillAllOnce: true, relayOwnMessages: false });
  await w.start();
  w.history.set(RINA, [w.message('question', { timestamp: ago(90) }), w.message('typed on the phone', { fromMe: true, timestamp: ago(80) })]);
  w.history.set(BUDI, [w.message('typed on the phone', { chatId: BUDI, fromMe: true, timestamp: ago(80) })]);
  await w.write('hello again');
  assert.deepEqual(w.threads(), [['question', 'hello again']]);
});

test('attachments are read only when they are relayed', async t => {
  const w = pluginWorld(t);
  Object.assign(w.config, { backfillLimit: 20, relayMedia: false });
  await w.start();
  const reads: boolean[] = [];
  w.readHistory = async (_chatId, _limit, media) => { reads.push(media); return []; };
  await w.write('hello');
  assert.deepEqual(reads, [false]);
});

test('an import switched on later leaves out the chats Chatwoot has already', async t => {
  const w = pluginWorld(t);
  await w.start();
  const chat = [await w.write('one'), await w.write('two')];
  const [link] = [...w.data].flatMap(([k, v]) => (k.startsWith('mapb:') ? Object.entries(v as object).filter(([key]) => key.includes(`conv:s1:${RINA}`)) : []));
  assert.equal((link[1] as { backfillDone: boolean }).backfillDone, false);
  t.mock.timers.tick(4 * DAY);
  await settle();
  for (const from of ['this version', '0.9.31']) {
    if (from === '0.9.31') for (const [k, v] of w.data) if (k.startsWith('mapb:')) for (const l of Object.values(v as Record<string, { linkedAt?: number }>)) delete l.linkedAt;
    Object.assign(w.config, { backfillLimit: 20, backfillAllOnce: true });
    w.history.set(RINA, chat);
    chat.push(await w.write(`new, linked by ${from}`));
  }
  assert.deepEqual(w.thread(RINA), ['one', 'two', 'new, linked by this version', 'new, linked by 0.9.31']);
});

test('a chat that finds its conversation again does not get its history a second time', async t => {
  const w = pluginWorld(t);
  w.config.backfillLimit = 20;
  await w.start();
  const chat = [w.message('one', { timestamp: ago(90) })];
  w.history.set(RINA, chat);
  chat.push(await w.write('two'));
  // The link is lost, as after a restore of an older backup, and the markers with it.
  w.stop();
  w.data.clear();
  await w.start();
  chat.push(await w.write('three'));
  assert.deepEqual(w.thread(RINA), ['one', 'two', 'three']);
  // Nor when an agent has written more since than Chatwoot lists at once.
  const answers = Array.from({ length: 30 }, (_, i) => `answer ${i}`);
  for (const text of answers) await w.reply(text);
  w.data.clear();
  let reads = 0;
  w.readHistory = async () => { reads++; return chat; };
  await w.start();
  await w.write('four');
  assert.deepEqual(w.thread(RINA), ['one', 'two', 'three', ...answers, 'four']);
  assert.equal(reads, 0);
});

test('an import a stop of the plugin cut short does not repeat its last message, however much an agent has written since', async t => {
  const w = pluginWorld(t);
  w.config.backfillLimit = 20;
  await w.start();
  w.history.set(RINA, ['one', 'two', 'three'].map((body, i) => w.message(body, { timestamp: ago(300 - i) })));
  w.lose = (method, path, body) => isPost(method, path) && body.includes('two') && (w.stop(), true);
  await w.write('hello');
  w.lose = null;
  await w.start();
  const answers = Array.from({ length: 30 }, (_, i) => `answer ${i}`);
  for (const text of answers) await w.reply(text);
  await w.emit('session:ready', 's1');
  await w.wait(1);
  assert.deepEqual(w.thread(RINA), ['one', 'two', ...answers, 'three', 'hello']);
});

test('neither does one that an agent writes in first after its link was lost', async t => {
  const w = pluginWorld(t);
  w.config.backfillLimit = 100;
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
  w.history.set(RINA, lines.map((line, i) => w.message(line, { timestamp: ago(1000 - i) })));
  await w.start();
  await w.write('hello');
  w.data.clear();
  await w.start();
  await w.reply('Shall I send it again?');
  await w.write('yes please');
  assert.deepEqual(w.thread(RINA), [...lines, 'hello', 'Shall I send it again?', 'yes please']);
});

// ---- The import of all chats

const CHATS = [1, 2, 3, 4, 5, 6].map(n => `6281${n}@c.us`);
const manyChats = (t: Parameters<typeof pluginWorld>[0]) => {
  const w = pluginWorld(t);
  Object.assign(w.config, { backfillLimit: 10, backfillAllOnce: true });
  for (const chatId of CHATS) {
    w.history.set(chatId, [1, 2, 3].map(n => w.message(`${n} of ${chatId}`, { chatId, timestamp: 1000 + n, fromMe: n === 2 })));
  }
  return Object.assign(w, {
    marked: () => [...w.data.keys()].some(k => k.includes('backfill:all:')),
    imported: () => CHATS.map(chatId => w.thread(chatId).length),
    /** Another chat writes, which is when an import goes on. */
    later: async () => { t.mock.timers.tick(5 * 60_000); await w.write('hello', { chatId: BUDI }); await settle(); await settle(); },
  });
};

test('the import of all chats goes on where an outage or a changed setting ended it', async t => {
  for (const what of ['an outage', 'a changed setting']) {
    const w = manyChats(t);
    await w.start();
    let posts = 0;
    w.refuse = (method, path) => {
      if (!isPost(method, path)) return posts > 7 && what === 'an outage' ? 'no answer' : null;
      if (++posts === 8 && what === 'a changed setting') {
        w.config = { ...w.config, relayGroups: false };
        void w.plugin.onConfigChange({} as PluginContext, w.config);
      }
      return posts > 7 && what === 'an outage' ? 'no answer' : null;
    };
    await w.later();
    await settle();
    assert.ok(w.imported().some(n => n === 0), what);
    assert.equal(w.marked(), false, what);
    w.refuse = null;
    await w.later();
    await settle();
    assert.deepEqual(w.imported(), [3, 3, 3, 3, 3, 3], what);
    assert.equal(w.marked(), true, what);
    t.mock.timers.reset();
  }
});

test('an import that starts over leaves out the chats it has finished', async t => {
  const w = manyChats(t);
  await w.start();
  let posts = 0;
  w.refuse = (method, path) => {
    if (isPost(method, path) && ++posts === 12) w.stop();
    return null;
  };
  await w.later();
  await settle();
  assert.deepEqual(w.imported().slice(0, 3), [3, 3, 3]);
  // Newer messages have pushed the markers of the first chats out.
  const old = CHATS.slice(0, 3).flatMap(chatId => w.history.get(chatId)!.map(m => m.id));
  for (const [key, bucket] of w.data) {
    if (key.startsWith('seenb:')) w.data.set(key, Object.fromEntries(Object.entries(bucket as object).filter(([id]) => !old.some(m => id.endsWith(m)))));
  }
  await w.start();
  await w.later();
  await settle();
  assert.deepEqual(w.imported(), [3, 3, 3, 3, 3, 3]);
});

test('a chat that cannot be read or created is tried three times, and the import of all chats is finished then', async t => {
  const w = manyChats(t);
  let tries = 0;
  w.readHistory = async chatId => {
    if (chatId === CHATS[2]) { tries++; throw new Error("capability 'engine.getChatHistory' timed out after 30000ms"); }
    return w.history.get(chatId) ?? [];
  };
  w.refuse = (method, path, body) => (method === 'POST' && path === '/contacts' && body.includes(CHATS[4]) ? { status: 422 } : null);
  await w.start();
  for (let i = 0; i < 6; i++) {
    await w.later();
    await settle();
    await w.write('and another message at once', { chatId: BUDI });
    assert.equal(w.marked(), i >= 2);
  }
  assert.equal(tries, 3);
  assert.deepEqual(w.imported(), [3, 3, 0, 3, 0, 3]);
  assert.match((await w.health()).message ?? '', /2 chat\(s\) gave up on history import/);
});

test('a chat that fails for good does not use up the tries of the others', async t => {
  const w = manyChats(t);
  await w.start();
  let away = true;
  let refused = 0;
  w.refuse = (method, path, body) => {
    if (!isPost(method, path)) return null;
    if (body.includes(`1 of ${CHATS[0]}`)) return (refused++, { status: 422 });
    return away && body.includes('3 of') ? { status: 502 } : null;
  };
  for (let i = 0; i < 6; i++) await w.later();
  assert.equal(refused, 3);
  assert.deepEqual(w.imported(), [1, 2, 2, 2, 2, 2]);
  assert.equal(w.marked(), false);
  away = false;
  await w.later();
  assert.deepEqual(w.imported(), [1, 3, 3, 3, 3, 3]);
  assert.equal(w.marked(), true);
  assert.match((await w.health()).message ?? '', /1 chat\(s\) gave up on history import/);
});

test('the import of all chats waits longer for a Chatwoot that cannot take some messages now', async t => {
  const w = manyChats(t);
  let reads = 0;
  w.history.set('62820@c.us', []);
  w.readHistory = async chatId => (chatId === '62820@c.us' && reads++, w.history.get(chatId) ?? []);
  await w.start();
  w.refuse = (method, path, body) => (isPost(method, path) && body.includes(`2 of ${CHATS[3]}`) ? { status: 503 } : null);
  for (let i = 0; i < 11; i++) await w.later();
  assert.deepEqual(w.imported(), [3, 3, 3, 2, 3, 3]);
  assert.equal(w.marked(), false);
  assert.equal(reads, 1, 'a chat without a history is not read again');
  w.refuse = null;
  await w.later();
  assert.deepEqual(w.imported(), [3, 3, 3, 3, 3, 3]);
  assert.equal(w.marked(), true);
});

test('the import of all chats stops at an engine that has no history, and waits for one that has', async t => {
  const w = manyChats(t);
  const reads: string[] = [];
  w.readHistory = async chatId => { reads.push(chatId); throw new Error('Operation not supported by the active engine: getChatHistory'); };
  await w.start();
  for (let i = 0; i < 3; i++) {
    await w.later();
    await settle();
  }
  assert.equal(w.marked(), false);
  assert.deepEqual(reads.filter(chatId => chatId !== BUDI), [CHATS[0]]);
  assert.match(w.log.join('\n'), /no chat history to import/);
  assert.doesNotMatch(w.log.join('\n'), /follow later/);
});

// ---- Files

const large = (name: string): IncomingMessage['media'] => ({ mimetype: 'video/mp4', filename: name, data: 'A'.repeat(45 * 1024 * 1024) });

test('files that do not fit into the memory of the worker together are named instead of carried', async t => {
  const w = pluginWorld(t);
  w.config.backfillLimit = 20;
  await w.start();
  await w.write('hello', { chatId: BUDI });
  let release!: () => void;
  const slow = new Promise<void>(resolve => (release = resolve));
  let waits = true;
  w.lookup = async (_s, chatId) => { if (waits) await slow; return chatId; };
  for (const name of ['1.mp4', '2.mp4', '3.mp4']) await w.write('', { chatId: BUDI, type: 'video', media: large(name) });
  // The history of another chat brings files as well.
  waits = false;
  w.history.set(RINA, [w.message('', { type: 'video', timestamp: ago(90), media: large('4.mp4') })]);
  await w.write('hello');
  assert.deepEqual(w.thread(RINA), ['🎥 Video', 'hello']);
  release();
  await settle();
  assert.deepEqual(w.thread(BUDI), ['hello', '<1.mp4>', '<2.mp4>', '🎥 Video']);
  await w.write('', { chatId: BUDI, type: 'video', media: large('5.mp4') });
  assert.equal(w.thread(BUDI).at(-1), '<5.mp4>');
});
