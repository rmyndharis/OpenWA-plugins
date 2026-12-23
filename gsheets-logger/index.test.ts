import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import GSheetsLogger, { parseConfig, flushBuffer, decodeRows } from './index.ts';

const validSa = JSON.stringify({ client_email: 'a@b.iam.gserviceaccount.com', private_key: 'KEY' });

interface Inside {
  client: unknown;
  buffer: string[][];
  target: string;
  claimMs: number;
  configChanges: Promise<void>;
  flush(): Promise<unknown>;
  persist(): Promise<void>;
  takeOver(ctx: unknown): Promise<void>;
  enqueue(hook: unknown): void;
}
const inside = (logger: GSheetsLogger): Inside => logger as unknown as Inside;

// Rows of an earlier run come in behind onEnable, once no other node has claimed them.
async function enable(logger: GSheetsLogger, ctx: unknown): Promise<void> {
  inside(logger).claimMs = 0;
  await logger.onEnable(ctx as never);
  await inside(logger).configChanges;
}

// The next regular look for rows of other runs, three minutes later.
async function nextLook(t: TestContext, logger: GSheetsLogger, ctx: unknown): Promise<void> {
  const at = performance.now() + 180_000;
  t.mock.method(performance, 'now', () => at);
  await inside(logger).takeOver(ctx);
}

// A storage like OpenWA's: values are copied, list() goes by prefix.
function storedCtx(stored: Record<string, unknown>, warns: string[] = [], errors: string[] = []) {
  return {
    config: { spreadsheetId: 'SAME', serviceAccountJson: validSa } as Record<string, unknown>,
    storage: {
      get: async (key: string): Promise<unknown> => structuredClone(stored[key] ?? null),
      set: async (key: string, value: unknown): Promise<void> => { stored[key] = structuredClone(value); },
      delete: async (key: string): Promise<void> => { delete stored[key]; },
      list: async (prefix = ''): Promise<string[]> => Object.keys(stored).filter((key) => key.startsWith(prefix)),
    },
    net: { fetch: async () => ({ ok: true, status: 200, body: '{}' }) },
    logger: { log() {}, warn: (m: string) => void warns.push(m), error: (m: string) => void errors.push(m) },
    registerHook(..._args: unknown[]) {},
  };
}

const messageHook = (body: string) => ({
  event: 'message:received',
  sessionId: 's1',
  timestamp: new Date('2026-06-22T10:00:00.000Z'),
  source: 'Engine',
  data: { id: `ID-${body}`, from: 'a@c.us', to: 'me', chatId: 'a@c.us', body, type: 'text', fromMe: false, isGroup: false },
});

interface StoredRun { target: string; rows: unknown[]; savedAt: number; released: boolean }
const storedRuns = (stored: Record<string, unknown>): StoredRun[] =>
  Object.keys(stored).filter((key) => key.startsWith('buffer:run:')).map((key) => stored[key] as StoredRun);

function recordWrites(ctx: ReturnType<typeof storedCtx>): StoredRun[] {
  const written: StoredRun[] = [];
  const { set } = ctx.storage;
  ctx.storage.set = async (key, value) => { written.push(value as StoredRun); return set(key, value); };
  return written;
}

test('parseConfig requires spreadsheetId', () => {
  assert.throws(() => parseConfig({ serviceAccountJson: validSa }), /spreadsheetId is required/);
});

test('parseConfig rejects invalid service-account JSON', () => {
  assert.throws(() => parseConfig({ spreadsheetId: 'sid', serviceAccountJson: 'not json' }), /not valid JSON/);
});

test('parseConfig rejects a service account missing client_email/private_key', () => {
  assert.throws(() => parseConfig({ spreadsheetId: 'sid', serviceAccountJson: '{}' }), /missing client_email/);
});

test('parseConfig applies defaults', () => {
  const { config } = parseConfig({ spreadsheetId: 'sid', serviceAccountJson: validSa });
  assert.equal(config.sheetTab, 'Logs');
  assert.equal(config.flushIntervalSec, 5);
  assert.equal(config.flushBatchSize, 20);
});

test('parseConfig clamps non-numeric/non-positive flush interval and batch size to safe defaults', () => {
  const base = { spreadsheetId: 'sid', serviceAccountJson: validSa };
  // Non-numeric / zero / negative interval must not coerce to NaN (which makes setInterval hot-loop at ~1ms).
  assert.equal(parseConfig({ ...base, flushIntervalSec: 'abc' }).config.flushIntervalSec, 5);
  assert.equal(parseConfig({ ...base, flushIntervalSec: 0 }).config.flushIntervalSec, 5);
  assert.equal(parseConfig({ ...base, flushIntervalSec: -3 }).config.flushIntervalSec, 5);
  assert.equal(parseConfig({ ...base, flushBatchSize: 'xyz' }).config.flushBatchSize, 20);
  assert.equal(parseConfig({ ...base, flushBatchSize: 0 }).config.flushBatchSize, 20);
  // Valid values pass through unchanged.
  assert.equal(parseConfig({ ...base, flushIntervalSec: 10 }).config.flushIntervalSec, 10);
  assert.equal(parseConfig({ ...base, flushBatchSize: 50 }).config.flushBatchSize, 50);
});

test('parseConfig floors a sub-second flush interval to >=1s (setInterval hot-loop guard)', () => {
  const base = { spreadsheetId: 'sid', serviceAccountJson: validSa };
  assert.equal(parseConfig({ ...base, flushIntervalSec: 0.001 }).config.flushIntervalSec, 1);
  assert.equal(parseConfig({ ...base, flushIntervalSec: 0.5 }).config.flushIntervalSec, 1);
  assert.equal(parseConfig({ ...base, flushIntervalSec: 10 }).config.flushIntervalSec, 10); // sane values unchanged
});

test('parseConfig caps the flush interval below the 32-bit setInterval ceiling', () => {
  // setInterval takes a 32-bit millisecond delay. Past 2_147_483s the delay overflows, Node warns, and
  // the timer silently fires at ~1ms instead: the same hot-loop the floor above exists to prevent,
  // reached from the other end. The host never validates configSchema bounds, so this is the plugin's
  // job even though the manifest advertises a max.
  const base = { spreadsheetId: 'sid', serviceAccountJson: validSa };
  assert.equal(parseConfig({ ...base, flushIntervalSec: 2_147_483 }).config.flushIntervalSec, 2_147_483);
  assert.equal(parseConfig({ ...base, flushIntervalSec: 3_000_000_000 }).config.flushIntervalSec, 2_147_483);
  assert.ok(parseConfig({ ...base, flushIntervalSec: 3e9 }).config.flushIntervalSec * 1000 <= 2_147_483_647);
});

test('flushBuffer clears the buffer on success', async () => {
  const buffer = [['a'], ['b']];
  await flushBuffer(buffer, async () => {});
  assert.equal(buffer.length, 0);
});

test('flushBuffer retains rows when append fails', async () => {
  const buffer = [['a'], ['b']];
  await assert.rejects(flushBuffer(buffer, async () => { throw new Error('sheets down'); }));
  assert.equal(buffer.length, 2);
});

test('flushBuffer keeps rows that arrive during the append', async () => {
  const buffer = [['a'], ['b']];
  await flushBuffer(buffer, async () => { buffer.push(['c']); }); // a row enqueued mid-flush
  assert.deepEqual(buffer, [['c']]);                              // a,b flushed; c retained
});

test('flushBuffer restores the batch ahead of newer rows on failure', async () => {
  const buffer = [['a'], ['b']];
  await assert.rejects(flushBuffer(buffer, async () => { buffer.push(['c']); throw new Error('down'); }));
  assert.deepEqual(buffer, [['a'], ['b'], ['c']]);               // batch restored to front, newer row after
});

