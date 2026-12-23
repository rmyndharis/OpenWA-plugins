import { AsyncResource } from 'node:async_hooks';
import type { IPlugin, PluginContext, IncomingMessage, HookContext, HookResult, WebhookRequest } from '../types/openwa';
import { ChatwootClient } from './chatwoot-client.ts';
import { MappingStore, destinationIdentity, SEEN_TTL_MS, SEEN_PRUNE_INTERVAL_MS } from './mapping-store.ts';
import { KeyedAsyncLock } from './chat-lock.ts';
import { deliver, handleInbound, type InboundDeps } from './inbound.ts';
import { handleSent } from './sent.ts';
import { backfillAllChats } from './backfill.ts';
import { withHeldMedia } from './held-media.ts';
import { handleOutbound } from './outbound.ts';
import { errorText } from './send-outcome.ts';
import { limitHostCalls, sendWhenFree } from './host-calls.ts';
import { drainRetries, RETRY_INTERVAL_MS, RETRY_PATIENCE_MS, MAX_RETRY_ATTEMPTS, MAX_PENDING_RETRIES, RETRY_MAX_AGE_MS } from './retry.ts';

// Observer band. Must run before any responder: a responder returning {continue:false} ends the chain,
// and at the default priority of 100 this plugin would simply stop seeing claimed messages.
const HOOK_PRIORITY = 20;
// The host takes 32 calls of a plugin at a time, 8 of them net.fetch, and refuses the rest. A reconnect delivers the
// backlog of every chat at once, so a burst waits here: 16 sends (sendWhenFree), 8 fetches, 6 other calls. Reading a
// chat's history can take 30 s and hands over its files, so 2 at a time, and nothing else waits for those.
const MAX_CONCURRENT_FETCHES = 8;
const MAX_CONCURRENT_CALLS = 6;
const MAX_CONCURRENT_IMPORTS = 2;

type HostCalls = Record<string, (...args: never[]) => Promise<unknown>>;

/** The calls of one capability of the host, each made through `run`. */
function through<T extends object>(run: (call: () => Promise<unknown>) => Promise<unknown>, capability: T): T {
  return Object.fromEntries(
    Object.entries(capability as HostCalls).map(([name, call]) => [name, (...args: never[]) => run(() => call(...args))]),
  ) as T;
}

function hasBaseDestinationFields(raw: Record<string, unknown>): boolean {
  const hasText = (v: unknown) => (typeof v === 'string' ? v.trim().length > 0 : v !== undefined && v !== null);
  const hasNum = (v: unknown) => v !== undefined && v !== null && String(v).trim() !== '';
  return hasText(raw.baseUrl) || hasText(raw.apiToken) || hasNum(raw.accountId) || hasNum(raw.inboxId);
}

function isSessionScopeRefusal(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /may not fetch|is not activated for session|not allowed for session/i.test(msg);
}

interface ChatwootFullConfig {
  baseUrl: string;
  apiToken: string;
  accountId: number;
  inboxId: number;
  relayGroups: boolean;
  relayMedia: boolean;
  relayOwnMessages: boolean;
  backfillLimit: number;
  backfillAllOnce: boolean;
}

// An id left empty counts as 0, which no account or inbox has. `atEnable` lets it through, because each session can have
// its own.
function readConfig(raw: Record<string, unknown>, atEnable = false): ChatwootFullConfig {
  const usable = (id: number) => (atEnable ? Number.isFinite(id) : id > 0);
  const baseUrl = String(raw.baseUrl ?? '').trim();
  const apiToken = String(raw.apiToken ?? '');
  const accountId = Number(raw.accountId);
  const inboxId = Number(raw.inboxId);
  const missing = [
    !baseUrl && 'baseUrl',
    !apiToken && 'apiToken',
    !usable(accountId) && 'accountId',
    !usable(inboxId) && 'inboxId',
  ].filter(Boolean);
  if (missing.length) throw new Error(`chatwoot-adapter: missing/invalid config: ${missing.join(', ')}`);
  // Fail fast at enable time: the host's config-derived net allowlist only admits an https, credential-free
  // baseUrl, so an http/private/credentialed value would otherwise pass here yet make every inbound relay
  // silently fail per-message with the plugin still reporting healthy.
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error('chatwoot-adapter: baseUrl must be a valid URL');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('chatwoot-adapter: baseUrl must be an https URL without embedded credentials');
  }
  // A value copied out of the dashboard's address bar (…/app/accounts/2/settings/inboxes/8) parses and
  // passes every check above, then has /api/v1/accounts/<id> appended to it and 404s on every request —
  // with the plugin reporting healthy until the retries burn out. Reject it at Save time instead.
  if ((parsed.pathname !== '/' && parsed.pathname !== '') || parsed.search || parsed.hash) {
    throw new Error('chatwoot-adapter: baseUrl must be the Chatwoot origin only (e.g. https://chat.example.com), with no path');
  }
  const rawLimit = Number(raw.backfillLimit);
  return {
    baseUrl,
    apiToken,
    accountId,
    inboxId,
    relayGroups: raw.relayGroups !== false,
    relayMedia: raw.relayMedia !== false,
    relayOwnMessages: raw.relayOwnMessages !== false,
    backfillLimit: Number.isFinite(rawLimit) ? Math.max(0, Math.trunc(rawLimit)) : 0,
    backfillAllOnce: raw.backfillAllOnce === true || raw.backfillAllOnce === 'true',
  };
}

