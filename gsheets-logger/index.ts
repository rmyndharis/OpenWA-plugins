import type { IPlugin, PluginContext, HookContext, HookEvent } from '../types/openwa';
import { createHash, randomUUID } from 'node:crypto';
import { NoAnswerError, SheetsClient, type ServiceAccount } from './sheets-client.ts';
import { buildRow, cap } from './row.ts';

const LOGGED_EVENTS: HookEvent[] = ['message:received', 'message:sent', 'message:failed', 'message:ack'];
// Every run stores its waiting rows under a key of its own, because several OpenWA nodes can share one storage.
const RUN_PREFIX = 'buffer:run:';
// The one key all runs used before 0.3.31.
const BUFFER_KEY = 'buffer';
// Where versions before 0.3.31 parked rows whose spreadsheet was no longer configured. They are never sent.
const UNDELIVERED_KEY = 'buffer:undelivered';
// Waiting rows are stored this often, which also shows other nodes that their run still works.
const STORE_MS = 60_000;
// How often to look for rows whose run has ended.
const TAKE_OVER_MS = 3 * STORE_MS;
// A key that did not change for this long belongs to a run that crashed.
const SILENT_MS = 0.9 * TAKE_OVER_MS;
const MAX_BUFFER = 5000;
const MAX_FLUSH_ROWS = 500;
const MAX_FLUSH_CHARS = 500_000;
// The row cap alone does not bound memory: row.ts allows 50,000 characters per cell across 14 columns,
// so 5,000 rows can reach hundreds of millions of characters against a 256 MB worker heap — and the
// message body a sender controls is one of those cells. ~4M characters is ~8 MB of UTF-16.
const MAX_BUFFER_CHARS = 4_000_000;
// Undelivered rows carry message content. Rows in a key the plugin has not written for this long are
// deleted, never sent; a disabled plugin runs no code, so the age is checked when it is next enabled.
const MAX_STORED_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const storedTooLong = (at: unknown): boolean => typeof at === 'number' && Date.now() - at > MAX_STORED_AGE_MS;
// Parked rows are never written again while the plugin runs, so their age is also checked on this timer.
const PARKED_CHECK_MS = 60 * 60 * 1000;
// Google may have written the rows of an append that got no answer, and the next try writes them again. The first
// pause before it is this long, each further one twice as long, up to the maximum.
const NO_ANSWER_PAUSE_SEC = 60;
const MAX_PAUSE_SEC = 600;

// Observer band. Must run before any responder: a responder returning {continue:false} ends the chain,
// and at the default priority of 100 this plugin would simply stop seeing claimed messages.
const HOOK_PRIORITY = 10;

// Baked from manifest.json at build time by package.mjs (esbuild `define`). The sandbox does not pass
// `manifest` into ctx, so this is how the plugin knows its own version at runtime. Falls back to a dev
// marker when run un-bundled (e.g. the test runner).
declare const __PLUGIN_VERSION__: string;
const PLUGIN_VERSION = typeof __PLUGIN_VERSION__ !== 'undefined' ? __PLUGIN_VERSION__ : '0.0.0-dev';

export interface LoggerConfig {
  serviceAccountJson: string;
  spreadsheetId: string;
  sheetTab: string;
  flushIntervalSec: number;
  flushBatchSize: number;
}

