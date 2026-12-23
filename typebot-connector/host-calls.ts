// Limits on the calls a plugin has open at the host.
// NOTE: intentionally duplicated per plugin (plugins ship as self-contained zips); keep all copies in
// sync. scripts/shared-copies.test.mjs fails the build when they drift.

// The host's refusals for its own limits: 32 calls of one plugin at a time, 8 of them net.fetch, 16 net.fetch over
// all plugins. The refused call was not made, so making it again is safe.
const TOO_MANY = /^(?:capability call rejected: )?too many /;
const RETRY_AFTER_MS = 250;
const RETRY_FOR_MS = 120_000;

/**
 * `fn` with at most `max` calls running at once. The others wait in the order they came, and a call the host
 * refused for its own limits is made again until it gets through, for two minutes at most.
 */
export function limitHostCalls<TArgs extends unknown[], TRes>(
  fn: (...args: TArgs) => Promise<TRes>,
  max: number,
): (...args: TArgs) => Promise<TRes> {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async (...args: TArgs): Promise<TRes> => {
    if (running < max) running++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      const giveUpAt = Date.now() + RETRY_FOR_MS;
      for (;;) {
        try {
          return await fn(...args);
        } catch (err) {
          if (!TOO_MANY.test(err instanceof Error ? err.message : String(err)) || Date.now() >= giveUpAt) throw err;
          await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER_MS));
        }
      }
    } finally {
      // The place goes to the call that has waited longest, so a new one cannot slip in before it.
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}

// A reconnect hands over the backlog of every chat in one go, and each message may draw a reply. 16 leaves the other
// half of the host's limit to the plugin's storage and network calls.
const runSend = limitHostCalls((send: () => Promise<unknown>) => send(), 16);

/** Runs `send` once fewer than 16 sends of this plugin are open. It resolves or rejects as the send does. */
export function sendWhenFree<T>(send: () => Promise<T>): Promise<T> {
  return runSend(send) as Promise<T>;
}
