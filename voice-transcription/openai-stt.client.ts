import { randomBytes } from 'node:crypto';
import type { PluginNetCapability } from '../types/openwa';
import { buildMultipartBody, MultipartField } from './multipart.ts';
import { errorText } from './send-outcome.ts';

/** Derive the multipart part Content-Type from an untrusted media mimetype: strip the codec suffix, then
 *  accept only a well-formed `type/subtype` token. Anything else (empty, spaces, an injected CRLF) falls
 *  back to audio/ogg, the format of WhatsApp's voice notes. */
export function sanitizeContentType(mimetype: string): string {
  const token = mimetype.split(';')[0].trim();
  return /^[\w.+-]+\/[\w.+-]+$/.test(token) ? token : 'audio/ogg';
}

export interface SttResult {
  text: string;
  language?: string;
}

export interface SttProvider {
  transcribe(audio: Uint8Array, mimetype: string): Promise<SttResult>;
}

export interface OpenAiSttOptions {
  /** Base URL of an OpenAI-compatible STT server (e.g. http://localhost:8000 — Speaches/faster-whisper). */
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** Optional language hint (ISO 639-1; a region behind it is left out); empty/undefined = auto-detect. */
  language?: string;
  timeoutMs: number;
  net: PluginNetCapability;
  /** Consecutive failures before the circuit opens (default 5). */
  failureThreshold?: number;
  /** How long the circuit stays open after tripping (default 30000ms). */
  cooldownMs?: number;
  /** Injectable clock (defaults to Date.now). */
  now?: () => number;
}

/**
 * Calls an OpenAI-compatible `/v1/audio/transcriptions` endpoint over the host-proxied, SSRF-guarded
 * `ctx.net.fetch`. The audio is uploaded as a binary multipart body (a Buffer) — it crosses the
 * sandbox→host boundary via structuredClone intact, which a string body could not.
 */
/**
 * True when the host refused the call because IT is saturated, not because the backend failed. This says
 * nothing about the STT service and must not count toward the circuit breaker. The host throws a plain
 * Error carrying no code, so the message is the only discriminator available; the match is deliberately on
 * the phrase its messages share rather than on any exact string.
 */
export function isHostBackpressure(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? '');
  return /^(?:capability call rejected: )?too many /.test(message);
}

/** True when a failed call never left for the backend: the breaker was open, or the host refused to make it. */
export function neverSent(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? '');
  return (
    isHostBackpressure(err) ||
    /^(?:STT circuit open$|capability call rejected: |Plugin \S+ may not fetch |Blocked internal address: |Could not resolve host: )/.test(
      message,
    )
  );
}

/** Strip URL userinfo and query/fragment tokens before surfacing fetch errors to logs or webhooks.
 *  Idempotent, because an error can pass through it more than once on its way to the webhook. */
export function redactUrlSecrets(text: string): string {
  return text
    .replace(/(https?:\/\/)[^/\s?#]+@/gi, '$1***@')
    .replace(/(https?:\/\/[^\s?#]+)[?#](?!\[redacted\])[^\s'")\]]*/gi, '$1?[redacted]');
}

/** The text of a caught error for a log line, an event or a rethrow: no phone number and no secret of a URL. */
export function safeErrorText(err: unknown): string {
  return redactUrlSecrets(errorText(err));
}

export class OpenAiSttClient implements SttProvider {
  private readonly base: string;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private consecutiveFailures = 0;
  private openUntil = 0;

  constructor(private readonly opts: OpenAiSttOptions) {
    this.base = opts.baseUrl.replace(/\/+$/, '');
    this.failureThreshold = opts.failureThreshold ?? 5;
    this.cooldownMs = opts.cooldownMs ?? 30000;
    this.now = opts.now ?? (() => Date.now());
  }

  isHealthy(): boolean {
    return this.now() >= this.openUntil;
  }

  async transcribe(audio: Uint8Array, mimetype: string): Promise<SttResult> {
    // Circuit breaker: while open, fail fast without touching a known-bad backend.
    if (this.now() < this.openUntil) {
      throw new Error('STT circuit open');
    }
    try {
      const result = await this.doTranscribe(audio, mimetype);
      this.consecutiveFailures = 0;
      return result;
    } catch (err) {
      // Host backpressure is not a backend failure. The host rejects a fetch past its per-plugin 8-slot
      // limit ("too many concurrent net.fetch calls for plugin <id> (max 8); retry shortly"), its GLOBAL
      // 16-slot limit ("too many concurrent plugin net.fetch calls"), and a capability call past the
      // per-plugin in-flight limit ("too many concurrent capability calls"), all instantly. Counting them
      // opened the breaker on a perfectly healthy backend: a busy line saturates the pool, the rejections
      // are immediate and therefore consecutive, and five in a row stopped transcription for the whole
      // cooldown. Matched on the message because the host throws a plain Error with no code; matched
      // loosely so a reworded limit still lands here rather than being counted as a backend fault.
      if (!isHostBackpressure(err)) {
        this.consecutiveFailures++;
        if (this.consecutiveFailures >= this.failureThreshold) {
          this.openUntil = this.now() + this.cooldownMs;
        }
      }
      throw new Error(safeErrorText(err));
    }
  }

  private async doTranscribe(audio: Uint8Array, mimetype: string): Promise<SttResult> {
    // Random from the CSPRNG, not Math.random: the audio bytes come from a sender, and a boundary that
    // can be predicted is one that can be embedded to forge extra parts. Matches the other two producers.
    const boundary = `----openwaFormBoundary${randomBytes(16).toString('hex')}`;
    const fields: MultipartField[] = [
      { name: 'model', value: this.opts.model },
      { name: 'response_format', value: 'json' },
    ];
    // The backends take the bare code only: with "pt-BR" every note would fail.
    const language = this.opts.language?.trim().split(/[-_]/)[0].toLowerCase();
    if (language) fields.push({ name: 'language', value: language });

    // Strip the codec suffix ("audio/ogg; codecs=opus" → "audio/ogg"). OpenAI-compatible servers key the decoder
    // off the filename extension and reject a bare ".opus"; a file sent as audio need not be OGG.
    const contentType = sanitizeContentType(mimetype);
    const format = /^audio\/(?:x-)?(flac|m4a|mp3|mp4|mpeg|wav|webm)$/.exec(contentType)?.[1] ?? 'ogg';
    const formBody = buildMultipartBody(boundary, fields, [
      { name: 'file', filename: `voice.${format === 'mpeg' ? 'mp3' : format}`, contentType, data: audio },
    ]);

    const headers: Record<string, string> = { 'content-type': `multipart/form-data; boundary=${boundary}` };
    if (this.opts.apiKey) headers['authorization'] = `Bearer ${this.opts.apiKey}`;

    const response = await this.opts.net.fetch(`${this.base}/v1/audio/transcriptions`, {
      method: 'POST',
      headers,
      body: formBody,
      timeoutMs: this.opts.timeoutMs,
    });
    if (!response.ok) {
      const hint = response.status === 404 ? ' (unknown model or wrong base URL)' : '';
      throw new Error(`STT request failed: HTTP ${response.status}${hint}`);
    }
    const data = JSON.parse(response.body) as { text?: unknown; language?: unknown };
    if (typeof data?.text !== 'string') {
      throw new Error('STT response contained no text');
    }
    return { text: data.text, language: typeof data.language === 'string' ? data.language : undefined };
  }
}