export function parseConfig(raw: Record<string, unknown>): { config: LoggerConfig; sa: ServiceAccount } {
  const serviceAccountJson = String(raw.serviceAccountJson ?? '');
  const spreadsheetId = String(raw.spreadsheetId ?? '').trim();
  if (!spreadsheetId) throw new Error('gsheets-logger: spreadsheetId is required');
  if (!/^[A-Za-z0-9-_]+$/.test(spreadsheetId)) {
    throw new Error('gsheets-logger: spreadsheetId must contain only letters, digits, hyphens, or underscores');
  }

  let sa: ServiceAccount;
  try {
    sa = JSON.parse(serviceAccountJson) as ServiceAccount;
  } catch {
    throw new Error('gsheets-logger: serviceAccountJson is not valid JSON');
  }
  if (!sa || typeof sa.client_email !== 'string' || !sa.client_email || typeof sa.private_key !== 'string' || !sa.private_key) {
    throw new Error('gsheets-logger: serviceAccountJson missing client_email/private_key');
  }

  // Clamp to safe positives: a non-numeric interval coerces to NaN, and setInterval(NaN) fires at ~1ms
  // (a flush hot-loop / Sheets-quota burn). A NaN batch size silently disables the size trigger. A finite
  // but sub-second interval (e.g. 0.001) is likewise a hot-loop, so floor it to 1s. The ceiling is the
  // same hot-loop from the other end: setInterval takes a 32-bit millisecond delay, so an interval past
  // 2_147_483s overflows, warns, and silently fires at ~1ms instead. The host never validates
  // configSchema bounds at all, and this manifest declares none on either field, so both ends are
  // entirely the plugin's job.
  const flushIntervalSec = Number(raw.flushIntervalSec ?? 5);
  const flushBatchSize = Number(raw.flushBatchSize ?? 20);
  return {
    config: {
      serviceAccountJson,
      spreadsheetId,
      sheetTab: String(raw.sheetTab ?? '').trim() || 'Logs',
      flushIntervalSec:
        Number.isFinite(flushIntervalSec) && flushIntervalSec > 0
          ? Math.min(2_147_483, Math.max(1, flushIntervalSec))
          : 5,
      flushBatchSize: Number.isFinite(flushBatchSize) && flushBatchSize >= 1 ? flushBatchSize : 20,
    },
    sa,
  };
}

// Take ownership of the batch BEFORE awaiting so a concurrent enqueue/cap-drop on `buffer` cannot shift
// the front out from under us. On failure, restore the batch ahead of rows that arrived during the
// append, preserving order (retain-on-failure).
//
// One call sends one bounded chunk and leaves the rest buffered for the next tick. That keeps each flush
// to a single request, as it always was, so onDisable still waits on at most one append, and an outage
// backlog of megabytes is never posted as one payload. It also keeps the stored checkpoint honest: a
// flush either sent its whole chunk or nothing.
function takeFlushChunk(buffer: string[][], maxRows: number, maxChars: number): string[][] {
  let count = 0;
  let chars = 0;
  while (count < buffer.length && count < maxRows) {
    let rowChars = 0;
    for (const cell of buffer[count]) rowChars += cell.length;
    if (count > 0 && chars + rowChars > maxChars) break;
    chars += rowChars;
    count++;
  }
  return buffer.splice(0, count);
}

export async function flushBuffer(
  buffer: string[][],
  append: (rows: string[][]) => Promise<void>,
  maxRows = MAX_FLUSH_ROWS,
  maxChars = MAX_FLUSH_CHARS,
): Promise<void> {
  if (buffer.length === 0) return;
  const batch = takeFlushChunk(buffer, maxRows, maxChars);
  try {
    await append(batch);
  } catch (err) {
    buffer.unshift(...batch);
    throw err;
  }
}

// Drop oldest-first until both caps hold, returning how many rows went. Rows only pile up this deep
// while Sheets is unreachable, and the oldest are the least useful. The character total is recomputed
// per call rather than tracked incrementally because flushBuffer splices and unshifts this same array
// from outside — a running total would drift out of sync with it on every retained failure.
export function capBuffer(buffer: string[][], maxRows: number, maxChars: number): number {
  const before = buffer.length;
  if (buffer.length > maxRows) buffer.splice(0, buffer.length - maxRows);

  let total = 0;
  for (const row of buffer) for (const cell of row) total += cell.length;
  // Keep the newest row whatever its size: a single row over the cap is still worth more than nothing.
  while (total > maxChars && buffer.length > 1) {
    for (const cell of buffer[0]) total -= cell.length;
    buffer.shift();
  }
  return before - buffer.length;
}

// Identity of the delivery destination: the spreadsheet, and the service account that reaches it.
//
// `sheetTab` is deliberately excluded, because a tab rename is the same spreadsheet under the same
// service account and rows captured before it still belong there. So is the account's key: a new key
// replaces a deleted one, and the rows that wait meanwhile still belong to the same sheet. The NUL
// join keeps two different splits of the same characters from colliding.
function targetOf(config: LoggerConfig, sa: ServiceAccount): string {
  return createHash('sha256').update([config.spreadsheetId, sa.client_email].join('\u0000')).digest('hex');
}

