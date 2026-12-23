import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PluginContext } from '../types/openwa';
import { FlowEngine, SessionFlow, UserState } from './flow-engine.ts';

function makeCtx() {
  const storage = new Map<string, unknown>();
  const replies: Array<{ sessionId: string; chatId: string; quoted: string; text: string }> = [];
  const ctx = {
    storage: {
      get: async (k: string) => (storage.has(k) ? storage.get(k) : null),
      set: async (k: string, v: unknown) => { storage.set(k, v); },
      delete: async (k: string) => { storage.delete(k); },
      list: async () => [...storage.keys()],
    },
    messages: {
      reply: async (sessionId: string, chatId: string, quoted: string, text: string) => {
        replies.push({ sessionId, chatId, quoted, text });
        return { messageId: 'r', timestamp: 0 };
      },
      sendText: async () => ({ messageId: 'r', timestamp: 0 }),
    },
    logger: { log() {}, debug() {}, warn() {}, error() {} },
  } as unknown as PluginContext;
  return { ctx, storage, replies };
}

const abc: SessionFlow = {
  trigger: 'hi',
  greeting: 'abc menu: 1. hosting 2. domina',
  options: { '1': { text: 'hosting https://abc.com' }, '2': { text: 'domina https://abc.com/domina' } },
};
const xyz: SessionFlow = {
  trigger: '', // any message triggers
  greeting: 'xyz menu: 1. blog 2. support',
  options: {
    '1': { text: 'blog https://xyz.com/blog' },
    '2': { text: 'support https://xyz.com/support', options: { '1': { text: 'support ticket created' } } },
  },
};
const key = 'state__abc-company__user1';

test('triggers greeting on trigger word (case-insensitive, trimmed)', async () => {
  const { ctx, storage, replies } = makeCtx();
  const r = await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', '  HI  ', 'm1');
  assert.equal(r, true);
  assert.equal(replies[0].text, abc.greeting);
  assert.deepEqual((storage.get(key) as { path: string[] }).path, []);
});

test('does not trigger if input does not match a non-empty trigger', async () => {
  const { ctx, storage, replies } = makeCtx();
  const r = await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', 'something else', 'm1');
  assert.equal(r, false);
  assert.equal(replies.length, 0);
  assert.equal(storage.has(key), false);
});

// Since OpenWA 0.31.0 the worker admits 198 log lines per 10 s whatever their level. A message that merely is not
// the trigger is the commonest event this plugin sees, so it must not spend that budget: a backlog of them
// (a reconnect) would crowd out the error line of a reply that really failed.
test('a message that is not the trigger writes no log line at all', async () => {
  const lines: string[] = [];
  const { ctx, replies } = makeCtx();
  const record = (level: string) => () => void lines.push(level);
  (ctx as unknown as { logger: Record<string, unknown> }).logger = {
    log: record('log'), debug: record('debug'), warn: record('warn'), error: record('error'),
  };
  const r = await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', 'something else', 'm1');
  assert.equal(r, false);
  assert.equal(replies.length, 0);
  assert.deepEqual(lines, []);
});

test('empty trigger: any message starts the flow', async () => {
  const { ctx, replies } = makeCtx();
  const r = await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', 'anything', 'm1');
  assert.equal(r, true);
  assert.equal(replies[0].text, xyz.greeting);
});

