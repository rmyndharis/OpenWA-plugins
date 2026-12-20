import type { IPlugin, PluginContext, IncomingMessage, HookContext, HookResult, WebhookRequest } from '../types/openwa';
import { ChatwootClient } from './chatwoot-client.ts';
import { MappingStore, destinationIdentity, SEEN_TTL_MS, SEEN_PRUNE_INTERVAL_MS } from './mapping-store.ts';
import { KeyedAsyncLock } from './chat-lock.ts';
import { handleInbound, relayInbound, MAX_BACKFILL_ATTEMPTS } from './inbound.ts';
import { handleSent } from './sent.ts';
import { backfillAllChats } from './backfill.ts';
import { handleOutbound } from './outbound.ts';
import { drainRetries, RETRY_INTERVAL_MS, MAX_RETRY_ATTEMPTS, MAX_PENDING_RETRIES, RETRY_MAX_AGE_MS } from './retry.ts';

// Observer band. Must run before any responder: a responder returning {continue:false} ends the chain,
// and at the default priority of 100 this plugin would simply stop seeing claimed messages.
const HOOK_PRIORITY = 20;
// Match the host's per-plugin concurrent net.fetch cap (MAX_INFLIGHT_FETCHES_PER_PLUGIN = 8) so bursts
// across many chats queue locally instead of failing with a concurrency rejection.
const MAX_CONCURRENT_FETCHES = 8;

