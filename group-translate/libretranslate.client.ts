import type { Translator, DetectResult, TranslationLogger } from './core/ports';
import type { PluginNetCapability } from '../types/openwa';
import { limitHostCalls } from './host-calls.ts';
import { errorText } from './send-outcome.ts';

export interface LibreTranslateOptions {
  url: string;
  apiKey?: string;
  timeoutMs: number;
  failureThreshold?: number;
  cooldownMs?: number;
  net: PluginNetCapability; // host-proxied, SSRF-guarded fetch (v0.7)
  logger?: TranslationLogger;
}

const NOOP_LOGGER: TranslationLogger = { debug: () => {}, info: () => {}, warn: () => {} };

// The host runs 8 fetches of one plugin at a time and refuses the others, whichever session they are for, so all
// clients share these. Two are kept for commands: their answer must not wait behind queued translations. A place is
// held for the whole request, so its failure has counted before the next one asks whether the circuit is open.
const inOrder = (request: () => Promise<unknown>) => request();
const forMessages = limitHostCalls(inOrder, 6);
const forCommands = limitHostCalls(inOrder, 2);

/**
 * Strip URL userinfo from text that is about to be logged or rethrown.
 *
 * The host quotes the FULL request URL when it refuses a fetch ("Plugin <id> may not fetch <url> ...
 * add its host to net.allow"), and a credentialed `libretranslateUrl` is dropped from the
 * config-derived allowlist, so that refusal fires on every single message. Rethrowing it verbatim put
 * the operator's password in the host log once per message, which is exactly what index.ts refuses to
 * do when it warns about the same field ("Never the value itself: this is the one config field an
 * operator may have put a password in").
 */
export function redactUrlCredentials(text: string): string {
  // Scrub user:pass@ (greedy to the last @ so passwords containing @ do not leak their tail),
  // username-only token@ userinfo (without disturbing redacted ***:***@), and any URL query/fragment.
  return text
    .replace(/\/\/[^/@\s]*:[^/\s]*@/g, '//***:***@')
    .replace(/\/\/[^/:@\s]+@/g, '//***@')
    .replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/g, '$1?[redacted]');
}

function isConcurrencyRejection(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /too many /i.test(msg);
}

export class LibreTranslateClient implements Translator {
  private readonly base: string;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly net: PluginNetCapability;
  private readonly logger: TranslationLogger;
  private consecutiveFailures = 0;
  private openUntil = 0;

  constructor(private readonly opts: LibreTranslateOptions) {
    this.base = opts.url.replace(/\/+$/, '');
    this.failureThreshold = opts.failureThreshold ?? 5;
    this.cooldownMs = opts.cooldownMs ?? 30000;
    this.net = opts.net;
    this.logger = opts.logger ?? NOOP_LOGGER;
  }

  async isHealthy(): Promise<boolean> {
    // `/languages` would answer without a valid API key.
    return forCommands(() => this.post('/detect', { q: 'hello' })).then(
      () => true,
      () => false,
    );
  }

  async detect(text: string): Promise<DetectResult> {
    const data = await forMessages(() => this.post('/detect', { q: text }));
    if (!Array.isArray(data)) throw new Error('LibreTranslate /detect returned unexpected payload');
    const top = data[0] as { language?: unknown; confidence?: unknown } | undefined;
    if (!top || typeof top.language !== 'string' || !top.language) {
      throw new Error('LibreTranslate /detect returned no result');
    }
    const { language: lang, confidence } = top;
    // A backend that sends no confidence has recognised the language: only a 0 it sent says that it has not.
    return typeof confidence === 'number' && Number.isFinite(confidence) ? { lang, confidence } : { lang };
  }

  async translate(text: string, source: string, target: string): Promise<string> {
    const data = (await forMessages(() =>
      this.post('/translate', { q: text, source, target, format: 'text' }),
    )) as { translatedText?: unknown };
    if (typeof data?.translatedText !== 'string') {
      // A partial/empty body must fail (counted by the circuit breaker, excluded from the reply)
      // rather than become the literal string 'undefined' in the group.
      throw new Error('LibreTranslate /translate returned no translatedText');
    }
    return data.translatedText;
  }

  async languages(): Promise<string[]> {
    const data = await forCommands(() => this.post('/languages', {}, 'GET'));
    if (!Array.isArray(data)) throw new Error('LibreTranslate /languages returned unexpected payload');
    return data
      .filter((l): l is { code: string } => Boolean(l && typeof (l as { code?: unknown }).code === 'string' && (l as { code: string }).code))
      .map(l => l.code);
  }

  private async post(
    path: string,
    payload: Record<string, unknown>,
    method: 'GET' | 'POST' = 'POST',
  ): Promise<unknown> {
    const now = Date.now();
    if (now < this.openUntil) {
      throw new Error('LibreTranslate circuit open');
    }

    const url = `${this.base}${path}`;
    try {
      // Outbound HTTP goes through the host's SSRF-guarded, allow-listed proxy (ctx.net.fetch). The host
      // enforces the timeout (timeoutMs) and the manifest `net.allow` host allowlist — there is no raw
      // socket here, so the old AbortController/withSafeFetch path is gone.
      const body = method === 'POST' ? JSON.stringify({ ...payload, api_key: this.opts.apiKey }) : undefined;
      const res = await this.net.fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body,
        timeoutMs: this.opts.timeoutMs,
      });
      if (!res.ok) {
        throw new Error(`LibreTranslate ${path} -> HTTP ${res.status}`);
      }
      // The sandbox runtime hands back the body as a string (no res.json() — functions can't cross the
      // worker boundary), so parse it here. A malformed/empty body throws and is counted as a failure.
      const data = JSON.parse(res.body);
      this.consecutiveFailures = 0;
      return data;
    } catch (err) {
      if (!isConcurrencyRejection(err)) {
        this.consecutiveFailures++;
        if (this.consecutiveFailures >= this.failureThreshold) {
          this.openUntil = Date.now() + this.cooldownMs;
          this.logger.warn(`LibreTranslate circuit opened for ${this.cooldownMs}ms`, { action: 'lt_circuit_open' });
        }
      }
      // Redact before it leaves this method, not at each log site: this catch is the single point where
      // a host-produced message (which quotes the full request URL) enters the plugin, and the
      // coordinator logs the rejection reason verbatim on every failed translate and detect.
      throw new Error(redactUrlCredentials(errorText(err)));
    }
  }
}