test('selecting a leaf option replies and ends the flow', async () => {
  const { ctx, replies } = makeCtx();
  await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', 'hi', 'm1');
  const r = await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', '1', 'm2');
  assert.equal(r, true);
  assert.equal(replies.at(-1)!.text, 'hosting https://abc.com');
  assert.equal(await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', '2', 'm3'), false);
  assert.equal(replies.length, 2, 'another choice does not continue the completed menu');
  await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', 'hi', 'm4');
  assert.equal(replies.at(-1)!.text, abc.greeting);
});

test('selecting a non-leaf saves path, then its child leaf ends the flow', async () => {
  const { ctx, storage, replies } = makeCtx();
  await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', 'hello', 'm1');
  await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', '2', 'm2');
  assert.equal(replies.at(-1)!.text, 'support https://xyz.com/support');
  assert.deepEqual((storage.get('state__xyz__user1') as { path: string[] }).path, ['2']);
  const r = await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', '1', 'm3');
  assert.equal(r, true);
  assert.equal(replies.at(-1)!.text, 'support ticket created');
  await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', 'new message', 'm4');
  assert.equal(replies.at(-1)!.text, xyz.greeting, 'the empty trigger opens a fresh menu');
});

test('invalid option replies with fallback and retains state', async () => {
  const { ctx, storage, replies } = makeCtx();
  await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', 'hi', 'm1');
  const r = await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', '99', 'm2');
  assert.equal(r, true);
  assert.equal(replies.at(-1)!.text, `Invalid option. Please choose one of the available options:\n\n${abc.greeting}`);
  assert.deepEqual((storage.get(key) as { path: string[] }).path, []);
});

test('an unmatched input is answered a bounded number of times, then the flow ends silently', async () => {
  // Every miss draws an "Invalid option" reply, so without a bound the bot answers a contact who has
  // stopped following the menu on every message, forever, and two auto-repliers facing each other
  // never stop. The bound is a miss budget, not a frozen clock.
  const { ctx, replies } = makeCtx();
  await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', 'hi', 'm1');
  const afterGreeting = replies.length;

  let handled = true;
  for (let i = 0; i < 10 && handled; i++) {
    handled = await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', 'not a menu key', `miss${i}`);
  }
  assert.equal(replies.length - afterGreeting, 2, 'answers a couple of misses, then stops');
  assert.equal(handled, false, 'the final miss is not claimed, so a sibling plugin may answer');
  assert.equal(await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', '1', 'after'), false);
  await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', 'hi', 'restart');
  assert.equal(replies.at(-1)!.text, abc.greeting, 'the next trigger starts clean');
});

test('a valid answer to the bot\'s own re-prompt is still honoured', async () => {
  // The regression the miss budget exists to avoid: freezing lastActive on a miss expired the flow
  // between the bot's "Invalid option" re-prompt and the contact's correct answer to it, so the bot
  // asked for a choice and then silently ignored it.
  const { ctx, storage, replies } = makeCtx();
  await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', 'hi', 'm1');
  // Nearly the whole TTL passes, then the contact mistypes and is re-prompted.
  (storage.get(key) as { lastActive: number }).lastActive = Date.now() - 14 * 60 * 1000;
  assert.equal(await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', 'helo', 'm2'), true);
  assert.match(replies.at(-1)!.text, /Invalid option/);

  // Answering that re-prompt a little later must work: the re-prompt reset the clock.
  const handled = await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', '1', 'm3');
  assert.equal(handled, true);
  assert.equal(replies.at(-1)!.text, 'hosting https://abc.com');
});

test('misses are consecutive: progress restores the full budget', async () => {
  const { ctx, replies } = makeCtx();
  await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', 'go', 'm1'); // xyz triggers on any message
  // Miss, then make real progress into the sub-menu, then miss again: the earlier miss must not count.
  await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', 'nope', 'm2');
  await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', '2', 'm3');
  assert.equal(replies.at(-1)!.text, 'support https://xyz.com/support');
  assert.equal(await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', 'nope', 'm4'), true);
  assert.match(replies.at(-1)!.text, /Invalid option/);
  assert.equal(await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', 'nope', 'm5'), true, 'budget was reset by the match');
});

test('trigger word during an active flow restarts it', async () => {
  const { ctx, storage, replies } = makeCtx();
  await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', 'hi', 'm1');
  (storage.get(key) as { path: string[] }).path = ['1']; // simulate progress
  const r = await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', 'hi', 'm2');
  assert.equal(r, true);
  assert.equal(replies.at(-1)!.text, abc.greeting);
  assert.deepEqual((storage.get(key) as { path: string[] }).path, []);
});

test('expired state is cleared and a non-trigger input is ignored', async () => {
  const { ctx, storage, replies } = makeCtx();
  // Seed state directly so no initial greeting reply is added to `replies`.
  storage.set(key, { path: [], lastActive: Date.now() - 20 * 60 * 1000 });
  const r = await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', '1', 'm2');
  assert.equal(r, false);
  assert.equal(replies.length, 0);
  assert.equal(storage.has(key), false);
});

test('invalid stored path is reset and re-processed once (bounded)', async () => {
  // empty-trigger flow → after reset, the re-process starts a fresh flow (greeting), terminating.
  const { ctx, storage, replies } = makeCtx();
  storage.set('state__xyz__user1', { path: ['nonexistent'], lastActive: Date.now() });
  const r = await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', 'whatever', 'm1');
  assert.equal(r, true);
  assert.equal(replies.length, 1); // exactly one greeting — proves the recursion is bounded
  assert.equal(replies[0].text, xyz.greeting);
});

test('invalid stored path with a non-trigger input resets and stops (bounded)', async () => {
  const { ctx, storage, replies } = makeCtx();
  storage.set(key, { path: ['nonexistent'], lastActive: Date.now() });
  const r = await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', 'x', 'm1');
  assert.equal(r, false);
  assert.equal(replies.length, 0);
  assert.equal(storage.has(key), false);
});

test('concurrent messages for the same chat are serialized (greeting sent once)', async () => {
  const { ctx, replies } = makeCtx();
  // Two messages racing on a fresh chat: without serialization both read "no state" and both greet.
  await Promise.all([
    FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', 'hello', 'm1'),
    FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', 'hello', 'm2'),
  ]);
  const greetings = replies.filter(r => r.text === xyz.greeting).length;
  assert.equal(greetings, 1, 'the greeting must be sent once; a load/save race would send it twice');
});

test('a stored path landing on a now-leaf node ends the flow instead of looping invalid-option', async () => {
  const { ctx, storage, replies } = makeCtx();
  // Config changed under the user: they are parked at option "1", which is a leaf with no sub-options.
  // The old behaviour re-saved state and replied "Invalid option" forever; it must now end cleanly.
  storage.set('state__xyz__user1', { path: ['1'], lastActive: Date.now() });
  const r = await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', 'anything', 'm1');
  assert.equal(r, false);
  assert.equal(replies.length, 0);
  assert.equal(await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', 'new', 'm2'), true);
  assert.equal(replies.at(-1)!.text, xyz.greeting);
});

test('a prototype-property name as input is an invalid option, never a false match', async () => {
  // `abc.options` is a plain object, so a bare `options["constructor"]` would resolve to the inherited
  // Object constructor (truthy) and reply with `nextNode.text === undefined`. Object.hasOwn prevents that.
  for (const evil of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
    const { ctx, storage, replies } = makeCtx();
    await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', 'hi', 'm1'); // start the flow
    replies.length = 0;
    const r = await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', evil, 'm2');
    assert.equal(r, true, `${evil} should be handled`);
    assert.equal(replies.length, 1, `${evil} should yield exactly one reply`);
    assert.equal(
      replies[0].text,
      `Invalid option. Please choose one of the available options:\n\n${abc.greeting}`,
      `${evil} should get the invalid-option fallback`,
    );
    assert.deepEqual((storage.get(key) as { path: string[] }).path, [], `${evil} keeps the flow active`);
  }
});

test('group mode: different authors in the same chat get independent flow state', async () => {
  const { ctx, storage } = makeCtx();
  // alice and bob both message the same group; the 7th arg (actor) scopes state per participant.
  await FlowEngine.processMessage(ctx, xyz, 'sess', 'grp@g.us', 'hello', 'a1', 'alice@c.us'); // alice: greeting
  await FlowEngine.processMessage(ctx, xyz, 'sess', 'grp@g.us', 'hello', 'b1', 'bob@c.us');   // bob: greeting
  // alice picks option 2 (which has a sub-option) → only ALICE's path advances to ['2'].
  const r = await FlowEngine.processMessage(ctx, xyz, 'sess', 'grp@g.us', '2', 'a2', 'alice@c.us');
  assert.equal(r, true);
  const aliceKey = 'state__sess__grp@g.us|alice@c.us';
  const bobKey = 'state__sess__grp@g.us|bob@c.us';
  assert.deepEqual((storage.get(aliceKey) as { path: string[] }).path, ['2']); // alice advanced
  assert.deepEqual((storage.get(bobKey) as { path: string[] }).path, []);      // bob untouched
});

test('sweepExpired deletes state entries past the TTL and keeps fresh ones', async () => {
  const { ctx, storage } = makeCtx();
  storage.set('state__s__fresh', { path: [], lastActive: Date.now() });
  storage.set('state__s__stale', { path: [], lastActive: Date.now() - 20 * 60 * 1000 }); // 20 min > 15 min TTL
  storage.set('other__key', { keep: true }); // non-state key must be left alone
  const removed = await FlowEngine.sweepExpired(ctx);
  assert.equal(removed, 1);
  assert.equal(storage.has('state__s__stale'), false);
  assert.equal(storage.has('state__s__fresh'), true);
  assert.equal(storage.has('other__key'), true);
});

test('sweepExpired does not delete a state refreshed between the scan and the delete (race guard)', async () => {
  const NOW = Date.now();
  const stale = { path: [], lastActive: NOW - 20 * 60 * 1000 }; // > 15-min TTL
  const fresh = { path: [], lastActive: NOW };
  let gets = 0;
  let deleted = false;
  const ctx = {
    storage: {
      list: async () => ['state__s__x'],
      get: async () => (++gets === 1 ? stale : fresh), // scan sees stale; the re-check sees fresh
      delete: async () => { deleted = true; },
      set: async () => {},
    },
    logger: { log() {}, debug() {}, warn() {}, error() {} },
  } as unknown as import('../types/openwa').PluginContext;
  const removed = await FlowEngine.sweepExpired(ctx);
  assert.equal(removed, 0);        // the re-read saw fresh state → the live flow is not wiped
  assert.equal(deleted, false);
});

test('a rejected write on the greeting path does not deliver a greeting the flow never started', async () => {
  // With the documented empty `trigger`, a greeting delivered without its state reads the NEXT message
  // as another first message and greets again: one outbound WhatsApp message per inbound message, with
  // no cap, at a real contact. Storing first is self-healing instead, because state whose greeting never
  // arrived answers the next message with the fallback, which repeats the greeting text.
  const { ctx, replies } = makeCtx();
  ctx.storage.set = async () => {
    throw new Error('storage quota exceeded');
  };
  await assert.rejects(
    FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', 'hello', 'm1'),
    /storage quota exceeded/,
  );
  assert.deepEqual(replies, [], 'nothing may be sent when the flow could not be recorded');
});

test('a rejected write on the advance path does not deliver a sub-menu the state never moved to', async () => {
  // Option "2" has sub-options. Delivering its text while the stored path stays at the root matches the
  // contact's next answer against the root menu, where the same key names a different option.
  const { ctx, replies } = makeCtx();
  await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', 'hello', 'm1'); // greeting, path []
  assert.equal(replies.length, 1);
  ctx.storage.set = async () => {
    throw new Error('storage quota exceeded');
  };
  await assert.rejects(
    FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', '2', 'm2'),
    /storage quota exceeded/,
  );
  assert.equal(replies.length, 1, 'the sub-menu must not be sent when the move could not be recorded');
});

// From OpenWA 0.23.6 a Baileys session delivers, after it reconnects, what the contact sent while it
// was disconnected, each message with its original send time (unix seconds).
const minsAgo = (n: number) => Math.floor((Date.now() - n * 60_000) / 1000);

test('a backlog replayed after a reconnect opens the menu once and answers none of it', async () => {
  // Matched as live input, '2' and '1' walked into a sub-menu and then a leaf the contact never saw.
  const { ctx, storage, replies } = makeCtx();
  const results = await Promise.all([
    FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', 'hello', 'm1', undefined, minsAgo(60)),
    FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', '2', 'm2', undefined, minsAgo(59)),
    FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', '1', 'm3', undefined, minsAgo(58)),
  ]);
  assert.deepEqual(replies.map(r => r.text), [xyz.greeting]);
  assert.deepEqual(results, [true, true, true], 'claimed, so a sibling plugin does not answer the backlog either');
  assert.deepEqual((storage.get('state__xyz__user1') as { path: string[] }).path, []);
});

test('late chatter does not spend the miss budget or draw "Invalid option"', async () => {
  const { ctx, storage, replies } = makeCtx();
  await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', 'hello', 'm0', undefined, minsAgo(60));
  for (let i = 1; i <= 5; i++) {
    await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', `ada orang? ${i}`, `m${i}`, undefined, minsAgo(60 - i));
  }
  assert.deepEqual(replies.map(r => r.text), [xyz.greeting]);
  assert.equal((storage.get('state__xyz__user1') as { misses?: number }).misses ?? 0, 0);
});

test('a reply typed during an outage to a menu shown before it still answers it', async () => {
  const { ctx, storage, replies } = makeCtx();
  storage.set(key, { path: [], lastActive: Date.now() - 10 * 60_000 });
  const r = await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', '1', 'm1', undefined, minsAgo(9));
  assert.equal(r, true);
  assert.deepEqual(replies.map(x => x.text), ['hosting https://abc.com']);
});

test('fast typing within the skew tolerance is still live', async t => {
  // Exactly five minutes is still live: only a message written MORE than five minutes before the menu,
  // and delivered more than five minutes late, is ignored.
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const { ctx, storage, replies } = makeCtx();
  storage.set(key, { path: [], lastActive: Date.now() });
  const sentAt = (Date.now() - 5 * 60_000) / 1000;
  const r = await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', '1', 'm1', undefined, sentAt);
  assert.equal(r, true);
  assert.deepEqual(replies.map(x => x.text), ['hosting https://abc.com']);
});

test('a duplicate choice cannot advance into the next menu, including concurrent copies', async () => {
  const { ctx, replies } = makeCtx();
  await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', 'start', 'start');
  await Promise.all([
    FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', '2', 'choice'),
    FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', '2', 'choice'),
  ]);
  assert.deepEqual(replies.map(r => r.text), [xyz.greeting, 'support https://xyz.com/support']);
});

test('a duplicate trigger cannot restart a menu after a later choice', async () => {
  const { ctx, replies, storage } = makeCtx();
  const flow = { ...xyz, trigger: 'hi' };
  await FlowEngine.processMessage(ctx, flow, 'xyz', 'user1', 'hi', 'start');
  await FlowEngine.processMessage(ctx, flow, 'xyz', 'user1', '2', 'choice');
  assert.equal(await FlowEngine.processMessage(ctx, flow, 'xyz', 'user1', 'hi', 'start'), true);
  assert.deepEqual((storage.get('state__xyz__user1') as { path: string[] }).path, ['2']);
  assert.equal(replies.length, 2);
});

test('a terminal choice stays consumed through flow completion and a later restart', async () => {
  const { ctx, replies, storage } = makeCtx();
  await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', 'start', 'start');
  await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', '1', 'leaf');
  await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', '1', 'leaf');
  assert.equal(replies.length, 2, 'a duplicate terminal input must not open an empty-trigger flow');
  await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', 'new', 'restart');
  await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', '1', 'leaf');
  assert.equal(replies.length, 3);
  assert.deepEqual((storage.get('state__xyz__user1') as { path: string[] }).path, []);
});

test('legacy states acquire consumed IDs without changing actor or session isolation', async () => {
  const { ctx, storage, replies } = makeCtx();
  const stateKey = 'state__s__grp@g.us|alice';
  storage.set(stateKey, { path: [], lastActive: Date.now() });
  await FlowEngine.processMessage(ctx, xyz, 's', 'grp@g.us', '2', 'same', 'alice');
  await FlowEngine.processMessage(ctx, xyz, 's', 'grp@g.us', '2', 'same', 'alice');
  await FlowEngine.processMessage(ctx, xyz, 's', 'grp@g.us', '2', 'same', 'bob');
  await FlowEngine.processMessage(ctx, xyz, 's2', 'grp@g.us', '2', 'same', 'alice');
  assert.equal(replies.length, 3);
  assert.deepEqual((storage.get(stateKey) as { path: string[] }).path, ['2']);
});

test('duplicate misses do not spend the budget and a final miss stays unclaimed after restart', async () => {
  const { ctx, replies } = makeCtx();
  await FlowEngine.processMessage(ctx, abc, 's', 'user1', 'hi', 'start');
  for (let i = 0; i < 5; i++) await FlowEngine.processMessage(ctx, abc, 's', 'user1', 'bad', 'miss');
  assert.equal(replies.length, 2);
  await FlowEngine.processMessage(ctx, abc, 's', 'user1', 'bad', 'miss2');
  assert.equal(await FlowEngine.processMessage(ctx, abc, 's', 'user1', 'bad', 'miss3'), false);
  await FlowEngine.processMessage(ctx, abc, 's', 'user1', 'hi', 'restart');
  assert.equal(await FlowEngine.processMessage(ctx, abc, 's', 'user1', 'bad', 'miss3'), false);
  assert.equal(replies.length, 4);
});

test('a failed terminal write preserves the previous path and cannot send the leaf', async () => {
  const { ctx, replies, storage } = makeCtx();
  await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', 'hi', 'start');
  const before = structuredClone(storage.get(key));
  ctx.storage.set = async () => { throw new Error('quota'); };
  await assert.rejects(FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', '1', 'leaf'), /quota/);
  assert.deepEqual(storage.get(key), before);
  assert.equal(replies.length, 1);
});

test('expired flow positions and sweeping keep consumed IDs until their own TTL', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const { ctx, replies, storage } = makeCtx();
  await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', 'start', 'start');
  t.mock.timers.tick(20 * 60_000);
  await FlowEngine.sweepExpired(ctx);
  await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', 'start', 'start');
  assert.equal(replies.length, 1);
  t.mock.timers.tick(3 * 24 * 60 * 60_000);
  await FlowEngine.sweepExpired(ctx);
  assert.equal(storage.has('state__xyz__user1'), false);
  await FlowEngine.processMessage(ctx, xyz, 'xyz', 'user1', 'start', 'start');
  assert.equal(replies.length, 2);
});

test('sweeping a stale state cannot delete a transition queued behind its delete', async () => {
  const { ctx, storage, replies } = makeCtx();
  storage.set(key, { path: [], lastActive: Date.now() - 20 * 60_000 });
  let deleting!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { deleting = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const remove = ctx.storage.delete;
  ctx.storage.delete = async stateKey => { deleting(); await gate; return remove(stateKey); };
  const sweep = FlowEngine.sweepExpired(ctx);
  await waiting;
  const message = FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', 'hi', 'fresh');
  release();
  await Promise.all([sweep, message]);
  await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', 'hi', 'fresh');
  assert.deepEqual(replies.map(r => r.text), [abc.greeting]);
  assert.equal(await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', '1', 'choice'), true);
  assert.equal(replies.at(-1)!.text, 'hosting https://abc.com');
});

test('state keys stay within OpenWA 0.28.0 184-byte storage key limit for 128-char session IDs in groups', async () => {
  const { ctx, storage, replies } = makeCtx();
  const baseSet = ctx.storage.set;
  ctx.storage.set = async (k: string, v: unknown) => {
    assert.ok(Buffer.byteLength(k, 'utf8') <= 184, `storage key exceeded 184 bytes (${Buffer.byteLength(k, 'utf8')}): ${k}`);
    return baseSet(k, v);
  };
  const longSession = 's'.repeat(128);
  const groupChat = '120363012345678901-1600000000@g.us';
  const actor = '123456789012345@lid';
  await FlowEngine.processMessage(ctx, abc, longSession, groupChat, 'hi', 'm1', actor);
  await FlowEngine.processMessage(ctx, abc, longSession, groupChat, '1', 'm2', actor);
  assert.equal(replies.length, 2);
  assert.equal(replies[1].text, 'hosting https://abc.com');
  assert.equal(storage.size, 1);
});

test('sweepExpired and non-trigger messages do not rewrite an already-compacted completed state', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const { ctx, storage } = makeCtx();
  await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', 'hi', 'm1');
  await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', '1', 'm2');
  t.mock.timers.tick(20 * 60_000);
  let writes = 0;
  const baseSet = ctx.storage.set;
  ctx.storage.set = async (k: string, v: unknown) => {
    writes++;
    return baseSet(k, v);
  };
  await FlowEngine.sweepExpired(ctx);
  await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', 'not-trigger', 'm3');
  assert.equal(writes, 0, 'already-compacted state with unexpired consumed ids should not be rewritten');
  assert.equal(storage.has(key), true);
});

test('malformed stored state row with non-array path recovers cleanly without TypeError', async () => {
  const { ctx, storage, replies } = makeCtx();
  storage.set(key, { path: null, lastActive: Date.now() });
  const handled = await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', 'hi', 'm-corrupt');
  assert.equal(handled, true);
  assert.deepEqual(replies.map(r => r.text), [abc.greeting]);
  assert.deepEqual((storage.get(key) as { path: string[] }).path, []);

  storage.set('state__s__bad-ts', { path: null, lastActive: Number.NaN });
  assert.equal(await FlowEngine.sweepExpired(ctx), 1);
  assert.equal(storage.has('state__s__bad-ts'), false);

  storage.set(key, { path: [], lastActive: Date.now(), misses: -100 });
  await FlowEngine.processMessage(ctx, abc, 'abc-company', 'user1', 'invalid-choice', 'm-neg-miss');
  assert.equal((storage.get(key) as { misses: number }).misses, 1);
});

test('consumed dedup map is bounded to MAX_CONSUMED entries keeping newest records', async () => {
  const { ctx, storage } = makeCtx();
  const key = 'state__s__user1';
  const now = Date.now();
  const seed: Record<string, { t: number; handled: boolean }> = {};
  for (let i = 0; i < 205; i++) seed[`old-${i}`] = { t: now - (300 - i) * 1000, handled: false };
  storage.set(key, { path: [], lastActive: now, completed: true, consumed: seed });

  await FlowEngine.processMessage(ctx, abc, 's', 'user1', 'hi', 'm-latest');
  const saved = storage.get(key) as { consumed: Record<string, { t: number; handled: boolean }> };
  const keys = Object.keys(saved.consumed);
  assert.equal(keys.length, 200);
  assert.ok('m-latest' in saved.consumed);
  assert.ok(!('old-0' in saved.consumed));
});

test('consumed bounding retains numeric messageId even when all timestamps tie at now', async () => {
  const { ctx, storage } = makeCtx();
  const key = 'state__s__user1';
  const now = Date.now();
  const seed: Record<string, { t: number; handled: boolean }> = {};
  for (let i = 1000; i < 1200; i++) seed[`${i}`] = { t: now + 60_000, handled: false };
  storage.set(key, { path: [], lastActive: now, completed: true, consumed: seed });

  await FlowEngine.processMessage(ctx, abc, 's', 'user1', 'hi', '1');
  const saved = storage.get(key) as { consumed: Record<string, { t: number; handled: boolean }> };
  assert.equal(Object.keys(saved.consumed).length, 200);
  assert.ok('1' in saved.consumed, 'newly processed numeric messageId must survive cap');
});

// One contact and one menu. `outcomes` says how each reply ends, in order: a text is the gateway's error, anything
// else is a delivery. `say` handles the messages at once, like a backlog, and returns when their replies have settled.
function chat(flow: SessionFlow, outcomes: Array<string | undefined>) {
  const { ctx, storage } = makeCtx();
  const arrived: string[] = [];
  const lines: string[] = [];
  let sends = 0;
  let messages = 0;
  ctx.messages.reply = async (_sessionId, _chatId, _quoted, text) => {
    const failure = outcomes[sends++];
    if (failure) throw new Error(failure);
    arrived.push(text);
    return { messageId: 'r', timestamp: 0 };
  };
  const keep = (...line: unknown[]) => { lines.push(line.join(' ')); };
  ctx.logger = { log: keep, debug: keep, warn: keep, error: keep } as PluginContext['logger'];
  const settled = () => new Promise<void>(resolve => setImmediate(resolve));
  const say = async (...texts: string[]) => {
    const handled = await Promise.all(
      texts.map(text => FlowEngine.processMessage(ctx, flow, 's', '628990000002@c.us', text, `m${++messages}`)),
    );
    await settled();
    return handled;
  };
  const stored = () => storage.get('state__s__628990000002@c.us') as UserState;
  return { ctx, say, settled, stored, arrived, lines };
}
const QUIET = 'Sends are paused during quiet hours (22:00-7:00 UTC)';
const OFFLINE = 'Session is not connected. The WhatsApp client is not ready.';

test('a choice whose menu was not sent is answered with that menu when it is typed again', async () => {
  // Option 2 of the root opens a menu, and "2" typed again must not be read against that menu.
  const { say, arrived, stored } = chat(xyz, [undefined, OFFLINE]);
  await say('hello');
  await say('2');
  assert.deepEqual(stored().path, []);
  await say('2');
  assert.deepEqual(arrived, [xyz.greeting, 'support https://xyz.com/support']);
  assert.deepEqual(stored().path, ['2']);
});

test('a last reply that was not sent leaves the menu open', async () => {
  const { say, arrived } = chat(abc, [undefined, OFFLINE]);
  await say('hi');
  await say('1');
  assert.deepEqual(await say('1'), [true], 'with a trigger, a closed menu would ignore the repeat');
  assert.deepEqual(arrived, [abc.greeting, 'hosting https://abc.com']);
});

test('a greeting that was not sent does not open the menu', async () => {
  const { say, arrived } = chat(xyz, [QUIET]);
  await say('hello');
  await say('anybody there?');
  assert.deepEqual(arrived, [xyz.greeting], 'greeted, not told that the option is invalid');
});

test('a hint that was not sent does not count as a miss', async () => {
  const { say, arrived } = chat(abc, [undefined, QUIET, QUIET]);
  await say('hi');
  await say('no idea');
  await say('hm');
  assert.deepEqual(await say('what?', '1'), [true, true]);
  assert.match(arrived[1], /^Invalid option/);
  assert.equal(arrived[2], 'hosting https://abc.com');
});

test('several replies in a row that were not sent lead back to the last menu the contact saw', async () => {
  // Handled at once: the second message is read against the menu of the first, which is refused only later.
  const { say, arrived, stored } = chat(xyz, [undefined, QUIET, QUIET]);
  await say('hello');
  await say('2', '1');
  assert.deepEqual(stored().path, []);
  await say('2');
  assert.deepEqual(arrived, [xyz.greeting, 'support https://xyz.com/support']);

  // The first of the two arrives, so its menu is the one on the screen.
  const second = chat(xyz, [undefined, undefined, QUIET]);
  await second.say('hello');
  await second.say('2', '1');
  assert.deepEqual(second.stored().path, ['2']);
  await second.say('1');
  assert.deepEqual(second.arrived, [xyz.greeting, 'support https://xyz.com/support', 'support ticket created']);
});

test('a reply that may have arrived keeps the menu it moved to', async () => {
  for (const failure of ['Timed Out', 'the engine returned no message for this send, so it may not have been delivered']) {
    const { say, arrived, stored } = chat(xyz, [undefined, failure]);
    await say('hello');
    await say('2');
    assert.deepEqual(stored().path, ['2'], failure);
    await say('1');
    assert.equal(arrived.at(-1), 'support ticket created');
  }
});

test('a flow that a later message ended is not opened again by a refused reply', async () => {
  // Three misses at once: the third ends the flow without a reply, then the two hints are refused.
  const { say, stored } = chat(abc, [undefined, QUIET, QUIET]);
  await say('hi');
  assert.deepEqual(await say('a', 'b', 'c'), [true, true, false]);
  assert.equal(stored().completed, true, 'the flow stays ended');
});

test('a message whose reply was not sent stays handled', async () => {
  const { ctx, say, settled, arrived, stored } = chat(xyz, [undefined, QUIET]);
  await say('hello');
  await say('2');
  assert.deepEqual(stored().path, []);
  // The gateway may hand over the same message again, for example after a reconnect.
  assert.equal(await FlowEngine.processMessage(ctx, xyz, 's', '628990000002@c.us', '2', 'm2'), true);
  await settled();
  assert.deepEqual(arrived, [xyz.greeting]);
});

test('a refusal that comes in while the next message is being read does not undo that message', async () => {
  const { ctx, say, settled, arrived, stored } = chat(xyz, []);
  await say('hello');
  let refuse!: (err: Error) => void;
  const { reply } = ctx.messages;
  ctx.messages.reply = () => {
    ctx.messages.reply = reply;
    return new Promise((_resolve, reject) => { refuse = reject; });
  };
  await say('2');
  const { get } = ctx.storage;
  let read!: () => void;
  ctx.storage.get = async key => {
    ctx.storage.get = get;
    await new Promise<void>(resolve => { read = resolve; });
    return get(key);
  };
  const next = say('1');
  await settled();
  refuse(new Error(OFFLINE));
  await settled();
  read();
  await next;
  assert.deepEqual(arrived, [xyz.greeting, 'support ticket created']);
  assert.equal(stored().completed, true, 'that reply arrived, so the flow is over');
});

test('a refused reply whose position cannot be stored back is logged, and the menu keeps working', async () => {
  const { ctx, say, settled, arrived, lines } = chat(xyz, [undefined, QUIET]);
  await say('hello');
  const { set } = ctx.storage;
  let writes = 0;
  ctx.storage.set = async (k, v) => {
    if (++writes === 2) throw new Error(`cannot write ${k}`);
    return set(k, v);
  };
  await say('2');
  await settled();
  assert.equal(lines.length, 2, 'the refusal and the failed write');
  assert.match(lines[1], /could not go back to the earlier menu cannot write state__s__\*\*\*0002@c\.us$/);
  await say('1');
  assert.equal(arrived.at(-1), 'support ticket created', 'read against the menu that is stored');
});

test('an ordinary conversation writes no log line', async () => {
  const { say, lines, arrived } = chat({ ...xyz, trigger: 'menu' }, []);
  for (const text of ['good morning', 'menu', '9', 'menu', '2', '1']) await say(text);
  assert.equal(arrived.length, 5);
  assert.deepEqual(lines, []);
});

test('an option is found in any case and with the digits of any script, the exact spelling first', async () => {
  const flow: SessionFlow = {
    trigger: 'giri\u015f 1',
    greeting: 'menu',
    options: {
      '1': { text: 'one' },
      ya: { text: 'yes', options: { iade: { text: 'return' }, 's\u00ed': { text: 'si' } } },
      a: { text: 'small a' },
      A: { text: 'capital A' },
    },
  };
  const answerTo = async (...texts: string[]) => {
    const { say, arrived, stored } = chat(flow, []);
    for (const text of texts) await say(text);
    return [arrived.at(-1), stored().path] as const;
  };
  assert.deepEqual(await answerTo('G\u0130R\u0130\u015e 1'), ['menu', []], 'the trigger on a Turkish keyboard');
  assert.deepEqual(await answerTo('giri\u015f \u0661'), ['menu', []], 'the trigger with an Arabic digit');
  assert.deepEqual(await answerTo('giri\u015f 1', '\u0661'), ['one', []]);
  assert.deepEqual(await answerTo('giri\u015f 1', '\uff11'), ['one', []]);
  assert.deepEqual(await answerTo('giri\u015f 1', 'Ya'), ['yes', ['ya']], 'the path holds the key of the menu');
  assert.deepEqual(await answerTo('giri\u015f 1', 'YA', '\u0130ADE'), ['return', []]);
  assert.deepEqual(await answerTo('giri\u015f 1', 'YA', 'Si\u0301'), ['si', []], 'the accent as a character of its own');
  assert.deepEqual(await answerTo('giri\u015f 1', 'a'), ['small a', []]);
  assert.deepEqual(await answerTo('giri\u015f 1', 'A'), ['capital A', []]);
});
