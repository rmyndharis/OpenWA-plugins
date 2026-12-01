import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { parseConfig } from './index.ts';
import { allowCooldown as allowFallback } from './cooldown.ts';

const rules = JSON.stringify([{ mode: 'contains', pattern: 'hi', reply: 'hello' }]);

// Minimal ctx builder shared by the two tests below. The file's regression test further down builds its
// own inline ctx (it needs a live `config` getter); this one only needs static overrides.
function makeCtx(overrides: {
  config?: Record<string, unknown>;
  registerHook?: (event: string, handler: unknown, priority?: number) => void;
  reply?: (sessionId: string, chatId: string, quoted: string, text: string) => Promise<{ messageId: string; timestamp: number }>;
} = {}) {
  return {
    config: overrides.config ?? { rules },
    logger: { log() {}, debug() {}, warn() {}, error() {} },
    registerHook: overrides.registerHook ?? (() => {}),
    messages: {
      reply: overrides.reply ?? (async () => ({ messageId: 'x', timestamp: 0 })),
      sendText: async () => ({ messageId: 'x', timestamp: 0 }),
    },
  };
}

// Enables a fresh FaqBot with the given (rule-array) config, fires one message:received carrying `body`,
// and returns the {continue} result the host would see. `rules` is stringified here (not by the caller)
// so the test data reads as the plugin's rule objects, not the wire-format JSON string ctx.config expects.
// `onReply` receives every text the plugin actually sent, so a test can tell "claimed after replying"
// from "claimed without replying" — the two are indistinguishable from the {continue} value alone.
async function runHook(
  config: { rules: Array<{ mode: string; pattern: string; reply: string }> } & Record<string, unknown>,
  body: string,
  onReply?: (text: string) => void,
  type = 'text',
) {
  const { rules: ruleList, ...rest } = config;
  let handler: ((hook: unknown) => Promise<{ continue: boolean }>) | undefined;
  const ctx = makeCtx({
    config: { ...rest, rules: JSON.stringify(ruleList) },
    registerHook: (_e, h) => { handler = h as (hook: unknown) => Promise<{ continue: boolean }>; },
    reply: async (_s, _c, _q, text) => { onReply?.(text); return { messageId: 'x', timestamp: 0 }; },
  });
  const { default: FaqBot } = await import('./index.ts');
  await new FaqBot().onEnable(ctx as never);
  return handler!({
    source: 'Engine', sessionId: 's1', timestamp: new Date(),
    data: { id: 'm1', chatId: config.chatId ?? 'c@x', body, type, fromMe: false, isGroup: false },
  });
}

// A shared contact card and a poll carry real text in `body` from host 0.23.2 on, so a non-empty body
// is no longer proof a human typed something at this bot. A vCard is free text and matches ordinary
// rules readily; `fallbackReply` would answer one and claim the event from a plugin that handles media.
const VCARD = 'BEGIN:VCARD\nVERSION:3.0\nFN:Budi Santoso\nORG:Toko Berkah\nTEL;TYPE=CELL:+628123456789\nEND:VCARD';

test('a shared contact card never matches a rule and never claims the message', async () => {
  const replies: string[] = [];
  const rules = [{ mode: 'contains', pattern: 'toko', reply: 'Which store?' }];
  const matchedAsText = await runHook({ rules }, VCARD, t => replies.push(t));
  assert.equal(matchedAsText.continue, false, 'guard rail: as plain text this vCard DOES match the rule');

  replies.length = 0;
  const asContact = await runHook({ rules }, VCARD, t => replies.push(t), 'contact');
  assert.equal(asContact.continue, true, 'a contact card must pass down the chain');
  assert.deepEqual(replies, [], 'and must draw no reply');
});

test('a poll question never draws the fallback reply', async () => {
  const replies: string[] = [];
  const cfg = { rules: [{ mode: 'contains', pattern: 'xyzzy', reply: 'hit' }], fallbackReply: 'I did not understand' };
  const asPoll = await runHook(cfg, 'Where should we eat on Friday?', t => replies.push(t), 'poll');
  assert.equal(asPoll.continue, true, 'a poll must pass down the chain');
  assert.deepEqual(replies, [], 'the fallback must not answer a poll');
});