// The identity stored under BUFFER_KEY, of which the key was a part.
function legacyTargetOf(config: LoggerConfig, sa: ServiceAccount): string {
  return createHash('sha256').update([config.spreadsheetId, sa.client_email, sa.private_key].join('\u0000')).digest('hex');
}

// Each row is stored as one JSON string (`rows: string[]`) so 5,000 rows of 14 cells stay around
// 5,006 expanded values on `ctx.storage.set` instead of ~75,000 (OpenWA 0.39.2 refuses capability
// arguments above 50,000 values). Legacy `string[][]` arrays are decoded on read; rows that are
// already strings are left as-is on write so a second park never double-encodes them.
export function decodeRows(rows: unknown): string[][] {
  if (!Array.isArray(rows)) return [];
  const out: string[][] = [];
  for (const entry of rows) {
    let row: unknown = entry;
    if (typeof row === 'string') {
      try {
        row = JSON.parse(row);
      } catch {
        continue;
      }
    }
    if (Array.isArray(row) && row.every((cell) => typeof cell === 'string')) {
      out.push(row.map((cell: string) => cap(cell))); // a row stored before 0.3.31 can hold what Google refuses
    }
  }
  return out;
}

export function encodeRows(rows: unknown[]): unknown[] {
  return rows.map((row) => (Array.isArray(row) ? JSON.stringify(row) : row));
}

interface StoredRows {
  target?: string;
  rows?: unknown[];
  savedAt?: number;
  released?: boolean; // its run has ended or moved to another destination
  claimedBy?: string; // the run that is taking the rows over
}

// A configuration change under way.
interface Change {
  // The rows that came in since it was asked for. They are for the destination it brings, so they are not sent
  // before that is in use, and are stored under the key the run will then have.
  rows: Set<string[]>;
  target: string;
  key: string;
  stored: boolean;
}

const newRunKey = (): string => RUN_PREFIX + randomUUID();
// Changes with every sign of life: of the run that stores the rows, or of the one that is taking them over.
const stateOf = ({ savedAt, claimedBy }: StoredRows): string => `${savedAt} ${claimedBy}`;

export default class GSheetsLogger implements IPlugin {
  private buffer: string[][] = [];
  // The chunk of a running append. Until Google has answered it is stored together with the buffer.
  private sending: string[][] = [];
  private client: SheetsClient | null = null;
  private timers: ReturnType<typeof setInterval>[] = [];
  private flushingPromise: Promise<number> | null = null;
  private ctx: PluginContext | null = null;
  private batchSize = 20;
  private flushIntervalSec = 5;
  // Last flush failure, surfaced on healthCheck. Green while every append fails is the one state an
  // operator must not see: the rows are piling up and nothing says so.
  private lastFlushError: string | null = null;
  private unanswered = 0; // appends without an answer since the last one that succeeded
  private skipTicks = 0; // flush ticks left of the pause after such an append
  // The destination the buffered rows were captured for: spreadsheet + service account, nothing else.
  // Only a change to THIS may take rows out of the buffer (see onConfigChange). A tab rename is the
  // same spreadsheet under the same account, so it must not.
  private target = '';
  private legacyTarget = '';
  private sheetTab = '';
  private configChanges: Promise<void> = Promise.resolve();
  // No flush of its own accord while the configuration changes, or the rows of the last run, which go first, come in.
  private held = false;
  // In the order they were asked for. Each has the rows of those after it as well.
  private changes: Change[] = [];
  private stopping = false;
  private released = false;
  private runKey = newRunKey();
  private stored = false; // something is stored under runKey
  private writes: Promise<void> = Promise.resolve();
  private seen = new Map<string, { state: string; since: number }>(); // other runs' keys at the last look
  private foreign = new Map<string, number>(); // when rows of other destinations were stored
  private done = new Set<string>(); // keys that only have to be deleted
  private claimMs = 2_000;