export default class ChatwootAdapter implements IPlugin {
  private retryTimer: ReturnType<typeof setInterval> | null = null;
  private store: MappingStore | null = null;
  private deadLetterCount = 0;
  // Message of the most recent failed relay, surfaced on healthCheck. The counters say a relay is failing;
  // this says WHY (the request and the status Chatwoot answered with, an SSRF refusal, a TLS error), which is
  // otherwise only in the host's stdout: the dashboard renders healthCheck's message and no plugin log.
  private lastRelayError: string | null = null;
  // Inbound messages that could neither be relayed nor queued — actual data loss, almost always the host
  // rejecting a write because the plugin is at its storage quota. Counted separately from dead-lettering:
  // a dead letter was at least retried MAX_RETRY_ATTEMPTS times, this one never got a single attempt.
  private lostCount = 0;
  // Agent replies whose last delivery failed, until one gets through. In memory like the counters above.
  private undelivered = new Set<string>();
  // Chats whose history import burned MAX_BACKFILL_ATTEMPTS, as `session chat`. In-memory like the other health counters:
  // the durable state that actually stops the retries lives on each chat's mapping document.
  private backfillExhausted = new Set<string>();
  private draining = false;
  private lastSeenPruneAt = 0;
  private seenPruning = false;
  // The resolved config of every session this worker has dispatched an event for. ctx.config resolves
  // the firing session's slice only INSIDE a hook or webhook dispatch (the host scopes it with an
  // AsyncLocalStorage); on the retry timer it falls back to the base slice, and no capability resolves
  // another session's config. Re-posting a queued message with the base slice puts one tenant's
  // customer message in another tenant's helpdesk, and for a chat whose mapping did not exist yet it
  // mints the Chatwoot conversation in that account and stores the mapping for good. So the drain
  // relays only for sessions whose own slice is in here. In memory, per worker: an enable/disable
  // cycle empties it and that session's next event refills it, after a restart that of its connection.
  private sessionConfigs = new Map<string, ChatwootFullConfig>();
  /** The sessions whose settings nothing can be relayed with, and what is wrong with them. */
  private unusable = new Map<string, string>();
  private configGeneration = 0;
  /** The base slice as JSON, to tell the sessions that use it. */
  private baseConfig = '';

  /** Whether the settings of a session are known and name the Chatwoot inbox a message was queued for. */
  private canRelay = (sessionId: string, destination?: string): boolean => {
    const cfg = this.sessionConfigs.get(sessionId);
    return Boolean(cfg && destination && destinationIdentity(cfg) === destination);
  };

