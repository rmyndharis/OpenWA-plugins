import type { IncomingMessage } from '../types/openwa';
import { neverSent, redactUrlSecrets, safeErrorText, type SttProvider, type SttResult } from './openai-stt.client.ts';
import type { TranscriptDelivery, TranscriptionPayload } from './webhook.delivery.ts';
import { boundStorageKey } from './storage-key.ts';
import { limitHostCalls, sendWhenFree } from './host-calls.ts';

/** Minimal KV surface the coordinator needs (adapted from `ctx.storage` by the plugin). */
export interface KvStore {
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix?: string): Promise<string[]>;
}

// How many recent message ids the per-session dedup list keeps. Before host 0.26.0 the host re-stats every one of a
// plugin's storage keys on EVERY write, so the pre-1.1.0 scheme — one key per transcribed voice note,
// never deleted — made each write more expensive than the last, forever. One bounded list per session
// costs the same single read + write it always did, and the key count is now O(sessions).
// Every note that reaches the claim consumes a slot, including ones later SKIPPED (rate-limited, too
// large, unreadable media) — the claim is deliberately first so each outcome fires at most once. So 500
// ids is 500 inbound notes, not 500 transcriptions: it is roughly eight hours at the default 60/hour cap
// only when traffic stays near that cap, and proportionally less on a busy line.
const SEEN_HISTORY = 500;

// How long a note's id stays in the list after it was recorded. WhatsApp redelivers within minutes; three days
// matches the other plugins' dedup windows. Enforced on each claim and by expireSeen, which also reaches the
// list of a session that gets no further note.
const SEEN_TTL_MS = 3 * 24 * 60 * 60 * 1000;

// `[messageId, recordedAt]`, newest first. 1.3.12 and earlier stored bare ids; one is dated `now` when read, so
// it gets a full window. Pairs rather than an object: an older version reading this list finds no id in it and
// loses its dedup for those notes, instead of throwing on every note.
type SeenEntry = [string, number];

function liveSeen(raw: unknown, now: number): SeenEntry[] {
  if (!Array.isArray(raw)) return [];
  const live: SeenEntry[] = [];
  for (const e of raw) {
    if (typeof e === 'string') live.push([e, now]);
    else if (Array.isArray(e) && typeof e[0] === 'string' && Number.isFinite(e[1]) && now - e[1] < SEEN_TTL_MS) {
      live.push([e[0], e[1]]);
    }
  }
  return live;
}

// Legacy `seen:<sessionId>:<messageId>` keys are swept a few at a time (see sweepLegacySeen) rather than
// all at once: an upgraded install may hold thousands, and onEnable now runs unattended at host boot,
// before sessions connect, where a long delete loop would burn the lifecycle budget for nothing.
const LEGACY_SWEEP_PER_RUN = 25;

// Per-session tail for the dedup claim. MODULE scope, not instance scope: the plugin rebuilds the
// coordinator whenever the resolved config signature changes, and with per-session config that can be
// every message — an instance field would hand each rebuilt coordinator a fresh, empty chain and silently
// undo the serialization. One worker runs one plugin, so a module-level map is exactly the right scope.
// Only the claim is serialized; the STT call and delivery stay concurrent.
const claimTails = new Map<string, Promise<unknown>>();

// From OpenWA 0.23.6 a Baileys session delivers, after it reconnects, what WhatsApp queued while it was
// disconnected, each message with its original send time. Five minutes is far above clock skew between
// WhatsApp and the gateway and matches the host's own auto-reply age limit.
const LATE_AFTER_MS = 5 * 60_000;

// One worker runs the plugin for every session, and the host takes 8 requests of it at a time. Four notes are with
// the speech backend at once, which leaves room for the events; the others wait in the order they came.
const atBackend = limitHostCalls((work: () => Promise<Outcome>) => work(), 4);

// The notes that wait or are being transcribed, over all sessions, and the characters of base64 they hold in the
// worker, whose heap is 256 MB. The largest note is taken all the same while no other one is held.
const MAX_HELD_NOTES = 100;
const MAX_HELD_CHARS = 64 * 1024 * 1024;
let heldNotes = 0;
let heldChars = 0;

/** Takes a place among the held notes and returns what gives it back, or null when there is none left. */
function hold(chars: number): (() => void) | null {
  if (heldNotes > 0 && (heldNotes >= MAX_HELD_NOTES || heldChars + chars > MAX_HELD_CHARS)) return null;
  heldNotes++;
  heldChars += chars;
  return () => {
    heldNotes--;
    heldChars -= chars;
  };
}