// From host 0.23.5 a Baileys catalog order carries its note (else its title) in `body`, and a shared
// product card its text or product title: again not something the user typed at this bot.
test('a catalog order never matches a rule and never claims the message', async () => {
  const replies: string[] = [];
  const rules = [{ mode: 'contains', pattern: 'kirim', reply: 'Kirim ke mana?' }];
  const matchedAsText = await runHook({ rules }, 'Tolong kirim besok pagi', t => replies.push(t));
  assert.equal(matchedAsText.continue, false, 'guard rail: as plain text this note DOES match the rule');

  replies.length = 0;
  const asOrder = await runHook({ rules }, 'Tolong kirim besok pagi', t => replies.push(t), 'order');
  assert.equal(asOrder.continue, true, 'an order must pass down the chain');
  assert.deepEqual(replies, [], 'and must draw no reply');
});

test('a shared product card never draws the fallback reply', async () => {
  const replies: string[] = [];
  const cfg = { rules: [{ mode: 'contains', pattern: 'xyzzy', reply: 'hit' }], fallbackReply: 'I did not understand' };
  const asProduct = await runHook(cfg, 'Kaos Polos Hitam XL', t => replies.push(t), 'product');
  assert.equal(asProduct.continue, true, 'a product card must pass down the chain');
  assert.deepEqual(replies, [], 'the fallback must not answer a product card');
});

test('a business button reply is still answered: type unknown stays admitted', async () => {
  const replies: string[] = [];
  const rules = [{ mode: 'exact', pattern: 'Order status', reply: 'Order 123 is on the way' }];
  const tapped = await runHook({ rules }, 'Order status', t => replies.push(t), 'unknown');
  assert.equal(tapped.continue, false, 'a tapped button is real user input and must be answered');
  assert.deepEqual(replies, ['Order 123 is on the way']);
});

// Responder band (PLUGIN-STANDARD.md "Co-installation"): keyword rules are more specific than a bot that
// answers everything, less specific than a command prefix.
test('registers at the faq-bot responder priority', async () => {
  let priority: number | undefined;
  const ctx = makeCtx({ registerHook: (_e, _h, p) => { priority = p; } });
  const { default: FaqBot } = await import('./index.ts');
  await new FaqBot().onEnable(ctx as never);
  assert.equal(priority, 80);
});

test('claims the message when a rule answered it, passes it on when nothing matched', async () => {
  const answered = await runHook({ rules: [{ mode: 'contains', pattern: 'hi', reply: 'hello' }] }, 'hi there');
  assert.equal(answered.continue, false, 'a rule replied — no other bot should answer too');

  const unmatched = await runHook({ rules: [{ mode: 'contains', pattern: 'hi', reply: 'hello' }] }, 'unrelated');
  assert.equal(unmatched.continue, true, 'nothing was sent — the chain must continue');
});

// The fallback is the path PLUGIN-STANDARD.md's "Known interactions" section publishes a guarantee
// about: it is what makes faq-bot able to take a message away from `after-hours`. Assert BOTH halves —
// a fallback that claimed without having sent anything would silence the chat with nothing to show for it.
test('an unmatched message claims when the fallback answered it', async () => {
  const sent: string[] = [];
  const result = await runHook(
    { rules: [{ mode: 'contains', pattern: 'hi', reply: 'hello' }], fallbackReply: 'Maaf, belum paham.' },
    'unrelated', // no rule matches, so the fallback is the only thing that can answer
    text => sent.push(text),
  );
  assert.deepEqual(sent, ['Maaf, belum paham.'], 'the fallback was actually delivered');
  assert.equal(result.continue, false, 'the fallback answered — no other bot should answer too');
});

test('a failed reply keeps its claim so another responder cannot also send', async () => {
  let handler: ((hook: unknown) => Promise<{ continue: boolean }>) | undefined;
  const ctx = makeCtx({
    config: { rules },
    registerHook: (_e, h) => { handler = h as (hook: unknown) => Promise<{ continue: boolean }>; },
    reply: async () => { throw new Error('blocked by plugin'); },
  });
  const { default: FaqBot } = await import('./index.ts');
  await new FaqBot().onEnable(ctx as never);
  const result = await handler!({
    source: 'Engine', sessionId: 's1', timestamp: new Date(),
    data: { id: 'm1', chatId: 'c@x', body: 'hi there', fromMe: false, isGroup: false },
  });
  assert.equal(result.continue, false, 'an attempted reply retains ownership of this message');
});