// Regression: onDisable must await an in-flight flush so a failing flush's restored rows are the ones
// persisted — not the empty post-splice buffer. With the old `flushing` boolean this lost the rows.
test('onDisable awaits an in-flight failing flush and persists the restored rows', async () => {
  const logger = new GSheetsLogger();
  const setCalls: string[][][] = [];
  let releaseAppend = (): void => {};
  const appendGate = new Promise<void>((resolve) => { releaseAppend = resolve; });

  // Inject internals directly (private fields) to drive the flush/onDisable interleaving deterministically.
  const harness = logger as unknown as {
    client: unknown; ctx: unknown; buffer: string[][]; flush(): Promise<void>;
  };
  harness.client = { appendRows: async (): Promise<void> => { await appendGate; throw new Error('sheets 500'); } };
  harness.ctx = {
    storage: { set: async (_key: string, value: { rows: unknown }): Promise<void> => { setCalls.push(decodeRows(value.rows)); } },
    logger: { error: (): void => {}, warn: (): void => {} },
  };
  harness.buffer = [['a'], ['b']];

  const flushPromise = harness.flush();   // starts flush; appendRows blocks on the gate
  const disablePromise = logger.onDisable(); // must await the in-flight flush, not persist [] early
  releaseAppend();                         // let appendRows reject -> flushBuffer restores [a,b]
  await Promise.allSettled([flushPromise, disablePromise]);

  // The persisted buffer must be the restored rows, never an empty array.
  assert.deepEqual(setCalls.at(-1), [['a'], ['b']]);
  assert.ok(!setCalls.some((c) => c.length === 0), 'must never persist an empty buffer while rows are unsent');
});

// onConfigChange now fires for sandboxed plugins (OpenWA #430), so rows buffered before a
// spreadsheet/credential rotation must drain to the OLD client before the swap, not the new sheet.
test('onConfigChange drains the buffer to the old client before swapping', async () => {
  const logger = new GSheetsLogger();
  const sentToOld: string[][] = [];
  const harness = inside(logger);
  const ctx = storedCtx({});
  await enable(logger, ctx);
  harness.client = { appendRows: async (rows: string[][]): Promise<void> => { sentToOld.push(...rows); } };
  harness.buffer = [['old-row']];

  await logger.onConfigChange(ctx as never, { serviceAccountJson: validSa, spreadsheetId: 'NEW_SHEET' });
  await logger.onUnload(); // stop the timers

  assert.deepEqual(sentToOld, [['old-row']]); // buffered row went to the OLD client
  assert.equal(harness.buffer.length, 0);     // buffer drained before the swap
});

// Observer band (PLUGIN-STANDARD.md "Co-installation"): must run before any responder, or a claiming
// responder (chat-flow, group-translate) silently ends the chain before the logger ever sees the message.
test('logs at observer priority so a responder claim can never starve it', async () => {
  const registered: Array<{ event: string; priority?: number }> = [];
  const fakeCtx = {
    ...storedCtx({}),
    registerHook: (event: string, _h: unknown, priority?: number) => void registered.push({ event, priority }),
  };
  const logger = new GSheetsLogger();
  await logger.onEnable(fakeCtx as unknown as never);
  await logger.onUnload(); // stop the timers started by onEnable
  assert.equal(registered.length, 4);
  assert.ok(registered.every(r => r.priority === 10), 'every logged event registers at 10');
});

test('the buffer is capped by total size, not just row count', () => {
  // MAX_BUFFER caps the row COUNT at 5,000 while row.ts allows 50,000 characters per cell, so the row
  // cap alone permits a buffer far past the 256 MB worker heap — and the message body a sender controls
  // is one of those cells. Rows are only retained this long when Sheets is unreachable.
  const logger = new GSheetsLogger();
  const harness = logger as unknown as {
    buffer: string[][];
    ctx: unknown;
    batchSize: number;
    enqueue(hook: unknown): void;
  };
  harness.ctx = { logger: { warn: (): void => {} } };
  harness.batchSize = Number.MAX_SAFE_INTEGER; // never trip the size-triggered flush
  const big = 'x'.repeat(50_000);

  for (let i = 0; i < 500; i++) {
    harness.enqueue({
      event: 'message:received',
      sessionId: 's1',
      timestamp: new Date('2026-06-22T10:00:00.000Z'),
      source: 'Engine',
      data: { id: `M${i}`, from: 'a@c.us', to: 'me', chatId: 'a@c.us', body: big, type: 'text', fromMe: false, isGroup: false },
    });
  }

  const chars = harness.buffer.reduce((n, row) => n + row.reduce((m, cell) => m + cell.length, 0), 0);
  assert.ok(harness.buffer.length < 500, `expected oldest rows to be dropped, buffer still holds ${harness.buffer.length}`);
  assert.ok(chars <= 8_000_000, `buffer holds ${chars} characters — the row cap alone does not bound memory`);
});

test('onDisable survives a storage quota rejection and says how many rows were lost', async () => {
  // ctx.storage.set REJECTS once the plugin directory would exceed its 50 MiB quota, and the repo
  // standard is explicit that a swallowed quota error is silent data loss. onDisable persisted without
  // a guard, so the rejection escaped the lifecycle call itself.
  const logger = new GSheetsLogger();
  const logged: string[] = [];
  const harness = logger as unknown as { client: unknown; ctx: unknown; buffer: string[][] };
  harness.client = null; // flush() is a no-op, so onDisable goes straight to persisting
  harness.ctx = {
    storage: { set: async (): Promise<void> => { throw new Error('quota exceeded'); } },
    logger: { error: (msg: string): void => void logged.push(msg), warn: (): void => {} },
  };
  harness.buffer = [['a'], ['b']];

  await assert.doesNotReject(() => logger.onDisable());
  assert.ok(
    logged.some((m) => m.includes('2')),
    `expected the number of lost rows to be logged, got ${JSON.stringify(logged)}`,
  );
});

test('a legacy buffer migration must persist before hooks become active', async () => {
  let registered = 0;
  const ctx = storedCtx({ buffer: [['retained row']] });
  ctx.storage.set = async () => { throw new Error('quota exceeded'); };
  ctx.registerHook = () => { registered++; };
  const logger = new GSheetsLogger();
  await assert.rejects(logger.onEnable(ctx as never), /quota exceeded/);
  assert.equal(registered, 0);
  await logger.onUnload();
});

test('a restored buffer is filtered to rows of strings before anything uses it', async () => {
  // The buffer comes back from ctx.storage, and everything downstream assumes rows of strings — the
  // size accounting reads every cell's length, and the Sheets append sends them verbatim. A stored
  // value of another shape must not reach either.
  const logger = new GSheetsLogger();
  await enable(logger, storedCtx({ buffer: [['ok', 'row'], null, 42, [{}], ['also', 'fine']] }));
  await logger.onUnload();
  assert.deepEqual((logger as unknown as { buffer: string[][] }).buffer, [['ok', 'row'], ['also', 'fine']]);
});

test('a restored row holds nothing that Google refuses', async () => {
  // Before 0.3.31 such a row was stored as it was, and one of them makes Google refuse its whole batch.
  const logger = new GSheetsLogger();
  await enable(logger, storedCtx({ buffer: [['half \ud83d pair', 'nul \0', 'whole \u{1f600}']] }));
  await logger.onUnload();
  assert.deepEqual(inside(logger).buffer, [['half \ufffd pair', 'nul \ufffd', 'whole \u{1f600}']]);
});

test('a restored buffer is capped on load, not only when the next message arrives', async () => {
  // Without this the plugin can come back up holding far more than the cap allows and stay that way
  // until traffic resumes — exactly when the host is least able to absorb it.
  const stored = Array.from({ length: 500 }, () => ['x'.repeat(50_000)]);
  const logger = new GSheetsLogger();
  await enable(logger, storedCtx({ buffer: stored }));
  await logger.onUnload();
  const buffer = (logger as unknown as { buffer: string[][] }).buffer;
  assert.ok(buffer.length > 0);
  const chars = buffer.reduce((n, row) => n + row.reduce((m, cell) => m + cell.length, 0), 0);
  assert.ok(chars <= 8_000_000, `restored buffer holds ${chars} characters`);
});

test('restoring a buffer reports what it dropped instead of losing rows silently', async () => {
  // This plugin exists to produce a complete audit trail, so discarding rows without a word is the
  // worst shape the loss can take — the operator has no way to know the sheet has a hole in it.
  const warns: string[] = [];
  const stored = [...Array.from({ length: 400 }, () => ['x'.repeat(50_000)]), 'garbage', null];
  const logger = new GSheetsLogger();
  await enable(logger, storedCtx({ buffer: stored }, warns));
  await logger.onUnload();

  assert.equal(warns.length, 1, `expected exactly one warning, got ${JSON.stringify(warns)}`);
  assert.match(warns[0], /2 malformed/);
  assert.match(warns[0], /\d+ oldest/);
});

