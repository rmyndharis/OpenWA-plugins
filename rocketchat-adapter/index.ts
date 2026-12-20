import type { IPlugin, PluginContext, IncomingMessage } from '../types/openwa';
import { readConfig, stateKey, type Config } from './config.ts';
import { inboundText, MalformedWebhookError, withReadableId } from './protocol.ts';
import { Bridge, expireStates, IDLE_RETENTION_MS } from './bridge.ts';

export const HOOK_PRIORITY = 20;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
// Match OpenWA's per-plugin concurrent net.fetch limit (MAX_INFLIGHT_FETCHES_PER_PLUGIN = 8).
const MAX_CONCURRENT_FETCHES = 8;

function limitConcurrency<TArgs extends unknown[], TRes>(
  fn: (...args: TArgs) => Promise<TRes>,
  max = MAX_CONCURRENT_FETCHES,
): (...args: TArgs) => Promise<TRes> {
  let inFlight = 0;
  const queue: Array<() => void> = [];
  return async (...args: TArgs): Promise<TRes> => {
    if (inFlight >= max) {
      await new Promise<void>((resolve) => queue.push(resolve));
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

export default class RocketChatAdapter implements IPlugin {
  private timer: ReturnType<typeof setInterval> | undefined;
  private generation = 0;
  private active = false;
  private jobs = new Map<string, { bridge: Bridge; retire: () => void }>();
  private sessionKeys = new Map<string, string>();
  private limitedFetch: PluginContext['net']['fetch'] | null = null;
  private failures = 0;
  private lastSweepAt = 0;
  private sweeping = false;

  async onEnable(ctx: PluginContext): Promise<void> {
    this.stop();
    const initialConfig = readConfig(ctx.config);
    this.active = true;
    this.failures = 0;
    this.limitedFetch = limitConcurrency((url, init) => ctx.net.fetch(url, init));
    const bridge = this.bridge(ctx);
    if (initialConfig.deadLetterAction !== 'none' && initialConfig.deadLetterAction) {
      await this.maintain(ctx, bridge, initialConfig);
    }
    ctx.registerHook(
      'message:received',
      async (hook) => {
        const message = withReadableId(hook.data as IncomingMessage);
        if (hook.source !== 'Engine' || !inboundText(message)) return { continue: true };
        const generation = this.generation;
        try {
          const config = readConfig(ctx.config); // resolved for THIS dispatch, never cached as base config
          if (hook.sessionId !== config.sessionId) return { continue: true };
          const bridge = this.bridge(ctx);
          // Off the ~5-second hook path. The bounded persistent queue owns retries after enqueue.
          void this.maintain(ctx, bridge, config)
            .then(() => bridge.enqueue(message))
            .then(() => bridge.pump())
            .catch(() => this.failure(ctx, generation));
        } catch {
          this.failure(ctx, generation);
        }
        return { continue: true }; // observer; do not claim messages against sibling responders
      },
      HOOK_PRIORITY,
    );
    ctx.registerWebhook('omnichannel', async (req) => {
      const generation = this.generation;
      try {
        await this.bridge(ctx).webhook(req);
      } catch (err) {
        if (err instanceof MalformedWebhookError) {
          ctx.logger.warn?.(`Rocket.Chat webhook ignored malformed payload: ${err.message}`);
          return;
        }
        this.failure(ctx, generation);
        throw new Error('Rocket.Chat agent relay failed; ingress may retry');
      }
    });
    this.timer = setInterval(() => {
      const generation = this.generation;
      for (const { bridge } of [...this.jobs.values()]) void bridge.pump().catch(() => this.failure(ctx, generation));
      this.sweep(ctx);
    }, 10_000);
    this.timer.unref();
  }

  private evict(key: string, sessionId: string): void {
    const entry = this.jobs.get(key);
    if (entry) {
      entry.retire();
      this.jobs.delete(key);
    }
    if (this.sessionKeys.get(sessionId) === key) {
      this.sessionKeys.delete(sessionId);
    }
  }

  private bridge(ctx: PluginContext): Bridge {
    const config = readConfig(ctx.config);
    const key = stateKey(config);
    const previousKey = this.sessionKeys.get(config.sessionId);
    if (previousKey && previousKey !== key) {
      this.evict(previousKey, config.sessionId);
    }
    const existing = this.jobs.get(key);
    if (existing) {
      this.sessionKeys.set(config.sessionId, key);
      return existing.bridge;
    }
    if (this.jobs.size >= 32)
      throw new Error('Too many Rocket.Chat destinations; re-enable after reviewing configuration');
    const generation = this.generation;
    let retired = false;
    const fetchFn = this.limitedFetch ?? ((url, init) => ctx.net.fetch(url, init));
    const bridge = new Bridge(
      ctx,
      config,
      () => {
        if (!this.active || retired || generation !== this.generation) {
          throw new Error('Rocket.Chat configuration changed');
        }
      },
      Date.now,
      fetchFn,
      () => this.evict(key, config.sessionId),
    );
    this.jobs.set(key, { bridge, retire: () => { retired = true; } });
    this.sessionKeys.set(config.sessionId, key);
    return bridge;
  }
  private async maintain(ctx: PluginContext, bridge: Bridge, config: Config): Promise<void> {
    if (!config.deadLetterAction || config.deadLetterAction === 'none') return;
    const result = await bridge.maintenance(config.deadLetterAction, config.deadLetterActionId!);
    if (result.replayed || result.cleared) {
      ctx.logger.log(
        `Rocket.Chat maintenance: ${result.replayed} replayed, ${result.cleared} cleared, ${result.remaining} retained`,
      );
    }
  }
  // Retention over every namespace, configured or not: on the first tick after enable, then hourly.
  private sweep(ctx: PluginContext): void {
    const now = Date.now();
    if (this.sweeping || now - this.lastSweepAt < SWEEP_INTERVAL_MS) return;
    this.lastSweepAt = now;
    this.sweeping = true;
    void expireStates(ctx.storage, now)
      .then(({ dead, idle }) => {
        if (dead) ctx.logger.warn(`Rocket.Chat dead-letter retention removed ${dead} expired item(s)`);
        if (idle) {
          ctx.logger.warn(
            `Rocket.Chat retention cleared queued messages and delivery history in ${idle} namespace(s) unused for ${IDLE_RETENTION_MS / 86_400_000} days`,
          );
        }
      })
      .catch((err) => ctx.logger.error('Rocket.Chat retention sweep failed', err))
      .finally(() => {
        this.sweeping = false;
      });
  }
  private failure(ctx: PluginContext, generation = this.generation): void {
    if (!this.active || generation !== this.generation) return;
    this.failures++;
    ctx.logger.error(
      'Rocket.Chat relay failed; inspect plugin health and retained pending work (no message content logged)',
    );
  }
  private clearJobs(): void {
    for (const entry of this.jobs.values()) entry.retire();
    this.jobs.clear();
    this.sessionKeys.clear();
  }
  private stop(): void {
    this.active = false;
    this.generation++;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.clearJobs();
    this.limitedFetch = null;
    this.lastSweepAt = 0;
  }
  async onConfigChange(ctx: PluginContext): Promise<void> {
    this.active = false;
    this.generation++;
    this.clearJobs(); // retire old destinations even when the replacement config is invalid
    const config = readConfig(ctx.config);
    this.active = true;
    this.failures = 0;
    this.limitedFetch ??= limitConcurrency((url, init) => ctx.net.fetch(url, init));
    const bridge = this.bridge(ctx);
    if (config.deadLetterAction && config.deadLetterAction !== 'none')
      await this.maintain(ctx, bridge, config);
  }
  async onDisable(): Promise<void> {
    this.stop();
  }
  async onUnload(): Promise<void> {
    this.stop();
  }
  async healthCheck(): Promise<{ healthy: boolean; message: string }> {
    const queues = await Promise.all([...this.jobs.values()].map(({ bridge }) => bridge.status()));
    const dead = queues.reduce((count, queue) => count + queue.dead, 0);
    const pending = queues.reduce((count, queue) => count + queue.pending, 0);
    return {
      healthy: this.active && this.failures === 0 && dead === 0,
      message: this.failures
        ? `${this.failures} relay failure(s) since enable; inspect retained queues; re-enable after resolving`
        : this.active
          ? `Enabled; ${pending} pending, ${dead} dead letter(s); provider connectivity requires a live test`
          : 'Disabled or invalid configuration',
    };
  }
}