test('parseConfig requires rules', () => {
  assert.throws(() => parseConfig({}), /rules is required/);
  assert.throws(() => parseConfig({ rules: '   ' }), /rules is required/);
});

test('parseConfig surfaces a rules error with the faq-bot prefix', () => {
  assert.throws(() => parseConfig({ rules: 'not json' }), /faq-bot: invalid rules/);
});

test('parseConfig parses rules and applies option defaults', () => {
  const { config, rules: parsed } = parseConfig({ rules });
  assert.equal(parsed.length, 1);
  assert.equal(config.fallbackReply, '');
  assert.equal(config.fallbackCooldownSec, 600);
  assert.equal(config.respondInGroups, false);
});

test('parseConfig reads provided options', () => {
  const { config } = parseConfig({ rules, fallbackReply: 'Maaf', fallbackCooldownSec: 30, respondInGroups: true });
  assert.equal(config.fallbackReply, 'Maaf');
  assert.equal(config.fallbackCooldownSec, 30);
  assert.equal(config.respondInGroups, true);
});

test('allowFallback enforces the per-chat cooldown window', () => {
  const map = new Map<string, number>();
  assert.equal(allowFallback(map, 'c1', 1000, 60000), true); // first time
  assert.equal(allowFallback(map, 'c1', 1000 + 59999, 60000), false); // within window
  assert.equal(allowFallback(map, 'c1', 1000 + 60000, 60000), true); // window elapsed
  assert.equal(allowFallback(map, 'c2', 0, 0), true); // cooldown 0 => always
  assert.equal(allowFallback(map, 'c2', 0, 0), true);
});

test('parseConfig falls back to 600 when fallbackCooldownSec is not a finite number', () => {
  const rules = JSON.stringify([{ mode: 'contains', pattern: 'hi', reply: 'hello' }]);
  assert.equal(parseConfig({ rules, fallbackCooldownSec: 'abc' }).config.fallbackCooldownSec, 600);
  assert.equal(parseConfig({ rules, fallbackCooldownSec: '' }).config.fallbackCooldownSec, 600);
  assert.equal(parseConfig({ rules, fallbackCooldownSec: '   ' }).config.fallbackCooldownSec, 600);
  assert.equal(parseConfig({ rules, fallbackCooldownSec: 0 }).config.fallbackCooldownSec, 0);
  assert.equal(parseConfig({ rules, fallbackCooldownSec: '0' }).config.fallbackCooldownSec, 0);
});

test('allowFallback caps the map at 5000 entries, dropping the oldest', () => {
  const map = new Map<string, number>();
  for (let i = 0; i < 5001; i++) allowFallback(map, `chat-${i}`, i, 60000);
  assert.equal(map.size, 5000);
  assert.equal(map.has('chat-0'), false); // oldest evicted
  assert.equal(map.has('chat-5000'), true); // newest kept
});

test('allowFallback eviction is recency-aware: re-touching a key protects it from eviction', () => {
  const map = new Map<string, number>();
  for (let i = 0; i < 5000; i++) allowFallback(map, `chat-${i}`, i, 0);
  allowFallback(map, 'chat-0', 10000, 0); // re-touch -> most recently used
  allowFallback(map, 'chat-new', 10001, 0); // overflow -> evict genuinely-oldest
  assert.equal(map.size, 5000);
  assert.equal(map.has('chat-0'), true); // protected by recent touch
  assert.equal(map.has('chat-1'), false); // now the oldest, evicted
});

