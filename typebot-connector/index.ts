import type { IPlugin, PluginContext, PluginStorage, IncomingMessage, HookContext, HookResult } from '../types/openwa';
import type { TypebotConfig } from './typebot-types.ts';
import { KeyedAsyncLock } from './chat-lock.ts';
import { limitHostCalls } from './host-calls.ts';
import { errorText } from './send-outcome.ts';
import { SessionStore } from './session-store.ts';
import { TypebotClient } from './typebot-client.ts';
import { takeMessage } from './turn.ts';
import { deliverWaiting, type DeliveryDeps } from './deliver.ts';
import { inScope } from './filters.ts';

// Responder band, late: this plugin auto-starts a flow for every chat it is in scope for, so it is a
// catch-all brain and should not pre-empt a command or an in-flow menu.
const HOOK_PRIORITY = 85;
// OpenWA runs 32 calls of a plugin at a time, 8 of them net.fetch, and refuses the rest. sendWhenFree takes 16 of
// them, so these two fill up the 32.
const MAX_CONCURRENT_FETCHES = 8;
const MAX_CONCURRENT_STORAGE_CALLS = 8;

type Run = <T>(call: () => Promise<T>) => Promise<T>;

function limitStorage(storage: PluginStorage, run: Run): PluginStorage {
  return {
    get: <T>(key: string) => run(() => storage.get<T>(key)),
    set: (key, value) => run(() => storage.set(key, value)),
    delete: key => run(() => storage.delete(key)),
    list: prefix => run(() => storage.list(prefix)),
  };
}

// Read + validate config. Fail-fast on a bad apiHost so a misconfigured plugin never silently no-ops (the
// host net allowlist only admits an https, credential-free host).
export function readConfig(raw: Record<string, unknown>): TypebotConfig {
  // No code-side default for apiHost: the core net-allowlist gate resolves the allowed host from the RAW
  // config, so a code default would enable the plugin while every outbound call is gated into a silent
  // no-op. Require it (the manifest keeps a `default` for the dashboard pre-fill).
  const apiHost = String(raw.apiHost ?? '').trim();
  const publicId = String(raw.publicId ?? '').trim();
  if (!publicId) throw new Error('typebot-connector: publicId is required');
  if (!apiHost) throw new Error('typebot-connector: apiHost is required');
  let parsed: URL;
  try {
    parsed = new URL(apiHost);
  } catch {
    throw new Error('typebot-connector: apiHost must be a valid URL');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('typebot-connector: apiHost must be an https URL without embedded credentials');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('typebot-connector: apiHost must not contain a query string or fragment');
  }
  const mediaHostRaw = String(raw.mediaHost ?? '').trim();
  if (mediaHostRaw) {
    let parsedMedia: URL;
    try {
      parsedMedia = new URL(mediaHostRaw);
    } catch {
      throw new Error('typebot-connector: mediaHost must be a valid URL');
    }
    if (parsedMedia.protocol !== 'https:' || parsedMedia.username || parsedMedia.password) {
      throw new Error('typebot-connector: mediaHost must be an https URL without embedded credentials');
    }
  }
  const timeout = Number(raw.sessionTimeoutMinutes);
  return {
    apiHost: apiHost.replace(/\/+$/, ''),
    publicId,
    apiToken: raw.apiToken ? String(raw.apiToken) : undefined,
    respondInGroups: raw.respondInGroups !== false,
    sessionTimeoutMinutes: Number.isFinite(timeout) && timeout > 0 ? timeout : 30,
    passContactVariables: raw.passContactVariables !== false,
  };
}

const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const RETRY_INTERVAL_MS = 60 * 1000;
// How long a disable waits for the turns under way. OpenWA types for up to 5 seconds before it sends a message.
const STOP_MS = 8000;

export default class TypebotConnector implements IPlugin {
  private ctx: PluginContext | null = null;
  private stop: () => Promise<void> = async () => {};