test('rows buffered for the old spreadsheet never cross into the new one', async () => {
  // onConfigChange drains before swapping so rows land in the sheet they belong to. But flush() swallows
  // its own failure, so with Sheets unreachable the drain leaves every row in place — and the next flush
  // sends message content captured under one spreadsheet and credential to a different one.
  const logger = new GSheetsLogger();
  const stored: Record<string, unknown> = {};
  const warns: string[] = [];
  const harness = inside(logger);
  const ctx = storedCtx(stored, warns);
  await enable(logger, ctx);
  const oldTarget = harness.target;
  harness.client = { appendRows: async (): Promise<void> => { throw new Error('sheets unreachable'); } };
  harness.buffer = [['old-row-1'], ['old-row-2']];

  await logger.onConfigChange(ctx as never, { spreadsheetId: 'NEW-SHEET', serviceAccountJson: validSa });
  await logger.onUnload();

  assert.deepEqual(harness.buffer, [], 'undelivered rows must not remain queued against the new sheet');
  assert.ok(warns.some((w) => /2 row/.test(w)), `the operator must be told, got ${JSON.stringify(warns)}`);
  const kept = storedRuns(stored);
  assert.equal(kept.length, 1, `the rows must be kept somewhere, stored keys: ${Object.keys(stored)}`);
  assert.equal(kept[0].target, oldTarget);
  assert.deepEqual(decodeRows(kept[0].rows), [['old-row-1'], ['old-row-2']]);
});

test('a config change that keeps the same sheet and credentials retains the rows for the timer', async () => {
  // The paired guard for the test above. The host fires config-change on EVERY config write with no
  // dirty check, so taking the rows out on "the buffer is non-empty" alone threw the backlog away when
  // the operator only touched the flush interval, during precisely the Sheets outage the README promises
  // they survive.
  const logger = new GSheetsLogger();
  const stored: Record<string, unknown> = {};
  const harness = inside(logger);
  const ctx = storedCtx(stored);

  await enable(logger, ctx);
  harness.client = { appendRows: async (): Promise<void> => { throw new Error('sheets unreachable'); } };
  harness.buffer = [['row-1'], ['row-2']];

  // Same spreadsheet, same credentials; only the flush interval moved.
  await logger.onConfigChange(ctx as never, { ...ctx.config, flushIntervalSec: 30 });
  await logger.onUnload();

  assert.deepEqual(harness.buffer, [['row-1'], ['row-2']], 'rows for an unchanged target must stay queued');
  assert.deepEqual(Object.keys(stored), [], 'nothing may be left behind when the target did not move');
});

test('a failed parking write retains buffered rows and the old destination', async () => {
  const logger = new GSheetsLogger();
  const oldClient = { appendRows: async (): Promise<void> => { throw new Error('sheets unavailable'); } };
  const harness = inside(logger);
  const ctx = storedCtx({});
  await enable(logger, ctx);
  const oldTarget = harness.target;
  ctx.storage.set = async () => { throw new Error('storage quota exceeded'); };
  harness.client = oldClient;
  harness.buffer = [['old-row']];
  try {
    await assert.rejects(
      logger.onConfigChange(ctx as never, { ...ctx.config, spreadsheetId: 'NEW-SHEET' }),
      /storage quota exceeded/,
    );
    assert.deepEqual(harness.buffer, [['old-row']]);
    assert.equal(harness.client, oldClient);
    assert.equal(harness.target, oldTarget);
  } finally {
    await logger.onUnload();
  }
});

for (const shutdown of ['graceful', 'abrupt']) {
test(`${shutdown} restart after failed parking keeps old rows away from the new destination`, async (t) => {
  const stored: Record<string, unknown> = { buffer: [['private old row']] };
  const ctx = storedCtx(stored);
  ctx.config.spreadsheetId = 'OLD-SHEET';
  const first = new GSheetsLogger();
  const second = new GSheetsLogger();
  try {
    await enable(first, ctx);
    const oldTarget = inside(first).target;
    inside(first).client = { appendRows: async () => { throw new Error('sheets unavailable'); } };
    assert.deepEqual(inside(first).buffer, [['private old row']]);
    const { set } = ctx.storage;
    ctx.storage.set = async () => { throw new Error('quota exceeded'); };
    ctx.config.spreadsheetId = 'NEW-SHEET';
    await assert.rejects(first.onConfigChange(ctx as never, ctx.config), /quota exceeded/);
    if (shutdown === 'graceful') await first.onDisable();
    else await first.onUnload();
    assert.ok(!JSON.stringify(stored).includes('KEY'), 'saved identity must not contain credentials');

    ctx.storage.set = set;
    await enable(second, ctx);
    await nextLook(t, second, ctx);
    assert.deepEqual(inside(second).buffer, []);
    const kept = storedRuns(stored);
    assert.equal(kept.length, 1);
    assert.equal(kept[0].target, oldTarget);
    assert.deepEqual(decodeRows(kept[0].rows), [['private old row']]);
  } finally {
    await Promise.all([first.onUnload(), second.onUnload()]);
  }
});
}

test('a persisted buffer resumes under the same destination after restart', async () => {
  const stored: Record<string, unknown> = { buffer: [['retained row']] };
  const ctx = storedCtx(stored);
  const first = new GSheetsLogger();
  const second = new GSheetsLogger();
  try {
    await enable(first, ctx);
    inside(first).client = { appendRows: async () => { throw new Error('unavailable'); } };
    await first.onDisable();
    ctx.config.serviceAccountJson = JSON.stringify({ private_key: 'KEY', client_email: 'a@b.iam.gserviceaccount.com' }, null, 2);
    await enable(second, ctx);
    const delivered: string[][] = [];
    inside(second).client = { appendRows: async (rows: string[][]) => { delivered.push(...rows); } };
    await second.onDisable();
    assert.deepEqual(delivered, [['retained row']]);
    assert.deepEqual(Object.keys(stored), [], 'nothing is left once the sheet has every row');
  } finally {
    await Promise.all([first.onUnload(), second.onUnload()]);
  }
});

test('overlapping config changes leave the latest requested destination active', async () => {
  let release = () => {};
  let entered = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const parking = new Promise<void>(resolve => { entered = resolve; });
  const stored: Record<string, unknown> = {};
  const ctx = storedCtx(stored);
  const logger = new GSheetsLogger();
  const harness = inside(logger);
  await enable(logger, ctx);
  const targetA = harness.target;
  const { set } = ctx.storage;
  ctx.storage.set = async (key, value) => { entered(); await gate; return set(key, value); };
  harness.client = { appendRows: async () => { throw new Error('unavailable'); } };
  harness.buffer = [['old row']];
  try {
    const first = logger.onConfigChange(ctx as never, { ...ctx.config, spreadsheetId: 'B' });
    await parking;
    harness.enqueue(messageHook('arrived during parking'));
    const second = logger.onConfigChange(ctx as never, { ...ctx.config, spreadsheetId: 'C' });
    release();
    await Promise.all([first, second]);
    assert.equal((harness.client as { spreadsheetId: string }).spreadsheetId, 'C');
    assert.deepEqual(harness.buffer, []);
    // Each row waits for the sheet that was configured when it came in.
    const [forA, forB, ...more] = storedRuns(stored);
    assert.equal(more.length, 0);
    assert.equal(forA.target, targetA);
    assert.deepEqual(decodeRows(forA.rows), [['old row']]);
    assert.notEqual(forB.target, targetA);
    assert.deepEqual(decodeRows(forB.rows).map((row) => row[10]), ['arrived during parking']);
  } finally {
    release();
    await logger.onUnload();
  }
});

test('another service account parks the rows, but a new key of the same account does not', async () => {
  // Two halves of the destination identity, each of which has to be right. Dropping the account from it
  // would send rows captured under the old account to the new one. Comparing its key would take the rows
  // that waited while the old key was refused away from the very sheet they belong to.
  const run = async (nextSa: string) => {
    const logger = new GSheetsLogger();
    const stored: Record<string, unknown> = {};
    const harness = inside(logger);
    const ctx = storedCtx(stored);
    await enable(logger, ctx);
    harness.client = { appendRows: async (): Promise<void> => { throw new Error('Token request failed: 400 invalid_grant'); } };
    harness.buffer = [['row-1']];
    await logger.onConfigChange(ctx as never, { ...ctx.config, serviceAccountJson: nextSa });
    await logger.onUnload();
    return { parked: Object.keys(stored).length > 0, buffered: harness.buffer.length };
  };

  // Same credentials, re-serialised with the keys in the other order and extra whitespace.
  const reformatted = JSON.stringify({ private_key: 'KEY', client_email: 'a@b.iam.gserviceaccount.com' }, null, 2);
  assert.deepEqual(await run(reformatted), { parked: false, buffered: 1 }, 're-pasting the same key must not park');

  const newKey = JSON.stringify({ client_email: 'a@b.iam.gserviceaccount.com', private_key: 'KEY2' });
  assert.deepEqual(await run(newKey), { parked: false, buffered: 1 }, 'a new key opens the same sheet');

  // A genuinely different service account is a real destination change and must park.
  const other = JSON.stringify({ client_email: 'other@b.iam.gserviceaccount.com', private_key: 'KEY2' });
  assert.deepEqual(await run(other), { parked: true, buffered: 0 }, 'another account must park');
});