  async onEnable(ctx: PluginContext): Promise<void> {
    this.ctx = ctx;
    const { config, sa } = parseConfig(ctx.config);
    this.batchSize = config.flushBatchSize;
    this.target = targetOf(config, sa);
    this.legacyTarget = legacyTargetOf(config, sa);
    this.sheetTab = config.sheetTab;

    // A read that fails must not keep the plugin from logging. What is stored stays there for a later look.
    let old = await ctx.storage.get<unknown[] | StoredRows>(BUFFER_KEY).catch((err: unknown) => {
      ctx.logger.error(`gsheets-logger: the rows under "${BUFFER_KEY}" could not be read`, err);
      return null;
    });
    // Legacy arrays belong to the configured target.
    if (Array.isArray(old)) old = { target: this.target, rows: old };
    if (Array.isArray(old?.rows) && typeof old.savedAt !== 'number') {
      // Checkpoint the legacy destination before any config update or abrupt restart can change it, and
      // date rows stored before rows carried one: their age starts now.
      old = { target: old.target, rows: encodeRows(old.rows), savedAt: Date.now() };
      await ctx.storage.set(BUFFER_KEY, old);
    }
    // No run of this version writes that key, so the first look need not wait to see whether it still changes.
    if (old) this.seen.set(BUFFER_KEY, { state: stateOf(old), since: -Infinity });

    this.client = new SheetsClient(ctx.net.fetch.bind(ctx.net), sa, config.spreadsheetId, config.sheetTab);

    for (const event of LOGGED_EVENTS) {
      ctx.registerHook(
        event,
        async (hook: HookContext) => {
          this.enqueue(hook);
          return { continue: true }; // observer: never claims, see PLUGIN-STANDARD.md
        },
        HOOK_PRIORITY,
      );
    }
    this.startTimer(config.flushIntervalSec);
    // Not awaited: taking rows over has to give other nodes time.
    this.held = true;
    this.configChanges = this.checkParked(ctx)
      .then(() => this.takeOver(ctx))
      .finally(() => { this.held = false; });
    ctx.logger.log(`gsheets-logger v${PLUGIN_VERSION} enabled → sheet ${config.spreadsheetId} (tab "${config.sheetTab}")`);
  }

  async onConfigChange(ctx: PluginContext, newConfig: Record<string, unknown>): Promise<void> {
    // Resolve the new config BEFORE touching the buffer. Two reasons: what follows has to know
    // whether the destination actually moved, and a config that fails validation (a blanked
    // spreadsheetId) must throw with the old client and timer still live, so the rows keep flushing to
    // the target that is still valid instead of being taken out of the buffer.
    const { config, sa } = parseConfig(newConfig);
    const change: Change = { rows: new Set(), target: targetOf(config, sa), key: newRunKey(), stored: false };
    this.changes.push(change);
    const applied = this.configChanges.then(() => this.applyConfig(ctx, config, sa, change));
    // Rows of an earlier run may wait for the new destination.
    this.configChanges = applied.then(() => this.takeOver(ctx), () => {});
    return applied;
  }

  private async applyConfig(ctx: PluginContext, config: LoggerConfig, sa: ServiceAccount, change: Change): Promise<void> {
    const nextLegacyTarget = legacyTargetOf(config, sa);
    const moved = change.target !== this.target;
    const destinationChanged = nextLegacyTarget !== this.legacyTarget || config.sheetTab !== this.sheetTab;
    this.held = true;
    try {
      // A sheet that is being left still gets its rows, chunk by chunk, as long as it takes them.
      let sent = await this.flush(true);
      while (moved && sent > 0) sent = await this.flush(true);
      // In one turn with the other writes, so that none stores rows under the wrong destination.
      await this.write(async () => {
        if (moved) await this.leaveRows(ctx, change);
        this.changes.shift();
        this.ctx = ctx;
        this.client = new SheetsClient(ctx.net.fetch.bind(ctx.net), sa, config.spreadsheetId, config.sheetTab);
        this.batchSize = config.flushBatchSize;
        this.target = change.target;
        this.legacyTarget = nextLegacyTarget;
        this.sheetTab = config.sheetTab;
      });
      if (destinationChanged) this.lastFlushError = null;
      this.unanswered = 0;
      this.skipTicks = 0;
      this.startTimer(config.flushIntervalSec);
    } finally {
      this.held = false;
      if (this.changes[0] === change) this.changes.shift(); // it failed: its rows are for the destination that stays in use
      if (change.rows.size > 0) await this.persist();
      if (change.stored && change.key !== this.runKey) this.done.add(change.key); // they are stored with the others now
    }
  }

  // Those of the given rows that are for the destination in use.
  private own(rows: string[][]): string[][] {
    const [change] = this.changes; // the oldest one has the rows of the others as well
    return change ? rows.filter((row) => !change.rows.has(row)) : rows;
  }