  async onEnable(ctx: PluginContext): Promise<void> {
    this.ctx = ctx;
    readConfig(ctx.config); // fail fast at enable time
    const lock = new KeyedAsyncLock();
    // The privacy id lookups share these places; they come with a read of the storage.
    const run = limitHostCalls((call: () => Promise<unknown>) => call(), MAX_CONCURRENT_STORAGE_CALLS) as Run;
    const store = new SessionStore(limitStorage(ctx.storage, run), lock);
    const canonicalId = (sessionId: string, id: string) => run(() => ctx.engine.canonicalChatId(sessionId, id));
    const limitedFetch = limitHostCalls(
      (url: string, init?: Parameters<PluginContext['net']['fetch']>[1]) => ctx.net.fetch(url, init),
      MAX_CONCURRENT_FETCHES,
    );
    // An abandoned row holds a chat id and message ids. The pass runs now and hourly while enabled, whether or not
    // messages arrive; the timer stops on disable.
    const sweep = () =>
      void store
        .prune(Date.now())
        .then(n => n && ctx.logger.log(`typebot-connector: removed ${n} abandoned session(s)`))
        .catch(e => ctx.logger.error('typebot-connector: removing abandoned sessions failed', errorText(e)));
    const delivery: DeliveryDeps = {
      store, lock, conversations: ctx.conversations, now: () => Date.now(),
      log: (m, e) => ctx.logger.error(m, e === undefined ? e : errorText(e)),
    };
    const running = new Set<Promise<void>>();
    const track = (work: Promise<void>) => {
      running.add(work);
      return work.finally(() => running.delete(work));
    };
    let retrying = false;
    const retry = () => {
      if (retrying) return;
      retrying = true;
      void track(deliverWaiting(delivery)).finally(() => { retrying = false; });
    };
    await this.stop();
    sweep();
    const timers = [setInterval(sweep, SWEEP_INTERVAL_MS), setInterval(retry, RETRY_INTERVAL_MS)];
    for (const timer of timers) timer.unref?.();
    // A message that is being sent goes out in any case, and unrecorded it would go out again after the next enable.
    this.stop = async () => {
      for (const timer of timers) clearInterval(timer);
      store.closed = true;
      let limit: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.all(running), new Promise(resolve => { limit = setTimeout(resolve, STOP_MS); })]);
      clearTimeout(limit);
    };

    ctx.registerHook('message:received', async (h: HookContext): Promise<HookResult> => {
      const sessionId = h.sessionId;
      const msg = h.data as IncomingMessage | undefined;
      if (sessionId && msg) {
        // Re-read config per event so a live edit is picked up; build the client with the resolved config.
        let cfg: TypebotConfig;
        try {
          cfg = readConfig(ctx.config);
        } catch (e) {
          ctx.logger.warn(
            `typebot-connector: skipping message, config invalid: ${e instanceof Error ? e.message : String(e)}`,
          );
          return { continue: true };
        }
        const client = new TypebotClient(limitedFetch, cfg);
        // Off-dispatch: return immediately; a slow or failing Typebot call never blocks WA.
        const turn = takeMessage({ ...delivery, cfg, client, canonicalId }, sessionId, h.source, msg);
        void track(turn.catch(e => ctx.logger.error('typebot turn failed', errorText(e))));
        // Claim every chat this bot is in scope for. takeMessage re-checks the same predicate before doing
        // anything, so the two can never disagree. During a Typebot outage no unrelated plugin therefore
        // answers on this bot's behalf.
        return { continue: !inScope(msg, h.source, cfg.respondInGroups) };
      }
      return { continue: true };
    }, HOOK_PRIORITY);

    ctx.logger.log('typebot-connector enabled');
  }

  async onConfigChange(ctx: PluginContext): Promise<void> {
    readConfig(ctx.config);
  }

  async onDisable(): Promise<void> {
    await this.stop();
  }

  async healthCheck(): Promise<{ healthy: boolean; message?: string }> {
    if (!this.ctx) return { healthy: false, message: 'typebot-connector: not enabled' };
    try {
      const cfg = readConfig(this.ctx.config);
      return { healthy: true, message: `typebot-connector: ${cfg.publicId} (${cfg.apiHost})` };
    } catch (e) {
      return { healthy: false, message: e instanceof Error ? e.message : String(e) };
    }
  }
}