// Regression: the message hook must re-read ctx.config per event (not a snapshot cached at enable) so a
// per-session override resolved by the host for the firing session is honored. We prove it by corrupting
// the config post-enable and asserting the hook warns + skips (a cached snapshot would hold the valid
// enable-time value and try to match rules that no longer exist).
test('onMessage re-reads ctx.config per event (per-session config is not cached at enable)', async () => {
  let liveConfig: Record<string, unknown> = { rules: JSON.stringify([{ mode: 'contains', pattern: 'hi', reply: 'hello' }]) };
  const warnings: string[] = [];
  let registered = false;
  let handler: (hook: any) => Promise<void> = async () => {}; // default no-op; overwritten on registerHook
  const ctx: any = {
    get config() { return liveConfig; }, // simulate the host's per-session getter
    logger: { log() {}, debug() {}, warn: (m: string) => warnings.push(m), error() {} },
    registerHook: (_e: string, h: any) => { handler = h; registered = true; },
    messages: { reply: async () => ({ messageId: '', timestamp: 0 }), sendText: async () => ({ messageId: '', timestamp: 0 }) },
  };
  const { default: FaqBot } = await import('./index.ts');
  const plugin = new FaqBot();
  await plugin.onEnable(ctx);
  assert.ok(registered, 'hook registered');

  // Corrupt the config AFTER enable. A snapshot cached at enable would not see this; a per-event read does.
  liveConfig = { rules: 'NOT JSON' };
  await handler({ source: 'Engine', sessionId: 's1', timestamp: new Date(),
    data: { id: 'm1', chatId: 'c@x', body: 'hi', fromMe: false, isGroup: false } });
  assert.ok(warnings.some(w => /config invalid/.test(w)), 'corrupted post-enable config was re-read and warned');
});

test('a message with no text is left alone', async () => {
  // A sticker, image or voice note arrives with an empty body — no rule matches, so the fallback fired
  // and answered a picture with "sorry, I did not understand". Returning true also claims the event, so
  // a later plugin that could handle media never saw it.
  const replied: string[] = [];
  const res = await runHook(
    { rules: [{ mode: 'contains', pattern: 'hi', reply: 'hello' }], fallbackReply: 'tidak paham' },
    '   ',
    (t) => replied.push(t),
  );
  assert.deepEqual(replied, [], 'a message with no text must not draw a fallback');
  assert.equal(res.continue, true, 'and must not be claimed');
});

test('a failed fallback or rule send backs off briefly instead of retrying on every message or silencing the full cooldown', async () => {
  const { default: FaqBot } = await import('./index.ts');
  let failNext = true;
  let attempts = 0;
  let delivered = 0;
  let handler: ((h: unknown) => Promise<{ continue: boolean }>) | undefined;
  const ctx = makeCtx({
    config: { rules: JSON.stringify([{ mode: 'contains', pattern: 'hi', reply: 'hello' }]), fallbackReply: 'tidak paham', fallbackCooldownSec: 600 },
    registerHook: (_e, h) => { handler = h as (h2: unknown) => Promise<{ continue: boolean }>; },
    reply: async () => {
      attempts++;
      if (failNext) throw new Error('send failed');
      delivered++;
      return { messageId: 'x', timestamp: 0 };
    },
  });
  await new FaqBot().onEnable(ctx as never);
  const fire = (id: string, body = 'apa kabar') => handler!({
    source: 'Engine', sessionId: 's1', timestamp: new Date(),
    data: { id, chatId: 'c@x', body, fromMe: false, isGroup: false },
  });

  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    await fire('m1');
    assert.equal(attempts, 1);

    failNext = false;
    const suppressed = await fire('m2');
    assert.equal(suppressed.continue, true, 'suppressed fallback passes down the chain');
    assert.equal(attempts, 1, 'a failing fallback must not retry at full rate');

    mock.timers.tick(61_000);
    await fire('m3');
    assert.equal(delivered, 1, 'after the 60s backoff the fallback retries well inside the 600s cooldown');

    failNext = true;
    await fire('m4', 'hi there');
    assert.equal(attempts, 3);
    const matchedSuppressed = await fire('m5', 'hi there');
    assert.equal(matchedSuppressed.continue, false, 'a matched rule remains claimed during failure backoff');
    assert.equal(attempts, 3, 'a failing rule reply must not retry inside the failure backoff');

    mock.timers.tick(15_000);
    await fire('m6', 'hi there');
    assert.equal(attempts, 3, 'still inside the 60s failure backoff past the 10s matched cooldown');

    failNext = false;
    mock.timers.tick(46_000);
    await fire('m7', 'hi there');
    assert.equal(delivered, 2, 'after the 60s backoff the matched rule replies again');
  } finally {
    mock.timers.reset();
  }
});