  // Rows the previous destination did not take wait in the storage for it. They never go to the new one.
  private async leaveRows(ctx: PluginContext, change: Change): Promise<void> {
    const left = new Set(this.own(this.buffer));
    try {
      if (left.size > 0) await this.put([...left], true);
      else if (this.stored) this.done.add(this.runKey);
    } catch (err) {
      ctx.logger.error(
        `gsheets-logger: ${left.size} undelivered row(s) could not be stored, so the previous destination stays in use`,
        err,
      );
      throw err;
    }
    this.buffer = this.buffer.filter((row) => !left.has(row));
    this.runKey = change.key;
    this.stored = change.stored;
    this.foreign.clear();
  }

  // Looks through what other runs have stored: rows of a run that has ended are taken over when they are for
  // this destination, and deleted when nobody has written them for 30 days. Never rejects.
  private async takeOver(ctx: PluginContext): Promise<void> {
    let keys: string[];
    try {
      keys = await ctx.storage.list(BUFFER_KEY);
    } catch (err) {
      ctx.logger.error('gsheets-logger: stored rows could not be listed', err);
      return;
    }
    const before = this.seen;
    this.seen = new Map();
    for (const key of keys) {
      if (this.stopping) return;
      if (key === this.runKey || key === UNDELIVERED_KEY || this.changes.some((change) => change.key === key)) continue;
      try {
        await this.takeKey(ctx, key, before);
      } catch (err) {
        ctx.logger.error(`gsheets-logger: the rows under "${key}" stay there until the next look`, err);
      }
    }
  }

  private async takeKey(ctx: PluginContext, key: string, before: GSheetsLogger['seen']): Promise<void> {
    if (this.done.has(key)) return this.drop(ctx, key);
    const foreignSince = this.foreign.get(key);
    if (foreignSince !== undefined && !storedTooLong(foreignSince)) return;
    const found = await ctx.storage.get<unknown[] | StoredRows>(key);
    if (!found) return; // gone meanwhile, or not readable now

    const left: StoredRows = Array.isArray(found) ? { rows: found } : found;
    const { target, rows: stored = [], savedAt } = left;
    if (storedTooLong(savedAt)) {
      ctx.logger.warn(`gsheets-logger: deleted ${stored.length} undelivered row(s) stored more than 30 days ago`);
      return this.drop(ctx, key);
    }
    if (stored.length === 0) return this.drop(ctx, key);
    if (target !== this.target && target !== this.legacyTarget) {
      this.foreign.set(key, savedAt ?? Date.now());
      ctx.logger.warn(
        `gsheets-logger: ${stored.length} row(s) for another spreadsheet or service account wait under "${key}". ` +
          'They are never sent to this sheet, only to their own if it is configured again, and deleted after 30 days',
      );
      return;
    }
    if (!left.released || left.claimedBy) {
      const state = stateOf(left);
      const last = before.get(key);
      const since = last?.state === state ? last.since : performance.now();
      this.seen.set(key, { state, since });
      if (performance.now() - since < SILENT_MS) return; // somebody may still be at work on it
    }

    // The only place untrusted data enters the buffer. Everything downstream assumes rows of strings: the
    // size accounting reads each cell's length, and appendRows sends them verbatim. So filter here rather
    // than defending in both.
    const rows = decodeRows(stored);
    const malformed = stored.length - rows.length;
    const capped = capBuffer(rows, MAX_BUFFER, MAX_BUFFER_CHARS);
    // While the buffer has no room for them they are safer where they are.
    if (this.buffer.length > 0 && capBuffer([...rows, ...this.buffer], MAX_BUFFER, MAX_BUFFER_CHARS) > 0) return;

    // Another node may have found the same key just now. The storage has no lock, so the last claim wins.
    await ctx.storage.set(key, { ...left, rows: encodeRows(stored), claimedBy: this.runKey });
    await new Promise((resolve) => setTimeout(resolve, this.claimMs));
    const claim = await ctx.storage.get<StoredRows>(key);
    if (claim?.claimedBy !== this.runKey) return;

    await this.write(async () => {
      await this.put([...rows, ...this.unsent()]);
      this.buffer.unshift(...rows);
    });
    this.capLive();
    // Only when something was actually lost. This plugin exists to produce a complete audit trail, so a
    // hole in the sheet the operator never hears about is the worst shape the loss can take.
    if (malformed > 0 || capped > 0) {
      ctx.logger.warn(`gsheets-logger: restored buffer dropped ${malformed} malformed and ${capped} oldest rows`);
    }
    await this.drop(ctx, key);
  }