test('parseConfig validates and trims spreadsheetId and falls back blank sheetTab to Logs', () => {
  const { config } = parseConfig({
    spreadsheetId: '  1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms  ',
    sheetTab: '   ',
    serviceAccountJson: validSa,
  });
  assert.equal(config.spreadsheetId, '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms');
  assert.equal(config.sheetTab, 'Logs');

  for (const bad of ['   ', '../other', 'id?alt=media', 'id#frag', 'https://docs.google.com/spreadsheets/d/abc/edit', 'has space']) {
    assert.throws(() => parseConfig({ spreadsheetId: bad, serviceAccountJson: validSa }), /spreadsheetId/);
  }
});

test('flushBuffer sends one bounded chunk per call and restores only that chunk on failure', async () => {
  const rows = Array.from({ length: 1_200 }, (_, i) => [`r-${i}`]);
  const sent: number[] = [];
  await flushBuffer(rows, async (chunk) => {
    sent.push(chunk.length);
  });
  assert.deepEqual(sent, [500], 'one request per flush, capped at 500 rows');
  assert.equal(rows.length, 700);
  assert.equal(rows[0][0], 'r-500', 'the rest stays buffered, oldest first');

  await assert.rejects(
    flushBuffer(rows, async () => {
      rows.push(['arrived-live']);
      throw new Error('transient 503');
    }),
    /transient 503/,
  );
  assert.equal(rows.length, 701, 'the failed chunk is restored ahead of the row that arrived meanwhile');
  assert.equal(rows[0][0], 'r-500');
  assert.equal(rows.at(-1)?.[0], 'arrived-live');

  const wide = [['x'.repeat(300_000)], ['y'.repeat(300_000)], ['z']];
  const widths: number[] = [];
  await flushBuffer(wide, async (chunk) => {
    widths.push(chunk.length);
  });
  assert.deepEqual(widths, [1], 'the character cap splits before the second wide row');
  assert.equal(wide.length, 2);
});

test('post-append storage checkpoint failure does not mark healthCheck unhealthy or block deletion of drained buffer', async () => {
  const logger = new GSheetsLogger();
  let deleted = 0;
  const warns: string[] = [];
  const ctx = storedCtx({}, warns);
  await enable(logger, ctx);
  const harness = logger as unknown as Inside & { lastFlushError: string | null };
  harness.client = { appendRows: async () => {} };
  harness.lastFlushError = 'previous network error';
  harness.buffer = [['row-1']];
  await harness.persist();
  ctx.storage.delete = async () => {
    deleted++;
    throw new Error('disk error after append');
  };
  ctx.storage.set = async () => {
    throw new Error('quota exceeded');
  };

  await harness.flush();
  await logger.onUnload();
  assert.equal(deleted, 1, 'drained buffer attempts storage.delete to release quota');
  assert.equal(harness.lastFlushError, null, 'successful Sheets append clears lastFlushError even when checkpoint fails');
  assert.equal((await logger.healthCheck()).healthy, true);
  assert.equal(warns.length, 1);
});

test('parseConfig rejects non-string client_email or private_key', () => {
  assert.throws(
    () => parseConfig({ spreadsheetId: 'sid', serviceAccountJson: JSON.stringify({ client_email: 123, private_key: 'k' }) }),
    /missing client_email/,
  );
  assert.throws(
    () => parseConfig({ spreadsheetId: 'sid', serviceAccountJson: JSON.stringify({ client_email: 'a@b', private_key: true }) }),
    /missing client_email/,
  );
});

// ---- buffer cap after a failed write, and how long undelivered rows may stay in storage ----

const DAY = 24 * 60 * 60 * 1000;
const sa = JSON.parse(validSa) as { client_email: string; private_key: string };
// The destination as versions before 0.3.31 stored it.
const targetFor = (sheet: string): string =>
  createHash('sha256').update([sheet, sa.client_email, sa.private_key].join('\u0000')).digest('hex');

test('a failed flush leaves the buffer inside its cap and says what it dropped', async () => {
  const logger = new GSheetsLogger();
  const warns: string[] = [];
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const harness = logger as unknown as { client: unknown; ctx: unknown; buffer: string[][]; flush(): Promise<void> };
  harness.client = { appendRows: async (): Promise<void> => { await gate; throw new Error('sheets 500'); } };
  harness.ctx = { storage: { set: async () => {}, delete: async () => {} }, logger: { error() {}, warn: (m: string) => void warns.push(m) } };
  harness.buffer = Array.from({ length: 5000 }, (_, i) => [`old ${i}`]);
  const flushing = harness.flush(); // takes the first chunk of 500 rows
  harness.buffer.push(...Array.from({ length: 500 }, (_, i) => [`new ${i}`])); // arrives inside the cap meanwhile
  release();
  await flushing;
  assert.equal(harness.buffer.length, 5000);
  assert.deepEqual(harness.buffer.at(-1), ['new 499']);
  assert.match(warns.join('\n'), /dropped 500 oldest rows/);
});

test('a failed parking write leaves the buffer inside its cap and says what it dropped', async () => {
  const logger = new GSheetsLogger();
  const warns: string[] = [];
  const harness = inside(logger);
  const ctx = storedCtx({}, warns);
  await enable(logger, ctx);
  ctx.storage.set = async () => {
    harness.enqueue(messageHook('arrived during parking'));
    throw new Error('storage quota exceeded');
  };
  harness.client = { appendRows: async (): Promise<void> => { throw new Error('sheets unavailable'); } };
  harness.buffer = Array.from({ length: 5000 }, (_, i) => [`old ${i}`]);
  try {
    await assert.rejects(
      logger.onConfigChange(ctx as never, { ...ctx.config, spreadsheetId: 'NEW-SHEET' }),
      /storage quota exceeded/,
    );
    assert.equal(harness.buffer.length, 5000);
    assert.ok(harness.buffer.at(-1)?.includes('arrived during parking'));
    assert.match(warns.join('\n'), /dropped 1 oldest rows/);
  } finally {
    await logger.onUnload();
  }
});

test('a persisted buffer records when it was stored', async () => {
  const logger = new GSheetsLogger();
  const written: Array<{ savedAt?: number }> = [];
  const harness = logger as unknown as { client: unknown; ctx: unknown; buffer: string[][] };
  harness.client = null;
  harness.ctx = { storage: { set: async (_k: string, v: { savedAt?: number }) => void written.push(v) }, logger: { error() {}, warn() {} } };
  harness.buffer = [['a']];
  const before = Date.now();
  await logger.onDisable();
  assert.ok((written.at(-1)?.savedAt ?? 0) >= before, JSON.stringify(written));
});

test('undelivered rows stored more than 30 days ago are deleted on enable, never sent', async () => {
  for (const [age, kept] of [[31 * DAY, false], [29 * DAY, true]] as const) {
    const stored: Record<string, unknown> = {
      buffer: { target: targetFor('SAME'), rows: [['stored row']], savedAt: Date.now() - age },
    };
    const warns: string[] = [];
    const logger = new GSheetsLogger();
    await enable(logger, storedCtx(stored, warns));
    await logger.onUnload();
    const buffer = (logger as unknown as { buffer: string[][] }).buffer;
    if (kept) {
      assert.deepEqual(buffer, [['stored row']], `${age / DAY} days`);
    } else {
      assert.deepEqual(buffer, []);
      assert.equal(JSON.stringify(stored).includes('stored row'), false, 'the rows leave storage too');
      assert.match(warns.join('\n'), /deleted 1 undelivered row\(s\) stored more than 30 days ago/);
    }
  }
});

