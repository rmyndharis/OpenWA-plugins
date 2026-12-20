import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import GSheetsLogger, { parseConfig, flushBuffer, decodeRows } from './index.ts';

const validSa = JSON.stringify({ client_email: 'a@b.iam.gserviceaccount.com', private_key: 'KEY' });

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
  const harness = logger as unknown as { client: unknown; ctx: unknown; buffer: string[][] };
  harness.client = { appendRows: async (rows: string[][]): Promise<void> => { sentToOld.push(...rows); } };
  harness.ctx = { storage: { set: async (): Promise<void> => {} }, logger: { error: (): void => {}, warn: (): void => {} } };
  harness.buffer = [['old-row']];

  const newConfig = {
    serviceAccountJson: JSON.stringify({ client_email: 'a@b.iam.gserviceaccount.com', private_key: 'KEY' }),
    spreadsheetId: 'NEW_SHEET',
  };
  const fakeCtx = {
    config: newConfig,
    net: { fetch: async () => ({ ok: true, status: 200, body: '{}' }) },
  };
  await logger.onConfigChange(fakeCtx as unknown as never, newConfig);
  await logger.onUnload(); // stop the interval started by onConfigChange

  assert.deepEqual(sentToOld, [['old-row']]); // buffered row went to the OLD client
  assert.equal(harness.buffer.length, 0);     // buffer drained before the swap
});