function limitConcurrency<TArgs extends unknown[], TRes>(
  fn: (...args: TArgs) => Promise<TRes>,
  max = MAX_CONCURRENT_FETCHES,
): (...args: TArgs) => Promise<TRes> {
  let inFlight = 0;
  const queue: Array<() => void> = [];
  return async (...args: TArgs): Promise<TRes> => {
    if (inFlight >= max) {
      await new Promise<void>(resolve => queue.push(resolve));
    }
    inFlight++;
    try {
      return await fn(...args);
    } finally {
      inFlight--;
      queue.shift()?.();
    }
  };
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

function readConfig(raw: Record<string, unknown>): ChatwootFullConfig {
  const baseUrl = String(raw.baseUrl ?? '').trim();
  const apiToken = String(raw.apiToken ?? '');
  const accountId = Number(raw.accountId);
  const inboxId = Number(raw.inboxId);
  const missing = [
    !baseUrl && 'baseUrl',
    !apiToken && 'apiToken',
    !Number.isFinite(accountId) && 'accountId',
    !Number.isFinite(inboxId) && 'inboxId',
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
  // this says WHY (a Chatwoot status + response body, an SSRF refusal, a TLS error), which is otherwise
  // only in the host's stdout — the dashboard renders healthCheck's message and no plugin log.
  private lastRelayError: string | null = null;
  // Inbound messages that could neither be relayed nor queued — actual data loss, almost always the host
  // rejecting a write because the plugin is at its storage quota. Counted separately from dead-lettering:
  // a dead letter was at least retried MAX_RETRY_ATTEMPTS times, this one never got a single attempt.
  private lostCount = 0;
  // Chats whose history import burned MAX_BACKFILL_ATTEMPTS. In-memory like the other health counters:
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
  // cycle empties it and that session's next message refills it.
  private sessionConfigs = new Map<string, ChatwootFullConfig>();
  private configGeneration = 0;

  private onBackfillExhausted = (chatId: string): void => {
    this.backfillExhausted.add(chatId);
  };

  async onEnable(ctx: PluginContext): Promise<void> {
    this.clearRetryTimer(); // idempotent re-enable: never leak a timer from a prior enable
    this.invalidateConfigs();
    // Allow an empty/default-only base config so multi-tenant installs that configure credentials solely on
    // concrete session-scoped instances can enable; still fail fast on any partial or malformed base config.
    if (hasBaseDestinationFields(ctx.config)) {
      readConfig(ctx.config);
    }
    const lock = new KeyedAsyncLock();
    const store = new MappingStore(ctx.storage, ctx.mappings);
    this.store = store;
    const limitedFetch = limitConcurrency(
      (
        url: string,
        init: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array; sessionId?: string },
        assertCurrent: () => void,
      ) => {
        assertCurrent();
        return ctx.net.fetch(url, init);
      },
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
        let current: ChatwootFullConfig | undefined;
        if (sessionId) {
          current = this.sessionConfigs.get(sessionId);
        } else {
          try {
            current = readConfig(ctx.config);
          } catch {
            current = undefined;
          }
        }
        if (generation !== this.configGeneration || !current || destinationIdentity(current) !== destination) {
          throw new Error('Chatwoot destination changed; pending work remains assigned to its original destination');
        }
      };
    };
    const buildDeps = (cfg: ChatwootFullConfig, sessionId: string) => {
      const assertCurrent = guard(cfg, sessionId);
      const handover: typeof ctx.handover = {
        ...ctx.handover,
        set: (key, state) => {
          assertCurrent();
          return ctx.handover.set(key, state);
        },
      };
      return {
        lock,
        client: new ChatwootClient((url, init) => { assertCurrent(); return limitedFetch(url, { ...init, sessionId }, assertCurrent); }, cfg),
        store: store.forDestination(cfg, assertCurrent),
        handover,
        engine: ctx.engine,
        instanceId: sessionId,
        relayGroups: cfg.relayGroups,
        relayMedia: cfg.relayMedia,
        backfillLimit: cfg.backfillLimit,
        backfillAllOnce: cfg.backfillAllOnce,
        log: (m: string, e?: unknown) => ctx.logger.error(m, e),
        onInboundLost: (e: unknown) => {
          this.lostCount++;
          ctx.logger.error('an inbound message was LOST: could not be relayed and could not be queued', e);
        },
        onBackfillExhausted: this.onBackfillExhausted,
        onRelayError: (e: unknown) => void (this.lastRelayError = e instanceof Error ? e.message : String(e)),
      };
    };

    ctx.registerHook(
      'message:received',
      async (h: HookContext): Promise<HookResult> => {
        const sessionId = h.sessionId;
        const msg = h.data as IncomingMessage;
        if (sessionId && msg) {
          let cfg: ChatwootFullConfig;
          try {
            cfg = readConfig(ctx.config);
          } catch (e) {
            this.sessionConfigs.delete(sessionId);
            this.lastRelayError = e instanceof Error ? e.message : String(e);
            ctx.logger.warn(`chatwoot-adapter: skipping message, config invalid: ${this.lastRelayError}`);
            return { continue: true };
          }
          this.sessionConfigs.set(sessionId, cfg); // a dispatch is the only place this slice resolves
          const deps = buildDeps(cfg, sessionId);
          // Fire-and-forget off the hook so a slow/failing Chatwoot API never blocks the WA pipeline. The
          // mapping mirror is keyed on sessionId (a session-scoped instance is 1:1 with its session).
          void handleInbound(deps, sessionId, h.source, msg).catch(e => ctx.logger.error('inbound hook failed', e));
          // Opt-in one-time bulk history sweep. Fired off the hook (outside handleInbound's per-chat lock),
          // guarded internally so it runs once per session; a no-op after the first sweep completes.
          if (cfg.backfillAllOnce && cfg.backfillLimit > 0) {
            void backfillAllChats(deps, sessionId).catch(e => ctx.logger.error('bulk backfill failed', e));
          }
        }
        return { continue: true }; // observer: never claims, see PLUGIN-STANDARD.md
      },
      HOOK_PRIORITY,
    );

    // The account's OWN outbound sends (linked phone / WhatsApp app / OpenWA REST API) arrive on
    // message:sent, not message:received. Relay them as 'outgoing' so the Chatwoot thread mirrors the full
    // WhatsApp conversation (#615). The adapter's own Chatwoot-agent replies also surface here but are
    // echo-suppressed inside handleSent. Gated per-event so a live relayOwnMessages flip applies at once.
    ctx.registerHook(
      'message:sent',
      async (h: HookContext): Promise<HookResult> => {
        const sessionId = h.sessionId;
        const msg = h.data as IncomingMessage;
        if (sessionId && msg) {
          let cfg: ChatwootFullConfig;
          try {
            cfg = readConfig(ctx.config);
          } catch (e) {
            this.sessionConfigs.delete(sessionId);
            this.lastRelayError = e instanceof Error ? e.message : String(e);
            ctx.logger.warn(`chatwoot-adapter: skipping message, config invalid: ${this.lastRelayError}`);
            return { continue: true };
          }
          // Captured BEFORE the relayOwnMessages gate: the retry drain needs this session's slice even
          // for a session whose own-send mirror is switched off.
          this.sessionConfigs.set(sessionId, cfg);
          if (cfg.relayOwnMessages) {
            void handleSent(buildDeps(cfg, sessionId), sessionId, h.source, msg).catch(e =>
              ctx.logger.error('sent hook failed', e),
            );
          }
        }
        return { continue: true }; // observer: never claims, see PLUGIN-STANDARD.md
      },
      HOOK_PRIORITY,
    );

    ctx.registerWebhook('chatwoot', async (req: WebhookRequest) => {
      const cfg = readConfig(ctx.config);
      const scope = req.sessionId && req.sessionId !== '*' ? req.sessionId : undefined;
      if (scope) this.sessionConfigs.set(scope, cfg);
      const assertCurrent = guard(cfg, scope);
      return handleOutbound(
        {
          lock,
          conversations: { ...ctx.conversations, send: envelope => { assertCurrent(); return ctx.conversations.send(envelope); } },
          handover: { ...ctx.handover, set: (key, state) => { assertCurrent(); return ctx.handover.set(key, state); } },
          mappings: ctx.mappings && { ...ctx.mappings, get: key => { assertCurrent(); return ctx.mappings.get(key); } },
          engine: ctx.engine,
          store: store.forDestination(cfg, assertCurrent),
          accountId: cfg.accountId,
          inboxId: cfg.inboxId,
          log: (m, e) => ctx.logger.error(m, e),
        },
        req,
      );
    });

    // Retry failed inbound relays (at-least-once). The durable, storage-backed queue is drained on a timer:
    // each queued message is re-posted via the same inbound path, and a message that keeps failing is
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
        { store, lock, log: (m, e) => ctx.logger.error(m, e) },
        // The canRelay predicate below admitted this session, so its slice is present.
        (sessionId, _chatId, msg) =>
          relayInbound(buildDeps(this.sessionConfigs.get(sessionId)!, sessionId), sessionId, msg, {
            recoverOn404: false,
          }).catch(err => {
            // If the host now refuses this session's net allowlist or activation, evict the cached
            // session config so later drain ticks wait for a fresh dispatch instead of burning retries.
            if (isSessionScopeRefusal(err)) this.sessionConfigs.delete(sessionId);
            throw err;
          }),
        MAX_RETRY_ATTEMPTS,
        (sessionId, destination) => {
          const cfg = this.sessionConfigs.get(sessionId);
          return Boolean(cfg && destination && destinationIdentity(cfg) === destination);
        },
      )
        .then(
          ({ deadLettered }) => void (this.deadLetterCount += deadLettered),
          e => ctx.logger.error('retry drain failed', e),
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
        .catch(e => ctx.logger.error('seen-marker prune failed', e))
        .then(() => store.expireRetries(now, RETRY_MAX_AGE_MS))
        .then(expired => {
          if (!expired) return;
          this.deadLetterCount += expired;
          ctx.logger.error(`inbound relay dropped ${expired} message(s) after ${RETRY_MAX_AGE_MS / 86_400_000} days in the retry queue`);
        })
        .catch(e => ctx.logger.error('retry-queue expiry failed', e))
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

  async onConfigChange(_ctx: PluginContext, _config: Record<string, unknown>): Promise<void> {
    this.invalidateConfigs();
  }

  private invalidateConfigs(): void {
    this.configGeneration++;
    this.sessionConfigs.clear();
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
    const pending = this.store ? await this.store.countRetries() : 0;
    const saturated = pending >= MAX_PENDING_RETRIES;
    const parts: string[] = [];
    if (pending > 0) parts.push(`${pending} inbound message(s) pending retry${saturated ? ' — queue full, dropping oldest' : ''}`);
    if (this.deadLetterCount > 0) {
      parts.push(`${this.deadLetterCount} dead-lettered (failed ${MAX_RETRY_ATTEMPTS} times or queued over ${RETRY_MAX_AGE_MS / 86_400_000} days)`);
    }
    // Listed last but the most serious: these never reached the queue at all, so `pending` cannot show them.
    if (this.lostCount > 0) parts.push(`${this.lostCount} LOST (could not be queued — check the plugin storage quota)`);
    // Not unhealthy on its own: the live relay is unaffected and the operator may simply have chats the
    // engine cannot serve history for. It still has to be visible — the alternative is what this whole
    // change exists to remove, a permanent gap nobody is told about.
    if (this.backfillExhausted.size > 0) {
      parts.push(`${this.backfillExhausted.size} chat(s) gave up on history import after ${MAX_BACKFILL_ATTEMPTS} attempts`);
    }
    // Appended last and only when something is actually wrong: on a green plugin it would be stale noise.
    if (parts.length && this.lastRelayError) parts.push(`last error: ${this.lastRelayError.slice(0, 300)}`);
    return {
      healthy: this.deadLetterCount === 0 && this.lostCount === 0 && !saturated,
      message: parts.join('; ') || undefined,
    };
  }
}