test('a buffer stored before rows carried a date is kept, and its age starts now', async () => {
  for (const legacy of [[['stored row']], { target: targetFor('SAME'), rows: [['stored row']] }]) {
    const stored: Record<string, unknown> = { buffer: legacy };
    const logger = new GSheetsLogger();
    const before = Date.now();
    await enable(logger, storedCtx(stored));
    await logger.onUnload();
    assert.deepEqual((logger as unknown as { buffer: string[][] }).buffer, [['stored row']]);
    const [kept] = storedRuns(stored);
    assert.ok(kept.savedAt >= before, JSON.stringify(stored));
  }

  // The same for rows of another destination, which stay where they are.
  const stored: Record<string, unknown> = { buffer: { target: targetFor('OTHER'), rows: [['stored row']] } };
  const logger = new GSheetsLogger();
  const before = Date.now();
  await enable(logger, storedCtx(stored));
  await logger.onUnload();
  assert.deepEqual(inside(logger).buffer, []);
  assert.ok((stored.buffer as StoredRun).savedAt >= before, JSON.stringify(stored));
});

test('parked rows older than 30 days are deleted on enable; parked rows without a date are dated and kept', async () => {
  const expired: Record<string, unknown> = { 'buffer:undelivered': { parkedAt: Date.now() - 31 * DAY, rows: [['parked']] } };
  const warns: string[] = [];
  const first = new GSheetsLogger();
  await first.onEnable(storedCtx(expired, warns) as never);
  await first.onUnload();
  assert.equal(expired['buffer:undelivered'], undefined);
  assert.match(warns.join('\n'), /deleted 1 parked row\(s\) stored more than 30 days ago/);

  const legacy: Record<string, unknown> = { 'buffer:undelivered': [['parked']] };
  const second = new GSheetsLogger();
  const before = Date.now();
  await second.onEnable(storedCtx(legacy) as never);
  await second.onUnload();
  const parked = legacy['buffer:undelivered'] as { parkedAt: number; rows: unknown[] };
  assert.deepEqual(decodeRows(parked.rows), [['parked']]);
  assert.ok(parked.parkedAt >= before);
});

test('parked rows that pass 30 days while the plugin runs are deleted within the hour', async (t) => {
  const stored: Record<string, unknown> = {
    'buffer:undelivered': { parkedAt: Date.now() - 30 * DAY + 30 * 60_000, rows: [['parked']] },
  };
  const warns: string[] = [];
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  const logger = new GSheetsLogger();
  await logger.onEnable(storedCtx(stored, warns) as never);
  assert.ok(stored['buffer:undelivered'], 'inside 30 days at enable');
  t.mock.timers.tick(60 * 60 * 1000);
  for (let i = 0; i < 10; i++) await new Promise((res) => setImmediate(res));
  assert.equal(stored['buffer:undelivered'], undefined);
  assert.match(warns.join('\n'), /deleted 1 parked row\(s\) stored more than 30 days ago/);
  await logger.onUnload();
});

function countNodes(value: unknown): number {
  if (value === null || typeof value !== 'object') return 1;
  if (Array.isArray(value)) return 1 + value.reduce((sum: number, item) => sum + countNodes(item), 0);
  return 1 + Object.values(value).reduce((sum: number, item) => sum + countNodes(item), 0);
}

function cappedCtx(stored: Record<string, unknown>, maxNodes = 50_000, warns: string[] = [], errors: string[] = []) {
  const ctx = storedCtx(stored, warns, errors);
  const { set } = ctx.storage;
  ctx.storage.set = async (key, value) => {
    if (countNodes(value) > maxNodes) {
      throw new Error(`capability arguments rejected: expanded node count exceeds ${maxNodes}`);
    }
    return set(key, value);
  };
  return ctx;
}

const make14ColRow = (i: number): string[] => [
  '2026-12-17T00:00:00.000Z',
  'default',
  'message:received',
  'in',
  `1234567890-${i}@c.us`,
  `1234567890-${i}@c.us`,
  'me@c.us',
  `Sender ${i}`,
  'false',
  'text',
  `Message body ${i}`,
  `MSG-${i}`,
  '',
  '',
];

test('a 5,000-row buffer persists at disable under a 50,000-node storage cap and restores identically', async () => {
  const stored: Record<string, unknown> = {};
  const errors: string[] = [];
  const rows = Array.from({ length: 5_000 }, (_, i) => make14ColRow(i));

  const first = new GSheetsLogger();
  await enable(first, cappedCtx(stored, 50_000, [], errors));
  const harness = first as unknown as { client: unknown; buffer: string[][] };
  harness.client = { appendRows: async () => { throw new Error('sheets down'); } };
  harness.buffer = rows.map((r) => [...r]);
  await first.onDisable();

  assert.deepEqual(
    errors.filter((e) => !e.includes('flush failed')),
    [],
    `unexpected disable error: ${JSON.stringify(errors)}`,
  );
  assert.equal(storedRuns(stored).length, 1, 'buffer must be persisted under 50,000-node cap');

  const second = new GSheetsLogger();
  await enable(second, cappedCtx(stored, 50_000));
  await second.onUnload();
  assert.deepEqual((second as unknown as { buffer: string[][] }).buffer, rows);

  // 0.3.13 to 0.3.27 stored the cells themselves, which only an older OpenWA took.
  const legacy: Record<string, unknown> = { buffer: { target: targetFor('SAME'), rows, savedAt: Date.now() } };
  const third = new GSheetsLogger();
  await enable(third, cappedCtx(legacy, 50_000));
  await third.onUnload();
  assert.deepEqual(inside(third).buffer, rows);
});

test('checkParked rewrites a 5,000-row legacy bare buffer:undelivered array under a 50,000-node storage cap', async () => {
  const rows = Array.from({ length: 5_000 }, (_, i) => make14ColRow(i));
  const stored: Record<string, unknown> = { 'buffer:undelivered': rows.map((r) => [...r]) };

  const logger = new GSheetsLogger();
  await logger.onEnable(cappedCtx(stored, 50_000) as never);
  await logger.onUnload();

  const parked = stored['buffer:undelivered'] as { parkedAt?: number; rows?: unknown[] } | undefined;
  assert.equal(typeof parked?.parkedAt, 'number');
  assert.deepEqual(decodeRows(parked?.rows), rows);
});

test('restore accepts bare string[][], object string[][], object string[], and mixed arrays with malformed count', async () => {
  const r1 = make14ColRow(1);
  const r2 = make14ColRow(2);

  const shapes: Array<{ stored: unknown; expected: string[][] }> = [
    { stored: [r1, r2], expected: [r1, r2] },
    { stored: { target: targetFor('SAME'), rows: [r1, r2], savedAt: Date.now() }, expected: [r1, r2] },
    {
      stored: { target: targetFor('SAME'), rows: [JSON.stringify(r1), JSON.stringify(r2)], savedAt: Date.now() },
      expected: [r1, r2],
    },
  ];

  for (const { stored, expected } of shapes) {
    const warns: string[] = [];
    const logger = new GSheetsLogger();
    await enable(logger, storedCtx({ buffer: stored }, warns));
    await logger.onUnload();
    assert.deepEqual((logger as unknown as { buffer: string[][] }).buffer, expected);
    assert.deepEqual(warns, []);
  }

  const warns: string[] = [];
  const mixed = {
    target: targetFor('SAME'),
    rows: [JSON.stringify(r1), r2, 'not-json', '{"a":1}', '[123]', null, [42]],
    savedAt: Date.now(),
  };
  const logger = new GSheetsLogger();
  await enable(logger, storedCtx({ buffer: mixed }, warns));
  await logger.onUnload();
  assert.deepEqual((logger as unknown as { buffer: string[][] }).buffer, [r1, r2]);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /5 malformed/);
});