  async onEnable(ctx: PluginContext): Promise<void> {
    this.clearRetryTimer(); // idempotent re-enable: never leak a timer from a prior enable
    this.invalidateConfigs();
    // Allow an empty/default-only base config so multi-tenant installs that configure credentials solely on
    // concrete session-scoped instances can enable; still fail fast on any partial or malformed base config.
    this.baseConfig = hasBaseDestinationFields(ctx.config) ? JSON.stringify(readConfig(ctx.config, true)) : '';
    const log = (m: string, e?: unknown): void => ctx.logger.error(m, e === undefined ? undefined : errorText(e));
    const lock = new KeyedAsyncLock();
    const sweeps: InboundDeps['sweeps'] = new Map();
    const importPauses: InboundDeps['importPauses'] = new Map();
    // Created here, outside every dispatch, so what runs in it is not part of one. The host ends each call a webhook
    // delivery still waits for after 5 s (10 s with its queue), while the send itself goes on: the adapter would never
    // learn the id of its own reply, and typing a long one alone takes that long.
    const outside = new AsyncResource('chatwoot-adapter');
    const hostCall = limitHostCalls((call: () => Promise<unknown>) => call(), MAX_CONCURRENT_CALLS);
    const [storage, mappings, handover] = [through(hostCall, ctx.storage), through(hostCall, ctx.mappings), through(hostCall, ctx.handover)];
    const engine: typeof ctx.engine = {
      ...through(hostCall, ctx.engine),
      getChats: limitHostCalls(sessionId => ctx.engine.getChats(sessionId), MAX_CONCURRENT_IMPORTS),
      getChatHistory: limitHostCalls((...args) => ctx.engine.getChatHistory(...args), MAX_CONCURRENT_IMPORTS),
    };
    const store = new MappingStore(storage, mappings);
    this.store = store;
    const limitedFetch = limitHostCalls(
      (
        url: string,
        init: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array; timeoutMs?: number; sessionId?: string },
        assertCurrent: () => void,
      ) => {
        assertCurrent();
        return ctx.net.fetch(url, init);
      },
      MAX_CONCURRENT_FETCHES,
    );
    // Shared per-event dependency bag for the inbound and own-send relays (both render into Chatwoot the
    // same way). instanceId = sessionId (a session-scoped instance is 1:1 with its session).
    //
    // The client is built from the `cfg` the CALLER resolved, never from a second read of ctx.config:
    // that getter returns the firing session's slice only inside a dispatch, so on the retry timer it
    // handed every session's queued messages the base tenant's origin, token, account and inbox.
    const guard = (cfg: ChatwootFullConfig, sessionId?: string): (() => void) => {
      const generation = this.configGeneration;
      const destination = destinationIdentity(cfg);
      return () => {
        // Never ctx.config: outside a dispatch it is the base one, whatever instance the work belongs to.
        const current = sessionId ? this.sessionConfigs.get(sessionId) : cfg;
        if (generation !== this.configGeneration || !current || destinationIdentity(current) !== destination) {
          // Nothing was sent, so this counts like a Chatwoot that did not answer (mustWait).
          throw Object.assign(new Error('Chatwoot destination changed; pending work remains assigned to its original destination'), { status: 0 });
        }
      };
    };
    const checked = (target: typeof ctx.handover, assertCurrent: () => void): typeof ctx.handover => ({
      ...target,
      set: (key, state) => { assertCurrent(); return target.set(key, state); },
    });
    const clientFor = (cfg: ChatwootFullConfig, sessionId: string, assertCurrent: () => void) =>
      new ChatwootClient((url, init) => { assertCurrent(); return limitedFetch(url, { ...init, sessionId }, assertCurrent); }, cfg);
    const buildDeps = (cfg: ChatwootFullConfig, sessionId: string) => {
      const assertCurrent = guard(cfg, sessionId);
      return {
        lock,
        client: clientFor(cfg, sessionId, assertCurrent),
        store: store.forDestination(cfg, assertCurrent),
        handover: checked(handover, assertCurrent),
        engine,
        instanceId: sessionId,
        relayGroups: cfg.relayGroups,
        relayMedia: cfg.relayMedia,
        relayOwnMessages: cfg.relayOwnMessages,
        backfillLimit: cfg.backfillLimit,
        backfillAllOnce: cfg.backfillAllOnce,
        log,
        onInboundLost: (e: unknown) => {
          this.lostCount++;
          log('a message was LOST: could not be relayed and could not be queued', e);
        },
        onBackfillExhausted: (chatId: string) => void this.backfillExhausted.add(`${sessionId} ${chatId}`),
        onBackfillDone: (chatId: string) => void this.backfillExhausted.delete(`${sessionId} ${chatId}`),
        importPauses,
        sweeps,
        onRelayError: (e: unknown) => void (this.lastRelayError = errorText(e)),
      };
    };

    // The settings of the session an event came from, or null when they are unusable. An event is the only place they
    // resolve, so they are kept for the retry drain. A session with no Chatwoot at all is not meant to relay.
    const settings = (sessionId: string): ChatwootFullConfig | null => {
      this.unusable.delete(sessionId);
      try {
        const cfg = readConfig(ctx.config);
        this.sessionConfigs.set(sessionId, cfg);
        return cfg;
      } catch (e) {
        this.sessionConfigs.delete(sessionId);
        if (hasBaseDestinationFields(ctx.config)) this.unusable.set(sessionId, errorText(e));
        ctx.logger.warn(`nothing is relayed for session ${sessionId}: ${errorText(e)}`);
        return null;
      }
    };