test('the same repeated text is answered once, but different questions are all answered', async () => {
  // A rule whose reply matches its own pattern is a fixed point, and an autoresponder on the other end
  // then answers each of this plugin's replies forever, repeating one canned message. The throttle is
  // keyed on that repeated TEXT, not on the rule: keying on the rule would silence a customer's second,
  // genuinely different question whenever it happened to match the same rule, which costs more than the
  // loop it prevents.
  const rules = [
    { mode: 'contains', pattern: 'harga', reply: 'Harga mulai 50rb' },
    { mode: 'contains', pattern: 'jam', reply: 'Buka 09.00-17.00' },
  ];
  const sent: string[] = [];
  let handler: ((h: unknown) => Promise<{ continue: boolean }>) | undefined;
  const ctx = makeCtx({
    config: { rules: JSON.stringify(rules) },
    registerHook: (_e, h) => { handler = h as (hook: unknown) => Promise<{ continue: boolean }>; },
    reply: async (_s, _c, _q, text) => { sent.push(text); return { messageId: 'x', timestamp: 0 }; },
  });
  const { default: FaqBot } = await import('./index.ts');
  await new FaqBot().onEnable(ctx as never);
  const fire = (body: string, id: string) =>
    handler!({ source: 'Engine', sessionId: 's1', timestamp: new Date(),
               data: { id, chatId: 'c@x', body, type: 'text', fromMe: false, isGroup: false } });

  // The loop shape: one canned message arriving over and over.
  const canned = 'Terima kasih, cek harga di katalog kami';
  const first = await fire(canned, 'm1');
  await fire(canned, 'm2');
  await fire(canned, 'm3');
  assert.equal(first.continue, false, 'a matched message is claimed');
  assert.deepEqual(sent, ['Harga mulai 50rb'], 'the repeat is answered once, so the exchange cannot run away');

  // Two DIFFERENT customer questions that both match the `harga` rule must both be answered.
  await fire('berapa harga paket A?', 'm4');
  await fire('kalau harga paket B?', 'm5');
  assert.deepEqual(
    sent,
    ['Harga mulai 50rb', 'Harga mulai 50rb', 'Harga mulai 50rb'],
    'a different question matching the same rule is still answered',
  );

  await fire('jam berapa buka', 'm6');
  assert.equal(sent.length, 4, 'and a different rule is unaffected');
});

test('a channel or broadcast post never draws an FAQ reply', async () => {
  // A `@newsletter` post arrives flagged as a non-group chat, so the only chat-scope gate let it
  // through and a followed channel whose post happened to match a keyword drew a reply into a chat
  // the account can never post to.
  const rules = [{ mode: 'contains', pattern: 'promo', reply: 'Here is the promo' }];
  const replies: string[] = [];
  for (const chatId of ['120363000000000000@newsletter', '628123-456@broadcast', 'status@broadcast']) {
    const r = await runHook({ rules, chatId }, 'promo hari ini', (t) => replies.push(t));
    assert.deepEqual(r, { continue: true }, `${chatId} must not be claimed`);
  }
  // assert.equal on the length, not deepEqual against []: node:assert/strict's deepEqual is an
  // `asserts actual is T` guard, so comparing to a literal [] narrows `replies` to never[] and the
  // guard-rail push below stops compiling.
  assert.equal(replies.length, 0, 'nothing may be sent into a channel or broadcast chat');
  // Guard rail: the same body in a real chat still answers.
  await runHook({ rules, chatId: '628123456789@c.us' }, 'promo hari ini', (t) => replies.push(t));
  assert.deepEqual(replies, ['Here is the promo']);
});