test("keeps the first destination change's parked rows through a second change", async () => {
  const stored: Record<string, unknown> = {};
  const ctx = cappedCtx(stored);
  const configFor = (spreadsheetId: string) => ({ spreadsheetId, serviceAccountJson: validSa });
  ctx.config = configFor('T1');

  const r1 = [make14ColRow(1), make14ColRow(2)];
  const r2 = [make14ColRow(3), make14ColRow(4)];

  const logger = new GSheetsLogger();
  await enable(logger, ctx);
  const harness = inside(logger);
  const down = { appendRows: async () => { throw new Error('sheets down'); } };
  harness.client = down;
  harness.buffer = r1.map((r) => [...r]);

  // First destination change T1 -> T2 parks R1.
  await logger.onConfigChange(ctx as never, configFor('T2'));
  assert.deepEqual(harness.buffer, []);

  // Buffer R2 under T2 (Sheets still down), then change T2 -> T3.
  harness.client = down;
  harness.buffer = r2.map((r) => [...r]);
  await logger.onConfigChange(ctx as never, configFor('T3'));
  assert.deepEqual(harness.buffer, []);
  await harness.configChanges;

  const parked = storedRuns(stored);
  assert.ok(parked.every(({ rows }) => rows.every((row) => typeof row === 'string')), 'parked rows must be stored as JSON strings');
  assert.deepEqual(parked.map(({ rows }) => decodeRows(rows)), [r1, r2]);

  // A sheet that is configured again gets its own rows, and only those.
  harness.client = down;
  await logger.onConfigChange(ctx as never, configFor('T1'));
  await logger.onUnload();
  assert.deepEqual(harness.buffer, r1);
});

test('a legacy target-mismatched buffer without savedAt is never re-stamped to the new target when parking fails', async (t) => {
  const stored: Record<string, unknown> = {
    buffer: { target: 'old-target-hash', rows: [['secret row for old sheet']] },
  };
  const ctx = storedCtx(stored);
  const { set } = ctx.storage;
  ctx.storage.set = async () => { throw new Error('quota exceeded'); };
  const first = new GSheetsLogger();
  await assert.rejects(first.onEnable(ctx as never), /quota exceeded/);
  assert.equal((stored.buffer as { target?: string }).target, 'old-target-hash');

  ctx.storage.set = set;
  const second = new GSheetsLogger();
  await enable(second, ctx);
  await nextLook(t, second, ctx);
  assert.deepEqual((second as unknown as { buffer: string[][] }).buffer, []);
  const kept = stored.buffer as StoredRun;
  assert.equal(kept.target, 'old-target-hash');
  assert.deepEqual(decodeRows(kept.rows), [['secret row for old sheet']]);
  await Promise.all([first.onUnload(), second.onUnload()]);
});

test('onConfigChange clears lastFlushError when spreadsheetId or sheetTab changes', async () => {
  const ctx = storedCtx({});
  ctx.config = { spreadsheetId: 'SHEET-1', sheetTab: 'WrongTab', serviceAccountJson: validSa };
  const logger = new GSheetsLogger();
  await logger.onEnable(ctx as never);
  (logger as unknown as { lastFlushError: string | null }).lastFlushError = 'Sheets 400: Unable to parse range';
  assert.equal((await logger.healthCheck()).healthy, false);

  await logger.onConfigChange(ctx as never, { ...ctx.config, sheetTab: 'Logs' });
  assert.equal((await logger.healthCheck()).healthy, true);

  // So does a new key of the same account, which may be what the old failure was about.
  (logger as unknown as { lastFlushError: string | null }).lastFlushError = 'Token request failed: 400 invalid_grant';
  const newKey = JSON.stringify({ ...sa, private_key: 'KEY2' });
  await logger.onConfigChange(ctx as never, { ...ctx.config, sheetTab: 'Logs', serviceAccountJson: newKey });
  assert.equal((await logger.healthCheck()).healthy, true);
  await logger.onUnload();
});

// ---- a stop that is cut short, a sheet that is replaced, an answer that does not come ----

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

test('a stop that is cut short while Google does not answer leaves every row to the next run', async (t) => {
  const stored: Record<string, unknown> = {};
  const first = new GSheetsLogger();
  await enable(first, storedCtx(stored));
  inside(first).client = { appendRows: () => new Promise<void>(() => {}) };
  inside(first).buffer = [['on its way'], ['on its way too']];
  void inside(first).flush();
  inside(first).buffer.push(['came in later']);
  void first.onDisable(); // OpenWA waits ten seconds for all plugins together, and then exits
  await turn();
  inside(first).enqueue(messageHook('came in during the stop'));
  await turn();

  const second = new GSheetsLogger();
  const ctx = storedCtx(stored);
  await enable(second, ctx);
  await nextLook(t, second, ctx); // nobody has touched them since
  assert.deepEqual(
    inside(second).buffer.map((row) => row[10] ?? row[0]),
    ['on its way', 'on its way too', 'came in later', 'came in during the stop'],
  );
  await Promise.all([first.onUnload(), second.onUnload()]);
});

test('rows that waited while a key was refused go out with the new key of the account, also after a restart', async () => {
  const stored: Record<string, unknown> = {};
  const ctx = storedCtx(stored);
  const first = new GSheetsLogger();
  await enable(first, ctx);
  inside(first).client = { appendRows: async () => { throw new Error('Token request failed: 400 invalid_grant'); } };
  inside(first).buffer = [['row-1'], ['row-2']];
  await first.onDisable();

  ctx.config.serviceAccountJson = JSON.stringify({ ...sa, private_key: 'KEY2' });
  const second = new GSheetsLogger();
  await enable(second, ctx);
  await second.onUnload();
  assert.deepEqual(inside(second).buffer, [['row-1'], ['row-2']]);
});

test('a sheet that is being left gets every row that was waiting for it, and none that comes in later', async () => {
  const stored: Record<string, unknown> = {};
  const ctx = storedCtx(stored);
  const logger = new GSheetsLogger();
  await enable(logger, ctx);
  const rows = Array.from({ length: 1_200 }, (_, i) => [`old ${i}`]);
  const oldSheet: string[][] = [];
  let answer = (): void => {};
  const gate = new Promise<void>((resolve) => { answer = resolve; });
  inside(logger).client = { appendRows: async (chunk: string[][]) => { await gate; oldSheet.push(...chunk); } };
  inside(logger).buffer = [...rows];
  const oldTarget = inside(logger).target;
  const written = recordWrites(ctx);

  void inside(logger).flush(); // takes the first 500
  const change = logger.onConfigChange(ctx as never, { ...ctx.config, spreadsheetId: 'NEW-SHEET' });
  await turn();
  inside(logger).enqueue(messageHook('for the new sheet'));
  answer();
  await change;
  await logger.onUnload();

  assert.deepEqual(oldSheet, rows);
  assert.equal(inside(logger).buffer.length, 1);
  assert.ok(inside(logger).buffer[0].includes('for the new sheet'));
  // Nor may it wait in the storage for the old sheet, which would get it when it is configured again.
  const forOld = written.filter(({ target }) => target === oldTarget);
  assert.ok(forOld.length > 0);
  assert.ok(!JSON.stringify(forOld).includes('for the new sheet'));
  assert.ok(storedRuns(stored).every(({ target }) => target !== oldTarget), 'nothing is left for the old sheet');
});

test('a row belongs to the sheet that was configured when it came in, also when the change has to wait', async () => {
  const stored: Record<string, unknown> = {};
  const down = { appendRows: async () => { throw new Error('unavailable'); } };
  const ctx = storedCtx(stored);
  const first = new GSheetsLogger();
  await enable(first, ctx);
  inside(first).client = down;
  inside(first).buffer = [['of the last run']];
  await first.onDisable();

  const second = new GSheetsLogger();
  await second.onEnable(ctx as never); // still at work on the rows of the last run
  const oldTarget = inside(second).target;
  const written = recordWrites(ctx);
  const oldSheet: string[][] = [];
  inside(second).client = { appendRows: async (rows: string[][]) => void oldSheet.push(...rows) };
  inside(second).enqueue(messageHook('for the old sheet'));
  const change = second.onConfigChange(ctx as never, { ...ctx.config, spreadsheetId: 'NEW-SHEET' });
  inside(second).enqueue(messageHook('for the new sheet'));
  await change;
  assert.deepEqual(oldSheet.map((row) => row[10] ?? row[0]), ['of the last run', 'for the old sheet']);
  assert.deepEqual(inside(second).buffer.map((row) => row[10]), ['for the new sheet']);
  const forOld = JSON.stringify(written.filter(({ target }) => target === oldTarget));
  assert.ok(forOld.includes('for the old sheet') && !forOld.includes('for the new sheet'), forOld);
  // It has waited unstored so far. A stop that follows may be cut short.
  await turn();
  await second.onUnload();
  const [left, ...more] = storedRuns(stored);
  assert.equal(more.length, 0);
  assert.equal(left.target, inside(second).target);
  assert.deepEqual(decodeRows(left.rows).map((row) => row[10]), ['for the new sheet']);
});