    // A session names its number as it connects. One that was connected before the plugin ran on it, as when its instance
    // is made after pairing, is known by its messages: it receives them.
    const numbers = new Map<string, string>();
    const noteNumber = (sessionId: string, phone: string | null | undefined): void => {
      if (!phone || numbers.get(sessionId) === phone) return;
      numbers.set(sessionId, phone);
      void store.noteNumber(sessionId, phone).catch(e => {
        numbers.delete(sessionId);
        log('the number of a session could not be stored', e);
      });
    };

    ctx.registerHook(
      'message:received',
      async (h: HookContext): Promise<HookResult> => {
        const { sessionId, source } = h; // not `h` itself in what follows: it holds the message's file (withHeldMedia)
        const cfg = sessionId && h.data ? settings(sessionId) : null;
        if (sessionId && cfg) {
          noteNumber(sessionId, /^(\d+)@c\.us$/.exec((h.data as IncomingMessage).to ?? '')?.[1]);
          const deps = buildDeps(cfg, sessionId);
          // Fire-and-forget off the hook so a slow/failing Chatwoot API never blocks the WA pipeline. The
          // mapping mirror is keyed on sessionId (a session-scoped instance is 1:1 with its session).
          void withHeldMedia(h.data as IncomingMessage, msg => handleInbound(deps, sessionId, source, msg)).catch(e =>
            log('inbound hook failed', e),
          );
          // Opt-in one-time bulk history sweep. Fired off the hook (outside handleInbound's per-chat lock),
          // guarded internally so it runs once per session; a no-op after the first sweep completes.
          if (cfg.backfillAllOnce && cfg.backfillLimit > 0) {
            void backfillAllChats(deps, sessionId).catch(e => log('bulk backfill failed', e));
          }
        }
        return { continue: true }; // observer: never claims, see PLUGIN-STANDARD.md
      },
      HOOK_PRIORITY,
    );

    // The account's OWN outbound sends (linked phone / WhatsApp app / OpenWA REST API) arrive on
    // message:sent, not message:received. Relay them as 'outgoing' so the Chatwoot thread mirrors the full
    // WhatsApp conversation (#615). The adapter's own Chatwoot-agent replies also surface here but are
    // echo-suppressed inside handleSent, which therefore runs with relayOwnMessages off as well. That setting is
    // read per event, so a live flip applies at once.
    ctx.registerHook(
      'message:sent',
      async (h: HookContext): Promise<HookResult> => {
        const { sessionId, source } = h;
        const cfg = sessionId && h.data ? settings(sessionId) : null;
        if (sessionId && cfg) {
          const deps = buildDeps(cfg, sessionId);
          void withHeldMedia(h.data as IncomingMessage, msg => handleSent(deps, sessionId, source, msg)).catch(e =>
            log('sent hook failed', e),
          );
        }
        return { continue: true }; // observer: never claims, see PLUGIN-STANDARD.md
      },
      HOOK_PRIORITY,
    );

    // The first event of a session after a restart, before any message. What the last run could not relay is waiting.
    ctx.registerHook(
      'session:ready',
      async (h: HookContext): Promise<HookResult> => {
        if (h.sessionId && settings(h.sessionId)) noteNumber(h.sessionId, (h.data as { phone?: string | null } | null)?.phone);
        return { continue: true };
      },
      HOOK_PRIORITY,
    );