// Observer band (PLUGIN-STANDARD.md "Co-installation"): must run before any responder, or a claiming
// responder (chat-flow, group-translate) silently ends the chain before the logger ever sees the message.
test('logs at observer priority so a responder claim can never starve it', async () => {
  const registered: Array<{ event: string; priority?: number }> = [];
  const fakeCtx = {
    config: { spreadsheetId: 'sid', serviceAccountJson: validSa },
    net: { fetch: async () => ({ ok: true, status: 200, body: '{}' }) },
    storage: { get: async () => null, set: async () => {} },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    registerHook: (event: string, _h: unknown, priority?: number) => void registered.push({ event, priority }),
  };
  const logger = new GSheetsLogger();
  await logger.onEnable(fakeCtx as unknown as never);
  await logger.onUnload(); // stop the flush interval started by onEnable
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

const enableCtx = (stored: unknown, warns: string[] = []): unknown => ({
  config: { spreadsheetId: 'sid', serviceAccountJson: validSa },
  net: { fetch: async () => ({ ok: true, status: 200, body: '{}' }) },
  storage: { get: async () => stored, set: async () => {} },
  logger: { log: (): void => {}, warn: (m: string): void => void warns.push(m), error: (): void => {} },
  registerHook: (): void => {},
});

test('a legacy buffer migration must persist before hooks become active', async () => {
  let registered = 0;
  const ctx = enableCtx([['retained row']]) as { storage: unknown; registerHook: () => void };
  ctx.storage = { get: async () => [['retained row']], set: async () => { throw new Error('quota exceeded'); } };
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
  await logger.onEnable(enableCtx([['ok', 'row'], null, 42, [{}], ['also', 'fine']]) as never);
  await logger.onUnload();
  assert.deepEqual((logger as unknown as { buffer: string[][] }).buffer, [['ok', 'row'], ['also', 'fine']]);
});

test('a restored buffer is capped on load, not only when the next message arrives', async () => {
  // Without this the plugin can come back up holding far more than the cap allows and stay that way
  // until traffic resumes — exactly when the host is least able to absorb it.
  const stored = Array.from({ length: 500 }, () => ['x'.repeat(50_000)]);
  const logger = new GSheetsLogger();
  await logger.onEnable(enableCtx(stored) as never);
  await logger.onUnload();
  const buffer = (logger as unknown as { buffer: string[][] }).buffer;
  const chars = buffer.reduce((n, row) => n + row.reduce((m, cell) => m + cell.length, 0), 0);
  assert.ok(chars <= 8_000_000, `restored buffer holds ${chars} characters`);
});

test('restoring a buffer reports what it dropped instead of losing rows silently', async () => {
  // This plugin exists to produce a complete audit trail, so discarding rows without a word is the
  // worst shape the loss can take — the operator has no way to know the sheet has a hole in it.
  const warns: string[] = [];
  const stored = [...Array.from({ length: 400 }, () => ['x'.repeat(50_000)]), 'garbage', null];
  const logger = new GSheetsLogger();
  await logger.onEnable(enableCtx(stored, warns) as never);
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
  const harness = logger as unknown as { client: unknown; ctx: unknown; buffer: string[][] };
  harness.client = { appendRows: async (): Promise<void> => { throw new Error('sheets unreachable'); } };
  harness.ctx = {
    storage: { get: async (k: string) => stored[k] ?? null, set: async (k: string, v: unknown) => void (stored[k] = v) },
    logger: { warn: (m: string): void => void warns.push(m), error: (): void => {}, log: (): void => {} },
  };
  harness.buffer = [['old-row-1'], ['old-row-2']];

  await logger.onConfigChange(
    {
      config: { spreadsheetId: 'NEW-SHEET', serviceAccountJson: validSa },
      net: { fetch: async () => ({ ok: true, status: 200, body: '{}' }) },
      storage: { get: async (k: string) => stored[k] ?? null, set: async (k: string, v: unknown) => void (stored[k] = v) },
      logger: { warn: (m: string): void => void warns.push(m), error: (): void => {}, log: (): void => {} },
    } as never,
    { spreadsheetId: 'NEW-SHEET', serviceAccountJson: validSa },
  );
  await logger.onUnload();

  assert.deepEqual(harness.buffer, [], 'undelivered rows must not remain queued against the new sheet');
  assert.ok(warns.some((w) => /2 row/.test(w)), `the operator must be told, got ${JSON.stringify(warns)}`);
  const parked = Object.entries(stored).find(([k]) => k.includes('undelivered'));
  assert.ok(parked, `the rows must be kept somewhere, stored keys: ${Object.keys(stored)}`);
  assert.deepEqual(decodeRows((parked?.[1] as { rows: unknown }).rows), [['old-row-1'], ['old-row-2']]);
});

test('a config change that keeps the same sheet and credentials retains the rows for the timer', async () => {
  // The paired guard for the test above. The host fires config-change on EVERY config write with no
  // dirty check, so parking on "the buffer is non-empty" alone threw the backlog away when the
  // operator only touched the flush interval. Nothing ever reads the parked key back, so those rows
  // were gone for good, during precisely the Sheets outage the README promises they survive.
  const logger = new GSheetsLogger();
  const stored: Record<string, unknown> = {};
  const warns: string[] = [];
  const harness = logger as unknown as { client: unknown; ctx: unknown; buffer: string[][]; target: string };
  const base = {
    net: { fetch: async () => ({ ok: true, status: 200, body: '{}' }) },
    storage: { get: async (k: string) => stored[k] ?? null, set: async (k: string, v: unknown) => void (stored[k] = v) },
    logger: { warn: (m: string): void => void warns.push(m), error: (): void => {}, log: (): void => {} },
    registerHook: (): void => {},
  };

  await logger.onEnable({ ...base, config: { spreadsheetId: 'SAME', serviceAccountJson: validSa, flushIntervalSec: 5 } } as never);
  harness.client = { appendRows: async (): Promise<void> => { throw new Error('sheets unreachable'); } };
  harness.buffer = [['row-1'], ['row-2']];

  // Same spreadsheet, same credentials; only the flush interval moved.
  await logger.onConfigChange(
    { ...base, config: { spreadsheetId: 'SAME', serviceAccountJson: validSa, flushIntervalSec: 30 } } as never,
    { spreadsheetId: 'SAME', serviceAccountJson: validSa, flushIntervalSec: 30 },
  );
  await logger.onUnload();

  assert.deepEqual(harness.buffer, [['row-1'], ['row-2']], 'rows for an unchanged target must stay queued');
  assert.equal(
    Object.keys(stored).some((k) => k.includes('undelivered')),
    false,
    `nothing may be parked when the target did not move, stored keys: ${Object.keys(stored)}`,
  );
});

test('a failed parking write retains buffered rows and the old destination', async () => {
  const logger = new GSheetsLogger();
  const oldClient = { appendRows: async (): Promise<void> => { throw new Error('sheets unavailable'); } };
  const harness = logger as unknown as { client: unknown; ctx: unknown; buffer: string[][]; target: string };
  const ctx = {
    config: { spreadsheetId: 'NEW-SHEET', serviceAccountJson: validSa },
    storage: {
      get: async () => null,
      set: async (): Promise<void> => { throw new Error('storage quota exceeded'); },
    },
    net: { fetch: async () => ({ ok: true, status: 200, body: '{}' }) },
    logger: { log() {}, warn() {}, error() {} },
  };
  harness.client = oldClient;
  harness.ctx = ctx;
  harness.target = 'old-target';
  harness.buffer = [['old-row']];
  try {
    await assert.rejects(logger.onConfigChange(ctx as never, ctx.config), /storage quota exceeded/);
    assert.deepEqual(harness.buffer, [['old-row']]);
    assert.equal(harness.client, oldClient);
    assert.equal(harness.target, 'old-target');
  } finally {
    await logger.onUnload();
  }
});

for (const shutdown of ['graceful', 'abrupt']) {
test(`${shutdown} restart after failed parking keeps old rows away from the new destination`, async () => {
  const stored: Record<string, unknown> = { buffer: [['private old row']] };
  let rejectParking = true;
  const ctx = {
    config: { spreadsheetId: 'OLD-SHEET', serviceAccountJson: validSa },
    storage: {
      get: async (key: string) => structuredClone(stored[key] ?? null),
      set: async (key: string, value: unknown) => {
        if (key === 'buffer:undelivered' && rejectParking) throw new Error('quota exceeded');
        stored[key] = structuredClone(value);
      },
    },
    net: { fetch: async () => ({ ok: true, status: 200, body: '{}' }) },
    logger: { log() {}, warn() {}, error() {} },
    registerHook() {},
  };
  const first = new GSheetsLogger();
  const second = new GSheetsLogger();
  const third = new GSheetsLogger();
  try {
    await first.onEnable(ctx as never);
    const harness = first as unknown as { client: unknown; buffer: string[][] };
    harness.client = { appendRows: async () => { throw new Error('sheets unavailable'); } };
    harness.buffer = [['private old row']];
    ctx.config = { ...ctx.config, spreadsheetId: 'NEW-SHEET' };
    await assert.rejects(first.onConfigChange(ctx as never, ctx.config), /quota exceeded/);
    if (shutdown === 'graceful') await first.onDisable();
    else await first.onUnload();
    assert.ok(!JSON.stringify(stored.buffer).includes('KEY'), 'saved identity must not contain credentials');

    await assert.rejects(second.onEnable(ctx as never), /quota exceeded/);
    await second.onDisable();
    rejectParking = false;
    await third.onEnable(ctx as never);
    assert.deepEqual((third as unknown as { buffer: string[][] }).buffer, []);
    assert.deepEqual(decodeRows((stored['buffer:undelivered'] as { rows: unknown }).rows), [['private old row']]);
  } finally {
    await Promise.all([first.onUnload(), second.onUnload(), third.onUnload()]);
  }
});
}

test('a persisted buffer resumes under the same destination after restart', async () => {
  const stored: Record<string, unknown> = { buffer: [['retained row']] };
  const ctx = {
    config: { spreadsheetId: 'SAME', serviceAccountJson: validSa },
    storage: {
      get: async (key: string) => structuredClone(stored[key] ?? null),
      set: async (key: string, value: unknown) => { stored[key] = structuredClone(value); },
    },
    net: { fetch: async () => ({ ok: true, status: 200, body: '{}' }) },
    logger: { log() {}, warn() {}, error() {} },
    registerHook() {},
  };
  const first = new GSheetsLogger();
  const second = new GSheetsLogger();
  try {
    await first.onEnable(ctx as never);
    (first as unknown as { client: unknown }).client = { appendRows: async () => { throw new Error('unavailable'); } };
    await first.onDisable();
    ctx.config.serviceAccountJson = JSON.stringify({ private_key: 'KEY', client_email: 'a@b.iam.gserviceaccount.com' }, null, 2);
    await second.onEnable(ctx as never);
    const delivered: string[][] = [];
    (second as unknown as { client: unknown }).client = { appendRows: async (rows: string[][]) => { delivered.push(...rows); } };
    await second.onDisable();
    assert.deepEqual(delivered, [['retained row']]);
    assert.equal(stored['buffer:undelivered'], undefined);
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
  const ctx = {
    config: { spreadsheetId: 'B', serviceAccountJson: validSa },
    storage: {
      get: async (key: string) => {
        if (key === 'buffer:undelivered') { entered(); await gate; }
        return stored[key] ?? null;
      },
      set: async (key: string, value: unknown) => { stored[key] = structuredClone(value); },
    },
    net: { fetch: async () => ({ ok: true, status: 200, body: '{}' }) },
    logger: { log() {}, warn() {}, error() {} },
  };
  const logger = new GSheetsLogger();
  const harness = logger as unknown as { ctx: unknown; target: string; client: unknown; buffer: string[][] };
  harness.ctx = ctx;
  harness.target = 'A';
  harness.client = { appendRows: async () => { throw new Error('unavailable'); } };
  harness.buffer = [['old row']];
  try {
    const first = logger.onConfigChange(ctx as never, ctx.config);
    await parking;
    harness.buffer.push(['arrived during parking']);
    ctx.config = { ...ctx.config, spreadsheetId: 'C' };
    const second = logger.onConfigChange(ctx as never, ctx.config);
    release();
    await Promise.all([first, second]);
    assert.equal((harness.client as { spreadsheetId: string }).spreadsheetId, 'C');
    assert.deepEqual(harness.buffer, []);
    assert.deepEqual(decodeRows((stored['buffer:undelivered'] as { rows: unknown }).rows), [['old row'], ['arrived during parking']]);
  } finally {
    release();
    await logger.onUnload();
  }
});

test('a credential rotation parks the rows, but re-pasting the same key reformatted does not', async () => {
  // Two halves of the destination identity, each of which has to be right. Dropping the credentials
  // from it would let a rotation send rows captured under the old account to the new one; comparing
  // the raw JSON text instead of the parsed identity would treat a re-paste with different formatting
  // as a rotation and park (lose) the backlog.
  const run = async (nextSa: string) => {
    const logger = new GSheetsLogger();
    const stored: Record<string, unknown> = {};
    const harness = logger as unknown as { client: unknown; buffer: string[][] };
    const base = {
      net: { fetch: async () => ({ ok: true, status: 200, body: '{}' }) },
      storage: { get: async (k: string) => stored[k] ?? null, set: async (k: string, v: unknown) => void (stored[k] = v) },
      logger: { warn: (): void => {}, error: (): void => {}, log: (): void => {} },
      registerHook: (): void => {},
    };
    await logger.onEnable({ ...base, config: { spreadsheetId: 'SAME', serviceAccountJson: validSa } } as never);
    harness.client = { appendRows: async (): Promise<void> => { throw new Error('sheets unreachable'); } };
    harness.buffer = [['row-1']];
    const newConfig = { spreadsheetId: 'SAME', serviceAccountJson: nextSa };
    await logger.onConfigChange({ ...base, config: newConfig } as never, newConfig);
    await logger.onUnload();
    return { parked: Object.keys(stored).some((k) => k.includes('undelivered')), buffered: harness.buffer.length };
  };

  // Same credentials, re-serialised with the keys in the other order and extra whitespace.
  const reformatted = JSON.stringify({ private_key: 'KEY', client_email: 'a@b.iam.gserviceaccount.com' }, null, 2);
  assert.deepEqual(await run(reformatted), { parked: false, buffered: 1 }, 're-pasting the same key must not park');

  // A genuinely different service account is a real destination change and must park.
  const rotated = JSON.stringify({ client_email: 'other@b.iam.gserviceaccount.com', private_key: 'KEY2' });
  assert.deepEqual(await run(rotated), { parked: true, buffered: 0 }, 'a rotation must park');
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
  const harness = logger as unknown as {
    client: unknown;
    ctx: unknown;
    buffer: string[][];
    lastFlushError: string | null;
    flush(): Promise<void>;
  };
  harness.client = { appendRows: async () => {} };
  harness.lastFlushError = 'previous network error';
  harness.buffer = [['row-1']];
  harness.ctx = {
    storage: {
      delete: async () => {
        deleted++;
        throw new Error('disk error after append');
      },
      set: async () => {
        throw new Error('quota exceeded');
      },
    },
    logger: {
      warn: (m: string) => warns.push(m),
      error: () => {},
    },
  };

  await harness.flush();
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
const targetFor = (sheet: string): string =>
  createHash('sha256').update([sheet, sa.client_email, sa.private_key].join('\u0000')).digest('hex');

function storedCtx(stored: Record<string, unknown>, warns: string[] = []) {
  return {
    config: { spreadsheetId: 'SAME', serviceAccountJson: validSa },
    storage: {
      get: async (key: string) => structuredClone(stored[key] ?? null),
      set: async (key: string, value: unknown) => { stored[key] = structuredClone(value); },
      delete: async (key: string) => { delete stored[key]; },
    },
    net: { fetch: async () => ({ ok: true, status: 200, body: '{}' }) },
    logger: { log() {}, warn: (m: string) => void warns.push(m), error() {} },
    registerHook() {},
  };
}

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
  const harness = logger as unknown as { client: unknown; ctx: unknown; buffer: string[][]; target: string };
  const ctx = {
    config: { spreadsheetId: 'NEW-SHEET', serviceAccountJson: validSa },
    storage: {
      get: async () => { harness.buffer.push(['arrived during parking']); return null; },
      set: async (): Promise<void> => { throw new Error('storage quota exceeded'); },
    },
    net: { fetch: async () => ({ ok: true, status: 200, body: '{}' }) },
    logger: { log() {}, warn: (m: string) => void warns.push(m), error() {} },
  };
  harness.client = { appendRows: async (): Promise<void> => { throw new Error('sheets unavailable'); } };
  harness.ctx = ctx;
  harness.target = 'old-target';
  harness.buffer = Array.from({ length: 5000 }, (_, i) => [`old ${i}`]);
  try {
    await assert.rejects(logger.onConfigChange(ctx as never, ctx.config), /storage quota exceeded/);
    assert.equal(harness.buffer.length, 5000);
    assert.deepEqual(harness.buffer.at(-1), ['arrived during parking']);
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
    await logger.onEnable(storedCtx(stored, warns) as never);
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
    await logger.onEnable(storedCtx(stored) as never);
    await logger.onUnload();
    assert.deepEqual((logger as unknown as { buffer: string[][] }).buffer, [['stored row']]);
    assert.ok(((stored.buffer as { savedAt?: number }).savedAt ?? 0) >= before, JSON.stringify(stored.buffer));
  }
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
  return {
    config: { spreadsheetId: 'SAME', serviceAccountJson: validSa },
    storage: {
      get: async (key: string) => structuredClone(stored[key] ?? null),
      set: async (key: string, value: unknown) => {
        if (countNodes(value) > maxNodes) {
          throw new Error(`capability arguments rejected: expanded node count exceeds ${maxNodes}`);
        }
        stored[key] = structuredClone(value);
      },
      delete: async (key: string) => { delete stored[key]; },
    },
    net: { fetch: async () => ({ ok: true, status: 200, body: '{}' }) },
    logger: {
      log() {},
      warn: (m: string) => void warns.push(m),
      error: (m: string) => void errors.push(m),
    },
    registerHook() {},
  };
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
  await first.onEnable(cappedCtx(stored, 50_000, [], errors) as never);
  const harness = first as unknown as { client: unknown; buffer: string[][] };
  harness.client = { appendRows: async () => { throw new Error('sheets down'); } };
  harness.buffer = rows.map((r) => [...r]);
  await first.onDisable();

  assert.deepEqual(
    errors.filter((e) => !e.includes('flush failed')),
    [],
    `unexpected disable error: ${JSON.stringify(errors)}`,
  );
  assert.ok(stored.buffer, 'buffer must be persisted under 50,000-node cap');

  const second = new GSheetsLogger();
  await second.onEnable(cappedCtx(stored, 50_000) as never);
  await second.onUnload();
  assert.deepEqual((second as unknown as { buffer: string[][] }).buffer, rows);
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
    await logger.onEnable(storedCtx({ buffer: stored }, warns) as never);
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
  await logger.onEnable(storedCtx({ buffer: mixed }, warns) as never);
  await logger.onUnload();
  assert.deepEqual((logger as unknown as { buffer: string[][] }).buffer, [r1, r2]);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /5 malformed/);
});

test("keeps the first destination change's parked rows through a second change", async () => {
  const stored: Record<string, unknown> = {};
  const ctx = {
    config: { spreadsheetId: 'T1', serviceAccountJson: validSa },
    storage: {
      get: async (key: string) => structuredClone(stored[key] ?? null),
      set: async (key: string, value: unknown) => {
        if (countNodes(value) > 50_000) {
          throw new Error('capability arguments rejected: expanded node count exceeds 50000');
        }
        stored[key] = structuredClone(value);
      },
      delete: async (key: string) => { delete stored[key]; },
    },
    net: { fetch: async () => ({ ok: true, status: 200, body: '{}' }) },
    logger: { log() {}, warn() {}, error() {} },
    registerHook() {},
  };

  const r1 = [make14ColRow(1), make14ColRow(2)];
  const r2 = [make14ColRow(3), make14ColRow(4)];

  const logger = new GSheetsLogger();
  await logger.onEnable(ctx as never);
  const harness = logger as unknown as { client: unknown; buffer: string[][] };
  harness.client = { appendRows: async () => { throw new Error('sheets down'); } };
  harness.buffer = r1.map((r) => [...r]);

  // First destination change T1 -> T2 parks R1.
  ctx.config = { spreadsheetId: 'T2', serviceAccountJson: validSa };
  await logger.onConfigChange(ctx as never, ctx.config);
  assert.deepEqual(harness.buffer, []);

  // Buffer R2 under T2 (Sheets still down), then change T2 -> T3.
  harness.client = { appendRows: async () => { throw new Error('sheets down'); } };
  harness.buffer = r2.map((r) => [...r]);
  ctx.config = { spreadsheetId: 'T3', serviceAccountJson: validSa };
  await logger.onConfigChange(ctx as never, ctx.config);
  await logger.onUnload();

  const parked = stored['buffer:undelivered'] as { rows?: unknown[] } | undefined;
  assert.ok(Array.isArray(parked?.rows));
  assert.ok(parked.rows.every((row) => typeof row === 'string'), 'parked rows must be stored as JSON strings');
  assert.deepEqual(decodeRows(parked.rows), [...r1, ...r2]);
});

test('a legacy target-mismatched buffer without savedAt is never re-stamped to the new target when parking fails', async () => {
  const stored: Record<string, unknown> = {
    buffer: { target: 'old-target-hash', rows: [['secret row for old sheet']] },
  };
  let failPark = true;
  const ctx = {
    config: { spreadsheetId: 'NEW-SHEET', serviceAccountJson: validSa },
    storage: {
      get: async (key: string) => structuredClone(stored[key] ?? null),
      set: async (key: string, value: unknown) => {
        if (key === 'buffer:undelivered' && failPark) throw new Error('quota exceeded');
        stored[key] = structuredClone(value);
      },
    },
    net: { fetch: async () => ({ ok: true, status: 200, body: '{}' }) },
    logger: { log() {}, warn() {}, error() {} },
    registerHook() {},
  };
  const first = new GSheetsLogger();
  await assert.rejects(first.onEnable(ctx as never), /quota exceeded/);
  assert.equal((stored.buffer as { target?: string }).target, 'old-target-hash');

  failPark = false;
  const second = new GSheetsLogger();
  await second.onEnable(ctx as never);
  assert.deepEqual((second as unknown as { buffer: string[][] }).buffer, []);
  assert.deepEqual(decodeRows((stored['buffer:undelivered'] as { rows?: unknown[] }).rows), [['secret row for old sheet']]);
  await Promise.all([first.onUnload(), second.onUnload()]);
});

test('onConfigChange clears lastFlushError when spreadsheetId or sheetTab changes', async () => {
  const ctx = {
    config: { spreadsheetId: 'SHEET-1', sheetTab: 'WrongTab', serviceAccountJson: validSa },
    storage: { get: async () => null, set: async () => {}, delete: async () => {} },
    net: { fetch: async () => ({ ok: true, status: 200, body: '{}' }) },
    logger: { log() {}, warn() {}, error() {} },
    registerHook() {},
  };
  const logger = new GSheetsLogger();
  await logger.onEnable(ctx as never);
  (logger as unknown as { lastFlushError: string | null }).lastFlushError = 'Sheets 400: Unable to parse range';
  assert.equal((await logger.healthCheck()).healthy, false);

  await logger.onConfigChange(ctx as never, { ...ctx.config, sheetTab: 'Logs' });
  assert.equal((await logger.healthCheck()).healthy, true);
  await logger.onUnload();
});