// From OpenWA 0.23.6 a Baileys session delivers the messages WhatsApp queued during a disconnect once
// it reconnects, each carrying its original send time in `timestamp` (unix seconds). Fires `messages`
// in order on one fresh plugin with the clock pinned to NOW, and records every reply text, the id each
// reply quoted, and the {continue} result of each message.
const NOW = Date.UTC(2026, 8, 24, 10, 0, 0);
const NOW_S = NOW / 1000;
const HOUR = 3_600;
async function fireAt(config: Record<string, unknown>, messages: Array<{ id: string; body: string; timestamp: unknown }>) {
  const sent: string[] = [];
  const quoted: string[] = [];
  const results: boolean[] = [];
  let handler: ((hook: unknown) => Promise<{ continue: boolean }>) | undefined;
  const ctx = makeCtx({
    config,
    registerHook: (_e, h) => { handler = h as (hook: unknown) => Promise<{ continue: boolean }>; },
    reply: async (_s, _c, q, text) => { quoted.push(q); sent.push(text); return { messageId: 'x', timestamp: 0 }; },
  });
  const { default: FaqBot } = await import('./index.ts');
  await new FaqBot().onEnable(ctx as never);
  mock.timers.enable({ apis: ['Date'], now: NOW });
  try {
    for (const { id, body, timestamp } of messages) {
      const r = await handler!({
        source: 'Engine', sessionId: 's1', timestamp: new Date(),
        data: { id, chatId: 'c@x', body, type: 'text', fromMe: false, isGroup: false, timestamp },
      });
      results.push(r.continue);
    }
  } finally {
    mock.timers.reset();
  }
  return { sent, quoted, results };
}

const priceRule = JSON.stringify([{ mode: 'contains', pattern: 'harga', reply: 'Harga mulai 50rb' }]);

test('a message replayed long after it was sent draws neither a rule answer nor the fallback', async () => {
  // Staff may have answered these from the phone during the outage. The matched one stays claimed, so
  // no other bot answers a question this plugin owns; the unmatched one passes down the chain.
  const { sent, results } = await fireAt({ rules: priceRule, fallbackReply: 'Maaf, belum paham.' }, [
    { id: 'm1', body: 'berapa harga paket A?', timestamp: NOW_S - HOUR },
    { id: 'm2', body: 'halo', timestamp: NOW_S - HOUR },
  ]);
  assert.deepEqual(sent, [], 'nothing may be sent for an hour-old message');
  assert.deepEqual(results, [false, true]);
});

test('the stale backlog does not spend the cooldown slot of a fresh message after it', async () => {
  const { quoted } = await fireAt({ rules: priceRule, fallbackReply: 'Maaf, belum paham.' }, [
    { id: 'm1', body: 'halo', timestamp: NOW_S - HOUR },
    { id: 'm2', body: 'berapa harga?', timestamp: NOW_S - HOUR },
    { id: 'm3', body: 'halo lagi', timestamp: NOW_S },
    { id: 'm4', body: 'berapa harga?', timestamp: NOW_S },
  ]);
  assert.deepEqual(quoted, ['m3', 'm4'], 'only the fresh messages draw the fallback and the rule answer');
});

test('recent, future-skewed and unusable send times are all answered', async () => {
  // Exactly five minutes is still fresh, a clock ahead of the gateway is not late, and a missing or
  // unusable timestamp counts as sent now.
  for (const timestamp of [NOW_S - 299, NOW_S - 300, NOW_S + 120, undefined, 0, -1, NaN, null, 'abc']) {
    const { sent } = await fireAt({ rules: priceRule }, [{ id: 'm1', body: 'berapa harga?', timestamp }]);
    assert.deepEqual(sent, ['Harga mulai 50rb'], `timestamp ${String(timestamp)} must be answered`);
  }
});

test('shared locations and forwarded messages are never answered or claimed, and healthCheck tracks live config', async () => {
  const replies: string[] = [];
  const cfg = {
    rules: [{ mode: 'contains', pattern: 'harga', reply: 'Harga mulai 50rb' }],
    fallbackReply: 'Maaf',
  };
  const asLocation = await runHook(cfg, '/9j/4AAQSkZJRgABAQAAAQABAAD', t => replies.push(t), 'location');
  assert.equal(asLocation.continue, true);
  assert.equal(replies.length, 0);

  let live: Record<string, unknown> = { rules: priceRule };
  let handler!: (hook: unknown) => Promise<{ continue: boolean }>;
  const { default: FaqBot } = await import('./index.ts');
  const plugin = new FaqBot();
  assert.equal((await plugin.healthCheck()).healthy, false);
  const ctx = {
    get config() { return live; },
    logger: { log() {}, debug() {}, warn() {}, error() {} },
    registerHook: (_e: string, h: (x: unknown) => Promise<{ continue: boolean }>) => { handler = h; },
    messages: { reply: async (_s: string, _c: string, _q: string, text: string) => { replies.push(text); return { messageId: 'x', timestamp: 0 }; } },
  };
  await plugin.onEnable(ctx as never);
  assert.equal((await plugin.healthCheck()).healthy, true);

  const fwd = await handler({
    source: 'Engine',
    sessionId: 's1',
    timestamp: new Date(),
    data: { id: 'm-fwd', chatId: 'c@x', body: 'berapa harga?', type: 'text', isForwarded: true, fromMe: false, isGroup: false },
  });
  assert.equal(fwd.continue, true);
  assert.deepEqual(replies, []);

  live = { rules: '{ not json' };
  assert.equal((await plugin.healthCheck()).healthy, false);
});