// The gateway refuses chat messages of a whole session in quiet hours, once the daily allowance is used up and after a
// run of failed sends. A transcript for the chat alone would then be paid for and read by nobody. The refusal does not
// say when sending works again, so one note every few minutes finds out.
const SESSION_REFUSED = /^(?:Sends are paused|Daily send allowance of \d)/;
const CHAT_PAUSE_MS = 5 * 60_000;
const chatRefusedAt = new Map<string, number>();

/** A note without its audio, which nothing but the speech call may hold on to. */
type Note = Omit<IncomingMessage, 'media'>;

interface Audio {
  data: string;
  mimetype: string;
}

interface Outcome {
  status: TranscriptionPayload['status'];
  reason?: string;
  /** Delivered long after it was sent: goes to the webhook and `self`, never quote-replied. */
  late?: boolean;
  text?: string;
  transcription?: NonNullable<TranscriptionPayload['transcription']>;
}

/** The session's own chat, which `self` posts to; '' when the host names none, as when the session has just closed. */
function ownChat(msg: Note): string {
  const jid = (msg.to ?? '').trim();
  return /@(?:g\.us|newsletter|broadcast)$/i.test(jid) ? '' : jid;
}

export interface CoordinatorLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
}

/** Send the transcript into a WhatsApp chat (adapted from `ctx.messages`). */
export interface ChatSink {
  sendText(sessionId: string, chatId: string, text: string): Promise<unknown>;
  reply(sessionId: string, chatId: string, quotedMessageId: string, text: string): Promise<unknown>;
}

/** off = no chat message; self = note to the bot's own number; reply = quote-reply to the sender. */
export type ChatDeliveryMode = 'off' | 'self' | 'reply';

/**
 * Decoded byte length of a base64 string, without decoding it. Exact for well-formed base64; a value
 * containing whitespace over-counts, which fails safe (the audio is skipped as too large rather than
 * being decoded into the worker heap).
 */
export function decodedBase64Size(b64: string): number {
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  // (length - padding) * 3/4 is exact for BOTH padded and unpadded input. The obvious
  // floor(length/4)*3 - pad form silently UNDER-counts unpadded base64 (a 3-char tail decodes to 2
  // bytes but rounds to 0), which would let an oversized note through the guard rather than fail safe.
  return Math.floor(((b64.length - pad) * 3) / 4);
}

export interface TranscriptionConfig {
  /** Message types to transcribe, e.g. ['voice'] (PTT). */
  enabledMessageTypes: string[];
  /** Skip audio larger than this (decoded bytes) — the exact cost guard. */
  maxSizeBytes: number;
  /** Best-effort per-session hourly cap on transcriptions. */
  maxPerHour: number;
}

export interface CoordinatorDeps {
  provider: SttProvider;
  /** Webhook sink. Optional: omit for chat-only operation. */
  delivery?: TranscriptDelivery;
  /** Chat sink (used when chatDelivery !== 'off'). */
  chat?: ChatSink;
  chatDelivery: ChatDeliveryMode;
  store: KvStore;
  config: TranscriptionConfig;
  /** Label recorded in the delivered event, e.g. 'faster-whisper'. */
  providerLabel: string;
  model: string;
  logger: CoordinatorLogger;
  /** Injectable clock for the hourly rate-limit bucket and the late check (defaults to Date.now). */
  now?: () => number;
}

/**
 * The framework-agnostic core: decide whether to transcribe an inbound message, run the guards (type,
 * size, idempotency, rate limit), call STT, and report the outcome — a `completed` event with the
 * transcript, or a `failed`/`skipped` event explaining why. Fail-open throughout: never throws to the
 * caller, so a transcription failure can never disrupt message delivery.
 */
export class TranscriptionCoordinator {
  private readonly now: () => number;