test('rows that come in while the previous sheet is slow are stored for the new one', async (t) => {
  const stored: Record<string, unknown> = {};
  const ctx = storedCtx(stored);
  const first = new GSheetsLogger();
  await enable(first, ctx);
  inside(first).client = { appendRows: () => new Promise<void>(() => {}) };
  inside(first).enqueue(messageHook('for the old sheet'));
  void first.onConfigChange(ctx as never, { ...ctx.config, spreadsheetId: 'NEW-SHEET' });
  await turn();
  inside(first).enqueue(messageHook('for the new sheet'));
  void first.onConfigChange(ctx as never, { ...ctx.config, spreadsheetId: 'NEWEST-SHEET' });
  inside(first).enqueue(messageHook('for the newest sheet'));
  await inside(first).persist(); // what the timer does once a minute, and a stop at once

  for (const [spreadsheetId, row] of [['SAME', 'for the old sheet'], ['NEW-SHEET', 'for the new sheet'], ['NEWEST-SHEET', 'for the newest sheet']]) {
    const next = new GSheetsLogger();
    const its = storedCtx(structuredClone(stored));
    its.config.spreadsheetId = spreadsheetId;
    await enable(next, its);
    await nextLook(t, next, its);
    assert.deepEqual(inside(next).buffer.map((each) => each[10]), [row]);
    await next.onUnload();
    t.mock.restoreAll();
  }
  await Promise.race([first.onUnload(), turn()]);
});

test('rows stored for a change of sheet are stored once when it is in use, or has failed, or the plugin stops', async () => {
  const down = { appendRows: async () => { throw new Error('unavailable'); } };
  const cases = [
    [{ spreadsheetId: 'NEW-SHEET' }, false],
    [{ sheetTab: 'Other' }, false], // the same destination
    [{ spreadsheetId: 'NEW-SHEET' }, true], // which leaves the old one in use
  ] as const;
  for (const [change, storageFails, stops] of cases.flatMap((c) => [[...c, false], [...c, true]] as const)) {
    const stored: Record<string, unknown> = {};
    const ctx = storedCtx(stored);
    const logger = new GSheetsLogger();
    await enable(logger, ctx);
    let answer = (): void => {};
    const gate = new Promise<void>((resolve) => { answer = resolve; });
    inside(logger).client = { appendRows: async () => { await gate; return down.appendRows(); } };
    inside(logger).enqueue(messageHook('before'));
    const changed = logger.onConfigChange(ctx as never, { ...ctx.config, ...change });
    await turn();
    inside(logger).enqueue(messageHook('after'));
    await inside(logger).persist();
    assert.equal(storedRuns(stored).length, 2);
    const stopped = stops && logger.onDisable();
    await turn();
    const { set } = ctx.storage;
    if (storageFails) ctx.storage.set = async (key, value) => { ctx.storage.set = set; throw new Error(`disk full: ${key} ${typeof value}`); };
    answer();
    if (storageFails) await assert.rejects(changed, /disk full/);
    else await changed;
    await inside(logger).configChanges;
    await stopped;
    if (!stops) await inside(logger).takeOver(ctx);
    await logger.onUnload();
    const rows = storedRuns(stored).flatMap((run) => decodeRows(run.rows).map((row) => row[10]));
    assert.deepEqual(rows.sort(), ['after', 'before'], JSON.stringify(change));
    const own = storedRuns(stored).filter((run) => run.target === inside(logger).target);
    assert.equal(own.length, 1, 'one key for the destination in use');
    assert.deepEqual(decodeRows(own[0].rows).map((row) => row[10]), inside(logger).buffer.map((row) => row[10]));
  }
});

test('rows stored for a change that is still to come are not taken for those of another run', async () => {
  const stored: Record<string, unknown> = {};
  const warns: string[] = [];
  const ctx = storedCtx(stored, warns);
  const logger = new GSheetsLogger();
  await enable(logger, ctx);
  let read = (): void => {};
  const { list } = ctx.storage;
  ctx.storage.list = async (prefix) => { await new Promise<void>((resolve) => { read = resolve; }); return list(prefix); };
  inside(logger).configChanges = inside(logger).takeOver(ctx); // the regular look, which the change waits for
  const changed = logger.onConfigChange(ctx as never, { ...ctx.config, spreadsheetId: 'NEW-SHEET' });
  inside(logger).enqueue(messageHook('hello'));
  await inside(logger).persist();
  assert.equal(storedRuns(stored).length, 1);
  ctx.storage.list = list;
  read();
  await changed;
  await logger.onDisable();
  assert.deepEqual(warns, []);
});

// The plugin with its real client, and Google behind OpenWA's fetch. `append` answers the appends.
async function withGoogle(stored: Record<string, unknown>, append: () => Promise<{ ok: boolean; status: number; body: string }>) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const ctx = storedCtx(stored);
  ctx.config.serviceAccountJson = JSON.stringify({ ...sa, private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
  ctx.net.fetch = async (url?: string) =>
    url?.startsWith('https://oauth2.')
      ? { ok: true, status: 200, body: JSON.stringify({ access_token: 'token', expires_in: 3600 }) }
      : append();
  const logger = new GSheetsLogger();
  await enable(logger, ctx);
  return logger;
}

test('an append without an answer is tried again after a minute, then ever later, a refused one with the next tick', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let seconds = 0;
  const appends: number[] = [];
  let refused = false;
  const logger = await withGoogle({}, async () => {
    appends.push(seconds);
    if (refused) return { ok: false, status: 403, body: 'PERMISSION_DENIED' };
    throw new Error('The operation was aborted due to timeout');
  });
  inside(logger).enqueue(messageHook('hello'));
  const runTo = async (end: number) => {
    while (seconds < end) {
      seconds += 5;
      t.mock.timers.tick(5_000);
      await turn();
    }
  };
  await runTo(2_200);
  const gaps = appends.slice(1).map((at, i) => at - appends[i]);
  assert.deepEqual(gaps, [65, 125, 245, 485, 605, 605]);

  refused = true;
  await runTo(appends.at(-1)! + 605);
  const from = appends.length;
  await runTo(seconds + 15);
  assert.equal(appends.length - from, 3);
  await logger.onUnload();
});

test('the last flush of a stop does not repeat an append that got no answer either', async () => {
  const stored: Record<string, unknown> = {};
  let appends = 0;
  const logger = await withGoogle(stored, async () => { appends++; return { ok: false, status: 504, body: 'Gateway Timeout' }; });
  inside(logger).enqueue(messageHook('hello'));
  await inside(logger).flush();
  await logger.onDisable();
  assert.equal(appends, 1);
  const [left] = storedRuns(stored);
  assert.ok(decodeRows(left.rows)[0].includes('hello'), 'the next run tries again');
});

// ---- several runs on one storage ----

interface Sheet { rows: string[]; down: boolean }

async function startNode(stored: Record<string, unknown>, sheet: Sheet, ctx = storedCtx(stored)): Promise<GSheetsLogger> {
  const node = new GSheetsLogger();
  await enable(node, ctx);
  inside(node).client = {
    appendRows: async (rows: string[][]) => {
      if (sheet.down) throw new Error('Append failed: 503 The service is currently unavailable.');
      sheet.rows.push(...rows.map(([text]) => text));
    },
  };
  return node;
}

test('a node leaves the rows alone that another one has stored when it stopped', async () => {
  const stored: Record<string, unknown> = {};
  const sheet: Sheet = { rows: [], down: true };
  const a = await startNode(stored, sheet);
  const b = await startNode(stored, sheet);
  inside(a).buffer = [['a1'], ['a2'], ['a3']];
  await a.onDisable(); // stopped for an update while Google is down
  sheet.down = false;
  inside(b).buffer = [['b1']];
  await inside(b).flush();

  const again = await startNode(stored, sheet);
  await Promise.all([again.onDisable(), b.onDisable()]);
  assert.deepEqual(sheet.rows.sort(), ['a1', 'a2', 'a3', 'b1']);
  assert.deepEqual(Object.keys(stored), []);
});