  // Remembered until it has worked: rows that are in the buffer must not be taken over a second time.
  private async drop(ctx: PluginContext, key: string): Promise<void> {
    this.done.add(key);
    await ctx.storage.delete(key);
    this.done.delete(key);
  }

  // Parked rows are never sent; they stay for an operator to recover, under the same age limit. Never rejects.
  private async checkParked(ctx: PluginContext): Promise<void> {
    try {
      const parked = await ctx.storage.get<unknown[] | { parkedAt?: number; rows?: unknown[] }>(UNDELIVERED_KEY);
      if (Array.isArray(parked)) {
        // Parked before rows carried a date: their age starts now.
        await ctx.storage.set(UNDELIVERED_KEY, { parkedAt: Date.now(), rows: encodeRows(parked) });
      } else if (parked && storedTooLong(parked.parkedAt)) {
        ctx.logger.warn(`gsheets-logger: deleted ${parked.rows?.length ?? 0} parked row(s) stored more than 30 days ago`);
        await ctx.storage.delete(UNDELIVERED_KEY);
      }
    } catch (err) {
      ctx.logger.error('gsheets-logger: parked-row expiry failed', err);
    }
  }

  // One write of the waiting rows after the other, so that an older state never replaces a newer one.
  private write(job: () => Promise<void>): Promise<void> {
    const done = this.writes.then(job);
    this.writes = done.catch(() => {});
    return done;
  }

  // What there is to store for the destination in use. A chunk whose append has just failed is in both lists for a moment.
  private unsent(): string[][] {
    return this.own([...new Set([...this.sending, ...this.buffer])]);
  }

  private async put(rows: string[][], released = this.released): Promise<void> {
    this.stored = true;
    await this.ctx?.storage.set(this.runKey, { target: this.target, rows: encodeRows(rows), savedAt: Date.now(), released });
  }

  private store(): Promise<void> {
    return this.write(async () => {
      const rows = this.unsent();
      if (rows.length > 0) await this.put(rows);
      else if (this.stored) {
        await this.ctx?.storage.delete(this.runKey);
        this.stored = false;
      }
      const changes = [...this.changes];
      for (const [i, change] of changes.entries()) {
        const own = this.buffer.filter((row) => change.rows.has(row) && !changes[i + 1]?.rows.has(row));
        if (own.length === 0) continue;
        change.stored = true;
        await this.ctx?.storage.set(change.key, { target: change.target, rows: encodeRows(own), savedAt: Date.now() });
      }
    });
  }

  async onDisable(): Promise<void> {
    this.stopping = true;
    // Before anything that can take long: OpenWA does not wait for a slow stop, and Google may not answer.
    await this.persist();
    await this.configChanges;
    this.stopTimer();
    // No look follows that would delete them, and the next run would send their rows again.
    for (const key of [...this.done]) if (this.ctx) await this.drop(this.ctx, key).catch(() => {});
    await this.flush();
    // Another node may take the rows over from here on, so no append may be on its way any more.
    this.released = true;
    await this.persist();
  }

  private async persist(): Promise<void> {
    try {
      await this.store();
    } catch (err) {
      // `set` can reject on storage quota, IPC argument bounds, or I/O failure. Nothing here can rescue
      // the rows, but an unhandled rejection would both lose them silently and escape onDisable itself.
      this.ctx?.logger.error(`gsheets-logger: could not persist ${this.unsent().length} buffered rows`, err);
    }
  }

  async onUnload(): Promise<void> {
    await this.configChanges;
    this.stopTimer();
  }

  async healthCheck(): Promise<{ healthy: boolean; message?: string }> {
    const parts = [`v${PLUGIN_VERSION}`, `${this.buffer.length} rows buffered`];
    if (this.lastFlushError) parts.push(`last flush failed: ${this.lastFlushError.slice(0, 200)}`);
    // Unhealthy while a flush is failing: the plugin is running, but nothing it was installed to do is
    // reaching the sheet, and a green tile is what let that go unnoticed.
    return { healthy: this.client !== null && this.lastFlushError === null, message: parts.join(' — ') };
  }