  private serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = claimTails.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    claimTails.set(key, next);
    void next.catch(() => undefined).finally(() => {
      if (claimTails.get(key) === next) claimTails.delete(key);
    });
    return next;
  }

  constructor(private readonly deps: CoordinatorDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  /**
   * Handle one inbound message. Never rejects. Not `async`: the note takes its place among the held ones before
   * anything is awaited, because a burst arrives faster than its first note is done, and this frame, which holds the
   * audio, is gone while the note waits and while its event is on the way.
   */
  handle(sessionId: string, msg: IncomingMessage): Promise<void> {
    const { config, logger } = this.deps;
    // Not our concern → no event at all.
    const lowerChatId = (msg.chatId ?? '').toLowerCase();
    if (
      msg.fromMe ||
      msg.isStatusBroadcast ||
      lowerChatId.endsWith('@newsletter') ||
      lowerChatId.endsWith('@broadcast') ||
      !config.enabledMessageTypes.includes(msg.type)
    ) {
      return Promise.resolve();
    }
    const { media, ...note } = msg;
    const data = media?.omitted ? undefined : media?.data;
    const audio = data && media?.mimetype?.startsWith('audio/') ? { data, mimetype: media.mimetype } : null;
    // Another file of a type that was enabled beside the two of audio, such as a document.
    if (data && !audio && msg.type !== 'voice' && msg.type !== 'audio') return Promise.resolve();

    let refusal: string | null = null;
    let release: (() => void) | null = null;
    // Up to OpenWA 0.23.3 a failed download leaves `media` out; later hosts mark it `omitted`.
    if (!audio) refusal = 'media_unavailable';
    // Size is checked BEFORE decoding. Decoding first meant an oversized note, the very thing this guard
    // exists to reject, was materialized as a Buffer anyway, on top of the base64 string already in memory,
    // against a 256 MB worker heap that the host does not respawn if it blows.
    else if (decodedBase64Size(audio.data) > config.maxSizeBytes) refusal = 'too_large';
    else if (!(release = hold(audio.data.length))) refusal = 'queue_full';

    // A missing or unusable send time reads as sent now, and one ahead of the gateway clock as live.
    const sent = new Date((msg.timestamp ?? 0) * 1000);
    const sentAt = sent.getTime() > 0 ? sent.getTime() : this.now();
    return this.outcomeOf(sessionId, note, sentAt, refusal ?? audio!)
      .finally(() => release?.())
      .then(outcome => (outcome ? this.emit(sessionId, note, outcome) : undefined))
      .catch(err => logger.warn('Transcription failed (skipped)', { error: safeErrorText(err) }));
  }

  /** What becomes of a note, given its audio or the reason it is refused for. Null when it was handled before. */
  private async outcomeOf(
    sessionId: string,
    note: Note,
    sentAt: number,
    audio: Audio | string,
  ): Promise<Outcome | null> {
    try {
      // Idempotency first, so every outcome (including skips) fires at most once per message id. Kept in
      // durable storage rather than memory: with chatDelivery 'reply' a duplicate transcript is a second
      // quote-reply the CONTACT sees, so this has to survive a worker restart, which is exactly when
      // WhatsApp is most likely to redeliver.
      if (note.id && !(await this.claim(sessionId, note.id))) return null;
      await this.sweepLegacySeen(sessionId);
      const unread = this.unread(sessionId, note, sentAt);
      if (unread) return { status: 'skipped', reason: unread };
      if (typeof audio === 'string') return { status: 'skipped', reason: audio };
      return await this.transcribe(sessionId, note, sentAt, audio);
    } catch (err) {
      return { status: 'failed', reason: safeErrorText(err) };
    }
  }

  /**
   * Record the note's id. False when it was there already.
   * Serialized per session: the check and the write are a read-modify-write over ONE list, every
   * await in between is an IPC round-trip to the host, and `handle()` is deliberately floated off the
   * hook, so a burst (the engine materializes several voice notes at once) interleaved, and the last
   * writer overwrote the others' ids. Each lost id is a second paid STT call AND, with
   * chatDelivery 'reply', a duplicate transcript the CONTACT sees. The pre-1.1.0 one-key-per-note
   * scheme had no read-modify-write and so no such window; this restores that guarantee.
   */
  private claim(sessionId: string, id: string): Promise<boolean> {
    const { store } = this.deps;
    const seenKey = boundStorageKey(`seen:${sessionId}`, '_');
    return this.serialize(seenKey, async () => {
      const now = this.now();
      const seen = liveSeen(await store.get(seenKey), now);
      if (seen.some(([known]) => known === id)) return false;
      await store.set(seenKey, [[id, now], ...seen].slice(0, SEEN_HISTORY));
      return true;
    });
  }

  private isLate(sentAt: number): boolean {
    return this.now() - sentAt > LATE_AFTER_MS;
  }

  /**
   * Why nobody would read a transcript of this note, or null when somebody would. Asked before STT money or a slot
   * of the hourly cap is spent on it. A late note is never quote-replied (see post).
   */
  private unread(sessionId: string, note: Note, sentAt: number): 'no_delivery' | 'late' | 'chat_paused' | null {
    const { delivery, chatDelivery } = this.deps;
    if (delivery) return null;
    if (chatDelivery === 'off' || (chatDelivery === 'self' && !ownChat(note))) return 'no_delivery';
    if (chatDelivery === 'reply' && this.isLate(sentAt)) return 'late';
    const refusedAt = chatRefusedAt.get(sessionId);
    return refusedAt !== undefined && Math.abs(this.now() - refusedAt) < CHAT_PAUSE_MS ? 'chat_paused' : null;
  }

  private async transcribe(sessionId: string, note: Note, sentAt: number, audio: Audio): Promise<Outcome> {
    const { provider, providerLabel, model } = this.deps;
    const counted = { hour: null as number | null, sent: false };
    try {
      return await atBackend(async () => {
        // Asked again now that the note's turn has come: it may have waited for minutes. The speech call itself,
        // however slow, cannot tip a live note over the bound.
        const late = this.isLate(sentAt);
        const reason = this.unread(sessionId, note, sentAt);
        if (reason) return { status: 'skipped', reason };
        // Once for each note: a call the host had no room for is made again.
        counted.hour ??= await this.countOne(sessionId);
        if (counted.hour === null) return { status: 'skipped', reason: 'rate_limited' };

        let result: SttResult;
        try {
          result = await provider.transcribe(Buffer.from(audio.data, 'base64'), audio.mimetype);
          counted.sent = true;
        } catch (err) {
          counted.sent = !neverSent(err);
          throw err;
        }
        const { text, language } = result;
        if (!text.trim()) return { status: 'skipped', reason: 'empty' };
        return { status: 'completed', late, text, transcription: { text, language, provider: providerLabel, model } };
      });
    } finally {
      if (counted.hour !== null && !counted.sent) await this.uncount(sessionId, counted.hour);
    }
  }

  /**
   * Count a note against `maxPerHour`. Returns the hour it is counted in, or null when the hour is full.
   *
   * One key per session holding {bucket, count}, not one key per session per HOUR: the hourly keys
   * were never deleted, so they accumulated for the life of the install.
   *
   * Serialized per rate key, because collapsing the hours into ONE key
   * turned this into a read-modify-write that the old scheme did not have: two notes straddling an
   * hour boundary wrote different keys before, but now the pre-boundary write can land last and
   * restore the previous bucket, restarting the new hour's count at zero and doubling a cap whose
   * stated job is bounding paid-API spend.
   */
  private countOne(sessionId: string): Promise<number | null> {
    const { store, config } = this.deps;
    const rateKey = boundStorageKey(`rate:${sessionId}`, '_');
    return this.serialize(rateKey, async () => {
      const bucket = Math.floor(this.now() / 3_600_000);
      const rate = await store.get<{ bucket: number; count: number }>(rateKey);
      const count = rate?.bucket === bucket ? rate.count : 0;
      if (count >= config.maxPerHour) return null;
      await store.set(rateKey, { bucket, count: count + 1 });
      return bucket;
    });
  }

  /** Take a note that never left for the backend out of the count again. Best effort: the hour ends anyway. */
  private async uncount(sessionId: string, bucket: number): Promise<void> {
    const { store } = this.deps;
    const rateKey = boundStorageKey(`rate:${sessionId}`, '_');
    await this.serialize(rateKey, async () => {
      const rate = await store.get<{ bucket: number; count: number }>(rateKey);
      if (rate?.bucket === bucket && rate.count > 0) await store.set(rateKey, { bucket, count: rate.count - 1 });
    }).catch(() => undefined);
  }

  /**
   * Delete a few pre-1.1.0 `seen:<sessionId>:<messageId>` keys per transcription. Without this an
   * upgraded install keeps paying the old cost forever: those keys are never read again, but a host before
   * 0.26.0 still stats every one of them on every write. Awaited rather than floated — the whole coordinator
   * already runs off the message-delivery path, and floating it made the cleanup non-deterministic —
   * but fully best-effort: a failure here must never affect a transcription.
   */
  private async sweepLegacySeen(sessionId: string): Promise<void> {
    // BOTH pre-1.1.0 families. The dedup markers were `seen:<sid>:<msgId>` and the rate counter was
    // `rate:<sid>:<hour>` — one key per hour, also never deleted. Sweeping only the first would leave a
    // year-old install with ~8760 counter keys, i.e. the exact per-write stat cost this is here to remove.
    // The trailing ':' is what keeps these from matching the 1.1.0 keys `seen:<sid>` and `rate:<sid>`.
    //
    // Deliberately NO "this session is clean, stop looking" flag. Two attempts at one were both wrong: up to
    // OpenWA 0.41.3 a list() that fails resolves [], so an empty result cannot be told apart from a
    // failed read, and any retirement rule built on that can strand the very keys this removes — a burst of
    // notes during one transient failure was enough. What the flag saved is a readdir of a directory this
    // release already made small, on a path that is rate-limited to a few dozen notes an hour. Not a trade.
    const prefixes = [`seen:${sessionId}:`, `rate:${sessionId}:`];
    try {
      for (const prefix of prefixes) {
        const stale = (await this.deps.store.list(prefix)).filter(k => k.startsWith(prefix));
        for (const key of stale.slice(0, LEGACY_SWEEP_PER_RUN)) await this.deps.store.delete(key);
      }
    } catch {
      /* best-effort cleanup — never surfaces, and retries on the next transcription */
    }
  }

  /**
   * Delete every pre-1.1.0 key of every session, once per enable. sweepLegacySeen only reaches a session that
   * receives another note, so one that never does would keep its old message ids until uninstall. Session
   * ids hold no ':' (a UUID, or a `[a-zA-Z0-9-]` name), so a second ':' marks exactly the old families.
   */
  async sweepAllLegacy(): Promise<void> {
    try {
      for (const prefix of ['seen:', 'rate:']) {
        const stale = (await this.deps.store.list(prefix)).filter(
          k => k.startsWith(prefix) && k.includes(':', prefix.length),
        );
        for (const key of stale) await this.deps.store.delete(key);
      }
    } catch {
      /* best-effort: the per-transcription sweep still runs, and the next enable tries again */
    }
  }

  /**
   * Drop ids older than SEEN_TTL_MS from every session's list and delete a list left empty, so a session that
   * gets no further note does not keep its message ids until uninstall. Run at enable and hourly.
   */
  async expireSeen(): Promise<void> {
    const { store } = this.deps;
    try {
      const prefix = 'seen:';
      const keys = (await store.list(prefix)).filter(k => k.startsWith(prefix) && !k.includes(':', prefix.length));
      for (const key of keys) {
        // On the claim's own tail: a rewrite racing a claim would drop the id the claim just added.
        await this.serialize(key, async () => {
          const raw = await store.get(key);
          if (raw == null) return;
          const live = liveSeen(raw, this.now());
          if (live.length === 0) await store.delete(key);
          else if (JSON.stringify(live) !== JSON.stringify(raw)) await store.set(key, live);
        }).catch(() => undefined);
      }
    } catch {
      /* best-effort: the next run tries again, and each claim drops the expired ids of its own session */
    }
  }

  private async emit(sessionId: string, msg: Note, o: Outcome): Promise<void> {
    const reason = o.reason ? redactUrlSecrets(o.reason) : undefined;
    if (o.status !== 'completed') {
      this.deps.logger.warn(`Transcription ${o.status}: ${reason}`);
    }
    const sent = new Date((msg.timestamp ?? 0) * 1000);
    const payload: TranscriptionPayload = {
      event: 'message.transcription',
      sessionId,
      messageId: msg.id,
      chatId: msg.chatId,
      status: o.status,
      source: 'speech-to-text',
      untrusted: true,
      ...(sent.getTime() > 0 ? { timestamp: msg.timestamp } : {}),
      ...(reason ? { reason } : {}),
      ...(o.transcription ? { transcription: o.transcription } : {}),
    };
    if (this.deps.delivery) {
      try {
        await this.deps.delivery.deliver(payload);
      } catch (err) {
        this.deps.logger.warn('Transcript webhook delivery failed', { error: safeErrorText(err) });
      }
    }
    if (o.status === 'completed' && o.text) {
      try {
        await this.post(sessionId, msg, o.text, o.late === true);
      } catch (err) {
        const error = safeErrorText(err);
        if (SESSION_REFUSED.test(error)) chatRefusedAt.set(sessionId, this.now());
        this.deps.logger.warn('Transcript not posted in the chat', { error });
      }
    }
  }

  /** Post the transcript into WhatsApp, where `chatDelivery` says so. */
  private async post(sessionId: string, msg: Note, text: string, late: boolean): Promise<void> {
    const { chat, chatDelivery } = this.deps;
    if (chat && chatDelivery !== 'off') {
      if (chatDelivery === 'self') {
        const own = ownChat(msg);
        if (own) await sendWhenFree(() => chat.sendText(sessionId, own, text));
      } else if (!late) {
        if (msg.id) await sendWhenFree(() => chat.reply(sessionId, msg.chatId, msg.id, text));
        else if (msg.chatId) await sendWhenFree(() => chat.sendText(sessionId, msg.chatId, text));
      }
    }
  }
}