// An error that says the message may or may not have been sent (OpenWA 0.31.0: a send cut short by a page reload
// or a lost connection) proves nothing about delivery. The failure backoff still applies, but the fallback's
// cooldown slot is not released for it, so a reply that was perhaps delivered is not sent again once it ends.
test('a fallback send of unknown outcome keeps its cooldown after the failure backoff ends', async () => {
  const { default: FaqBot } = await import('./index.ts');
  let attempts = 0;
  let handler: ((h: unknown) => Promise<{ continue: boolean }>) | undefined;
  const ctx = makeCtx({
    config: { rules, fallbackReply: 'tidak paham', fallbackCooldownSec: 600 },
    registerHook: (_e, h) => { handler = h as (h2: unknown) => Promise<{ continue: boolean }>; },
    reply: async () => {
      attempts++;
      throw new Error(
        'WhatsApp Web reloaded its page while the message was being sent, and it may or may not have been sent. ' +
          'Check the chat before sending it again.',
      );
    },
  });
  await new FaqBot().onEnable(ctx as never);
  const fire = (id: string) => handler!({
    source: 'Engine', sessionId: 's1', timestamp: new Date(),
    data: { id, chatId: 'c@x', body: 'apa kabar', fromMe: false, isGroup: false },
  });

  mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  try {
    await fire('m1');
    assert.equal(attempts, 1);
    mock.timers.tick(61_000); // past the 60 s failure backoff, far inside the 600 s cooldown
    await fire('m2');
    assert.equal(attempts, 1, 'the first fallback may have been delivered: it is not sent again inside the cooldown');
  } finally {
    mock.timers.reset();
  }
});

test('an HD dual-upload copy (hdCopyOf) never matches a rule or fallback', async () => {
  const replies: string[] = [];
  let handler: ((h: unknown) => Promise<{ continue: boolean }>) | undefined;
  const ctx = makeCtx({
    config: { rules, fallbackReply: 'tidak paham', fallbackCooldownSec: 0 },
    registerHook: (_e, h) => { handler = h as (h2: unknown) => Promise<{ continue: boolean }>; },
    reply: async (_s, _c, _q, text) => { replies.push(text); return { messageId: 'x', timestamp: 0 }; },
  });
  const { default: FaqBot } = await import('./index.ts');
  await new FaqBot().onEnable(ctx as never);

  const hdMatched = await handler!({
    source: 'Engine', sessionId: 's1', timestamp: new Date(),
    data: { id: 'm1-hd', chatId: 'c@x', body: 'hi there', type: 'image', hdCopyOf: 'm1', fromMe: false, isGroup: false },
  });
  const hdFallback = await handler!({
    source: 'Engine', sessionId: 's1', timestamp: new Date(),
    data: { id: 'm2-hd', chatId: 'c@x', body: 'unrelated', type: 'video', hdCopyOf: 'm2', fromMe: false, isGroup: false },
  });
  assert.equal(hdMatched.continue, true);
  assert.equal(hdFallback.continue, true);
  assert.deepEqual(replies, []);

  // Guard rail: a standard captioned image without hdCopyOf still matches and replies.
  const stdMatched = await handler!({
    source: 'Engine', sessionId: 's1', timestamp: new Date(),
    data: { id: 'm1', chatId: 'c@x', body: 'hi there', type: 'image', fromMe: false, isGroup: false },
  });
  assert.equal(stdMatched.continue, false);
  assert.deepEqual(replies, ['hello']);
});