  private startTimer(intervalSec: number): void {
    this.stopTimer();
    this.flushIntervalSec = intervalSec;
    const every = (ms: number, job: (ctx: PluginContext) => void): void => {
      const timer = setInterval(() => this.ctx && job(this.ctx), ms);
      timer.unref?.();
      this.timers.push(timer);
    };
    every(intervalSec * 1000, () => {
      if (this.skipTicks > 0) this.skipTicks--;
      else void this.flush();
    });
    every(STORE_MS, () => void this.persist());
    // Behind any configuration change in progress, which decides whose rows are whose.
    every(TAKE_OVER_MS, (ctx) => { this.configChanges = this.configChanges.then(() => this.takeOver(ctx)); });
    every(PARKED_CHECK_MS, (ctx) => { this.configChanges = this.configChanges.then(() => this.checkParked(ctx)); });
  }

  private stopTimer(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
  }

  // Drop the oldest rows until both caps hold again, and say so: this plugin exists to produce a complete
  // audit trail, so a hole the operator never hears about is the worst shape a loss can take.
  private capLive(): void {
    const dropped = capBuffer(this.buffer, MAX_BUFFER, MAX_BUFFER_CHARS);
    if (dropped > 0) {
      this.ctx?.logger.warn(`gsheets-logger: buffer cap exceeded, dropped ${dropped} oldest rows`);
    }
  }

  private enqueue(hook: HookContext): void {
    const row = buildRow(hook);
    this.buffer.push(row);
    for (const change of this.changes) change.rows.add(row);
    this.capLive();
    // A stop can be cut short at any moment, so what comes in meanwhile is stored at once.
    if (this.stopping) {
      void this.persist();
      return;
    }
    // Only while flushes are landing. A failed flush restores the whole batch, so the buffer sits at or
    // above batchSize and every later message started another append: 30 messages made 28 attempts
    // against the 403 the setup guide tells operators to expect, walking straight into Google's
    // per-minute write quota. Until one succeeds and clears the error, the timer is the only retry
    // path, which is the cadence the README documents.
    if (this.buffer.length >= this.batchSize && this.lastFlushError === null) void this.flush();
  }

  // Returns the in-flight flush when one is running. The guard must be a Promise, not a boolean: only its
  // outcome tells onDisable and a configuration change whether the chunk on its way is still to be stored.
  // Resolves to the number of rows sent. `now` does not wait for a pause to end.
  private flush(now = false): Promise<number> {
    if (this.flushingPromise) return this.flushingPromise;
    if (!now && (this.held || this.skipTicks > 0)) return Promise.resolve(0);
    const waiting = this.own(this.buffer).length; // they are the oldest in the buffer
    if (!this.client || waiting === 0) return Promise.resolve(0);
    const client = this.client;
    this.flushingPromise = (async () => {
      try {
        try {
          const append = (rows: string[][]): Promise<void> => {
            this.sending = rows;
            return client.appendRows(rows);
          };
          await flushBuffer(this.buffer, append, Math.min(waiting, MAX_FLUSH_ROWS));
          this.lastFlushError = null;
          this.unanswered = 0;
          this.skipTicks = 0;
        } catch (err) {
          this.lastFlushError = err instanceof Error ? err.message : String(err);
          let retry = 'will retry next tick';
          if (err instanceof NoAnswerError) {
            const pause = Math.min(NO_ANSWER_PAUSE_SEC * 2 ** this.unanswered++, MAX_PAUSE_SEC);
            this.skipTicks = Math.floor(pause / this.flushIntervalSec);
            retry = `its rows may be in the sheet, will retry in ${Math.max(pause, this.flushIntervalSec)} s`;
          }
          this.ctx?.logger.error(`gsheets-logger: flush failed, ${retry}`, err);
          // The failed chunk came back ahead of rows that arrived during the append, which may exceed the cap.
          this.capLive();
          return 0;
        }
        const sent = this.sending.length;
        this.sending = [];
        try {
          await this.store();
        } catch (err) {
          this.ctx?.logger.warn(
            `gsheets-logger: rows flushed to Sheets, but buffer checkpoint failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        return sent;
      } finally {
        this.sending = [];
        this.flushingPromise = null;
      }
    })();
    return this.flushingPromise;
  }
}