test('two nodes that stop and start together during an outage send every row once', async () => {
  const stored: Record<string, unknown> = {};
  const sheet: Sheet = { rows: [], down: true };
  const nodes = await Promise.all([startNode(stored, sheet), startNode(stored, sheet)]);
  inside(nodes[0]).buffer = [['a1'], ['a2']];
  inside(nodes[1]).buffer = [['b1'], ['b2']];
  await Promise.all(nodes.map((node) => node.onDisable()));
  const again = await Promise.all([startNode(stored, sheet), startNode(stored, sheet)]);
  sheet.down = false;
  await Promise.all(again.map((node) => node.onDisable()));
  // What both reached for at the same moment is left to one of them, at the latest at the next start.
  await (await startNode(stored, sheet)).onDisable();
  assert.deepEqual(sheet.rows.sort(), ['a1', 'a2', 'b1', 'b2']);
  assert.deepEqual(Object.keys(stored), []);
});

test('a node that starts leaves alone what another one is still sending', async () => {
  const stored: Record<string, unknown> = {};
  const sheet: Sheet = { rows: [], down: false };
  const a = await startNode(stored, sheet);
  const { appendRows } = inside(a).client as { appendRows(rows: string[][]): Promise<void> };
  let more = [['a2'], ['a3']];
  inside(a).client = {
    appendRows: async (rows: string[][]) => {
      inside(a).buffer.push(...more); // they come in during the append, and are stored after it
      more = [];
      await appendRows(rows);
    },
  };
  inside(a).buffer = [['a1']];
  await inside(a).flush();
  const b = await startNode(stored, sheet);
  await Promise.all([a.onDisable(), b.onDisable()]);
  assert.deepEqual(sheet.rows.sort(), ['a1', 'a2', 'a3']);
});

test('a node that starts leaves alone what another one sends last before it stops', async () => {
  const stored: Record<string, unknown> = {};
  const sheet: Sheet = { rows: [], down: false };
  const a = await startNode(stored, sheet);
  const { appendRows } = inside(a).client as { appendRows(rows: string[][]): Promise<void> };
  let answer = (): void => {};
  const gate = new Promise<void>((resolve) => { answer = resolve; });
  inside(a).client = { appendRows: async (rows: string[][]) => { await gate; await appendRows(rows); } };
  inside(a).buffer = Array.from({ length: 520 }, (_, i) => [`a${i}`]);
  const stop = a.onDisable();
  await turn();
  const b = await startNode(stored, sheet);
  answer();
  await stop;
  inside(a).enqueue(messageHook('comes in last')); // stored as well, but it must not start another append
  await turn();
  assert.equal(sheet.rows.length, 500);
  await inside(b).takeOver(storedCtx(stored));
  await b.onDisable();
  assert.equal(sheet.rows.length, 521);
  assert.equal(new Set(sheet.rows).size, 521);
});

test('rows of a run that crashed are taken over within minutes, those of a run at work never', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  t.mock.method(performance, 'now', () => Date.now());
  const stored: Record<string, unknown> = {};
  const sheet: Sheet = { rows: [], down: true };
  const nodes: GSheetsLogger[] = [];
  const minutes = async (count: number) => {
    for (let i = 0; i < count; i++) {
      t.mock.timers.tick(60_000);
      await turn();
      for (const node of nodes) await inside(node).configChanges;
    }
  };
  const a = await startNode(stored, sheet);
  const b = await startNode(stored, sheet);
  nodes.push(a, b);
  inside(a).buffer = [['a1'], ['a2']];
  await minutes(10);
  // Looks can follow each other closely, for example around a configuration change.
  const ctx = storedCtx(stored);
  await b.onConfigChange(ctx as never, { ...ctx.config, flushIntervalSec: 6 });
  await inside(b).configChanges;
  await inside(b).takeOver(ctx);
  assert.deepEqual(inside(b).buffer, [], 'a is still at work');

  await a.onUnload(); // gone without onDisable, as after a kill
  await minutes(7);
  assert.deepEqual(inside(b).buffer, [['a1'], ['a2']]);

  // The same for a node that is alone and comes back.
  await b.onUnload();
  const c = await startNode(stored, sheet);
  nodes.push(c);
  assert.deepEqual(inside(c).buffer, []);
  await minutes(3);
  assert.deepEqual(inside(c).buffer, [['a1'], ['a2']]);
  await c.onUnload();
});

test('the rows of the last run go to the sheet before new ones', async () => {
  const stored: Record<string, unknown> = {};
  const sheet: Sheet = { rows: [], down: true };
  const first = await startNode(stored, sheet);
  inside(first).buffer = [['old 1'], ['old 2']];
  await first.onDisable();

  sheet.down = false;
  const second = new GSheetsLogger();
  const ctx = storedCtx(stored);
  ctx.config.flushBatchSize = 1;
  inside(second).claimMs = 5;
  await second.onEnable(ctx as never);
  inside(second).client = { appendRows: async (rows: string[][]) => void sheet.rows.push(...rows.map((row) => row[10] ?? row[0])) };
  inside(second).enqueue(messageHook('new 1'));
  await inside(second).configChanges;
  inside(second).enqueue(messageHook('new 2'));
  await second.onDisable();
  assert.deepEqual(sheet.rows, ['old 1', 'old 2', 'new 1', 'new 2']);
});

for (const [name, unreadable] of [
  ['null', async (): Promise<unknown> => null], // up to OpenWA 0.41.3
  ['an error', async (): Promise<unknown> => { throw new Error('EIO: i/o error, read'); }], // from OpenWA 0.41.4
] as const) {
  test(`stored rows that cannot be read (${name}) are kept, and stop nothing else`, async (t) => {
    const stored: Record<string, unknown> = {
      buffer: { target: targetFor('SAME'), rows: [['from the version before']], savedAt: Date.now() },
    };
    const sheet: Sheet = { rows: [], down: true };
    const first = await startNode({}, sheet);
    const target = inside(first).target;
    await first.onUnload();
    stored['buffer:run:1'] = { target, rows: [['of run 1']], savedAt: Date.now(), released: true };
    stored['buffer:run:2'] = { target, rows: [['of run 2']], savedAt: Date.now(), released: true };

    const ctx = storedCtx(stored);
    const { get } = ctx.storage;
    ctx.storage.get = async (key) => (key === 'buffer:run:2' ? get(key) : unreadable());
    const node = await startNode(stored, sheet, ctx);
    assert.deepEqual(inside(node).buffer, [['of run 2']]);
    await inside(node).persist();

    ctx.storage.get = get;
    await nextLook(t, node, ctx);
    await nextLook(t, node, ctx);
    await node.onUnload();
    assert.deepEqual(inside(node).buffer.flat().sort(), ['from the version before', 'of run 1', 'of run 2']);
    assert.equal(Object.keys(stored).length, 1);
  });
}

test('rows of another run wait in the storage while the buffer has no room for them', async () => {
  const stored: Record<string, unknown> = {};
  const sheet: Sheet = { rows: [], down: true };
  const first = await startNode(stored, sheet);
  const second = await startNode(stored, sheet);
  inside(first).buffer = Array.from({ length: 3_000 }, (_, i) => [`first ${i}`]);
  inside(second).buffer = Array.from({ length: 3_000 }, (_, i) => [`second ${i}`]);
  await first.onDisable();
  const ctx = storedCtx(stored);
  await inside(second).takeOver(ctx);
  assert.equal(inside(second).buffer.length, 3_000);

  sheet.down = false;
  while (inside(second).buffer.length > 2_000) await inside(second).flush();
  await inside(second).takeOver(ctx);
  assert.equal(inside(second).buffer.length, 5_000);
  while (inside(second).buffer.length > 0) await inside(second).flush();
  await second.onUnload();
  assert.equal(new Set(sheet.rows).size, 6_000);
  assert.equal(sheet.rows.length, 6_000);
  assert.deepEqual(Object.keys(stored), []);
});

test('rows are not taken over twice when their old key cannot be deleted', async () => {
  const stored: Record<string, unknown> = {};
  const sheet: Sheet = { rows: [], down: true };
  const first = await startNode(stored, sheet);
  inside(first).buffer = [['a1']];
  await first.onDisable();
  const [oldKey] = Object.keys(stored);

  const ctx = storedCtx(stored);
  const { delete: remove } = ctx.storage;
  ctx.storage.delete = async () => { throw new Error('EBUSY: resource busy or locked, unlink'); };
  const second = await startNode(stored, sheet, ctx);
  assert.ok(stored[oldKey], 'the old key is still there');
  await inside(second).takeOver(ctx);
  assert.deepEqual(inside(second).buffer, [['a1']]);
  ctx.storage.delete = remove;
  await inside(second).takeOver(ctx);
  assert.equal(stored[oldKey], undefined);
  await second.onUnload();
});