    ctx.registerWebhook('chatwoot', async (req: WebhookRequest) => {
      const scope = req.sessionId && req.sessionId !== '*' ? req.sessionId : undefined;
      if (scope) settings(scope);
      const cfg = readConfig(ctx.config);
      const assertCurrent = guard(cfg, scope);
      // Still awaited: a delivery that takes too long is repeated by the host, and then finds its reply sent.
      return outside.runInAsyncScope(() =>
        handleOutbound(
          {
            lock,
            conversations: {
              ...ctx.conversations,
              send: envelope => sendWhenFree(async () => { assertCurrent(); return ctx.conversations.send(envelope); }),
            },
            handover: checked(handover, assertCurrent),
            mappings: { ...mappings, get: key => { assertCurrent(); return mappings.get(key); } },
            engine,
            store: store.forDestination(cfg, assertCurrent),
            accountId: cfg.accountId,
            inboxId: cfg.inboxId,
            clientFor: sessionId => clientFor(cfg, sessionId, assertCurrent),
            sessions: () =>
              [...this.sessionConfigs].filter(([, c]) => destinationIdentity(c) === destinationIdentity(cfg)).map(([sessionId]) => sessionId),
            onReply: (messageId, err) => {
              const reply = `${destinationIdentity(cfg)}:${messageId}`;
              const failedBefore = this.undelivered.delete(reply);
              if (err !== undefined) {
                this.undelivered.add(reply);
                this.lastRelayError = errorText(err);
              }
              return failedBefore;
            },
            wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
            log,
          },
          req,
        ),
      );
    });

    // Retry failed relays (at-least-once). The durable, storage-backed queue is drained on a timer:
    // each queued message is re-posted via the same path as a live one, and a message Chatwoot keeps refusing is
    // dead-lettered after MAX_RETRY_ATTEMPTS. The queue is plugin-global (ctx.storage is not per session),
    // so a tick sees every session's entries; each is re-posted with THAT session's captured slice, never
    // with what ctx.config resolves to out here, which is the base one. .unref() so the timer never keeps
    // the worker alive; cleared on disable.
    const drain = (): Promise<void> => {
      // Single-flight: a slow drain (large backlog) must not overlap the next tick, or two runs would
      // snapshot the same entries and double-post. Skip the tick if a drain is still in progress.
      if (this.draining) return Promise.resolve();
      // Skip until at least one session has had its per-session config slice captured in a dispatch
      // (a multi-tenant install can leave base config partial and set credentials per session).
      if (this.sessionConfigs.size === 0) return Promise.resolve();
      this.draining = true;
      return drainRetries(
        { store, lock, engine, log },
        // The canRelay predicate below admitted this session, so its slice is present.
        (sessionId, _chatId, msg, canonical, attempts) =>
          deliver(buildDeps(this.sessionConfigs.get(sessionId)!, sessionId), sessionId, msg, canonical, attempts).catch(err => {
            // If the host now refuses this session's net allowlist or activation, evict the cached
            // session config so later drain ticks wait for a fresh dispatch instead of burning retries.
            if (isSessionScopeRefusal(err)) this.sessionConfigs.delete(sessionId);
            throw err;
          }),
        MAX_RETRY_ATTEMPTS,
        this.canRelay,
      )
        .then(
          ({ deadLettered }) => void (this.deadLetterCount += deadLettered),
          e => log('retry drain failed', e),
        )
        .finally(() => void (this.draining = false));
    };
    // Hourly, expire de-dup markers past their retention window and queued messages past RETRY_MAX_AGE_MS,
    // whether or not any session has dispatched since enable. Piggybacks this same
    // timer (no second timer), independent of the drain's single-flight so a slow prune never blocks a
    // retry. Runs regardless of config validity — it neither reads config nor relays. lastSeenPruneAt = 0
    // so the first prune (and the one-time legacy adopt) fires on the first tick after enable. Best-effort:
    // a failure is logged and retried next tick that is due.
    const maybePruneSeen = (): void => {
      if (this.seenPruning) return;
      const now = Date.now();
      if (now - this.lastSeenPruneAt < SEEN_PRUNE_INTERVAL_MS) return;
      this.lastSeenPruneAt = now;
      this.seenPruning = true;
      void store
        .pruneSeen(now, SEEN_TTL_MS)
        .then(({ pruned, adopted }) => {
          if (pruned || adopted) {
            ctx.logger.log(`chatwoot-adapter: pruned ${pruned} expired seen-marker(s), adopted ${adopted} legacy`);
          }
        })
        .catch(e => log('seen-marker prune failed', e))
        .then(() => store.expireRetries(now, RETRY_MAX_AGE_MS))
        .then(expired => {
          if (!expired) return;
          this.deadLetterCount += expired;
          log(`dropped ${expired} message(s) after ${RETRY_MAX_AGE_MS / 86_400_000} days in the retry queue`);
        })
        .catch(e => log('retry-queue expiry failed', e))
        .then(() => store.storeUnstored())
        .catch(e => log('chat links kept in memory could not be stored', e))
        .then(async () => {
          for (const [sessionId, cfg] of [...this.sessionConfigs]) {
            // Fails for a session that is not connected. The next pass asks for it again.
            await store.forDestination(cfg).learnNumbers(sessionId, engine.canonicalChatId).catch(() => undefined);
          }
        })
        .finally(() => void (this.seenPruning = false));
    };

    this.retryTimer = setInterval(() => {
      void drain();
      maybePruneSeen();
    }, RETRY_INTERVAL_MS);
    this.retryTimer.unref?.();

    ctx.logger.log('chatwoot-adapter enabled');
  }

  async onDisable(): Promise<void> {
    this.clearRetryTimer();
    this.invalidateConfigs();
  }

  async onUnload(): Promise<void> {
    this.clearRetryTimer();
    this.invalidateConfigs();
  }

  // A session without settings of its own goes on with the new ones. What waits, for a new API token for example, would
  // else wait for the session's next event as well.
  async onConfigChange(_ctx: PluginContext, config: Record<string, unknown>): Promise<void> {
    const followers = [...this.sessionConfigs].filter(([, cfg]) => JSON.stringify(cfg) === this.baseConfig).map(([sessionId]) => sessionId);
    this.invalidateConfigs();
    this.baseConfig = '';
    try {
      const base = readConfig(config);
      this.baseConfig = JSON.stringify(base);
      for (const sessionId of followers) this.sessionConfigs.set(sessionId, base);
    } catch {
      // Empty, because every session has its own, or unusable: the next message of a session says so.
    }
  }

  private invalidateConfigs(): void {
    this.configGeneration++;
    this.sessionConfigs.clear();
    this.unusable.clear();
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
    }
  }

  // Surface the retry backlog + permanent failures in the dashboard's plugin health. A saturated queue is
  // unhealthy: at capacity, every new failure drops the oldest pending message (active data loss).
  async healthCheck(): Promise<{ healthy: boolean; message?: string }> {
    const parts = [...this.unusable].map(([sessionId, reason]) => `nothing is relayed for session ${sessionId}: ${reason}`);
    let unreadable = false;
    const pending = await (this.store?.countRetries() ?? Promise.resolve(0)).catch(err => {
      unreadable = true;
      parts.push(`the retry queue could not be read: ${errorText(err)}`);
      return 0;
    });
    const saturated = pending >= MAX_PENDING_RETRIES;
    // Longer than a message Chatwoot refuses is tried: it is away, or takes nothing with these settings.
    const stuck = this.store?.waitingRetries().some(
      e => Date.now() - e.enqueuedAt > RETRY_PATIENCE_MS && this.canRelay(e.sessionId, e.destination),
    );
    if (pending > 0) parts.push(`${pending} message(s) pending retry${saturated ? ' (queue full, dropping oldest)' : ''}`);
    if (this.deadLetterCount > 0) {
      parts.push(`${this.deadLetterCount} dead-lettered (failed ${MAX_RETRY_ATTEMPTS} times or queued over ${RETRY_MAX_AGE_MS / 86_400_000} days)`);
    }
    // Listed last but the most serious: these never reached the queue at all, so `pending` cannot show them.
    if (this.lostCount > 0) parts.push(`${this.lostCount} LOST (could not be queued — check the plugin storage quota)`);
    const unstored = this.store?.unstoredChats() ?? 0;
    if (unstored > 0) parts.push(`the plugin storage is full (see PLUGIN_STORAGE_MAX_BYTES): new data of ${unstored} chat(s) is lost with the next restart`);
    if (this.undelivered.size > 0) parts.push(`${this.undelivered.size} agent reply(s) not delivered to WhatsApp`);
    // Not unhealthy on its own: the live relay is unaffected and the operator may simply have chats the
    // engine cannot serve history for. It still has to be visible — the alternative is what this whole
    // change exists to remove, a permanent gap nobody is told about.
    if (this.backfillExhausted.size > 0) {
      parts.push(`${this.backfillExhausted.size} chat(s) gave up on history import`);
    }
    // Appended last and only when something is actually wrong: on a green plugin it would be stale noise.
    if (parts.length && this.lastRelayError) parts.push(`last error: ${this.lastRelayError.slice(0, 300)}`);
    const failures = this.unusable.size + this.deadLetterCount + this.lostCount + unstored + this.undelivered.size;
    return {
      healthy: failures === 0 && !saturated && !stuck && !unreadable,
      message: parts.join('; ') || undefined,
    };
  }
}
