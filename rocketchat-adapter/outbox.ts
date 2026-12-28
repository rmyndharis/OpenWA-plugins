import type { PluginContext } from '../types/openwa';
import { freshDead, MAX_SEEN, queueStatus, readState, retryPause, stateLock, type Reply } from './bridge.ts';
import { KeyedAsyncLock } from './chat-lock.ts';
import { sendWhenFree } from './host-calls.ts';
import { errorText, sendOutcomeUnknown } from './send-outcome.ts';

/** How long an agent reply waits for WhatsApp to take it. */
export const MAX_REPLY_WAIT_MS = 24 * 60 * 60 * 1000;
const CHATS_AT_ONCE = 8;
/** How long a disable waits for the replies that are being sent. The gateway types for up to 5 seconds first. */
const STOP_MS = 8000;

// Refusals that a later try would meet again. The reply becomes a dead letter at once, or it would hold back the
// ones after it.
const FINAL =
  /^(?:(?:Message sending|Outbound message) blocked\b|A message:sending handler |WhatsApp reports recipient |Recipient |\S+ (?:names no WhatsApp account|is not an id ))/;

// Before OpenWA 0.41.4 a read that failed answers null like a missing key, and here the key always exists.
const UNREAD = new Error('Rocket.Chat state could not be read');

/**
 * Sends the agent replies the bridges have stored, those of one chat in the order they came. It works from the stored
 * rows alone, so a reply still goes out after a restart or after the settings have changed.
 */
export class Outbox {
  private readonly lock = new KeyedAsyncLock();
  /** The chats with a reply that has to wait, by namespace, in the order they are tried. */
  private readonly waiting = new Map<string, { chats: Set<string>; nextAt: number; reported?: boolean }>();
  private readonly rounds = new Set<string>();
  /** Replies that are out while the write that says so has failed. */
  private readonly sent = new Set<string>();
  private readonly running = new Set<Promise<boolean>>();
  /** The namespaces it has worked on. */
  readonly namespaces = new Set<string>();
  private stopped = false;

  constructor(
    private readonly ctx: PluginContext,
    private readonly now: () => number = Date.now,
  ) {}

  /** Whether a reply waits because WhatsApp does not take it. */
  get waits(): boolean {
    return [...this.waiting.values()].some((queue) => queue.reported);
  }

  status(key: string): Promise<{ pending: number; dead: number }> {
    return queueStatus(this.ctx.storage, key, this.now());
  }

  /** Takes up replies that are in the storage already, those a restart left behind for example. */
  adopt(key: string, chatIds: string[]): void {
    this.namespaces.add(key);
    const queue = this.waiting.get(key) ?? { chats: new Set<string>(), nextAt: 0 };
    for (const chatId of chatIds) queue.chats.add(chatId);
    this.waiting.set(key, queue);
  }

  /**
   * One round over the waiting chats. Every refused send costs the gateway a log line, so each namespace is tried with
   * one chat, and the others follow only when that one gets through.
   */
  retry(): void {
    for (const [key, queue] of this.waiting) {
      if (this.rounds.has(key) || queue.nextAt > this.now()) continue;
      this.rounds.add(key);
      const chats = [...queue.chats];
      let open = true;
      const next = async () => {
        const taken = await this.drain(key, chats.shift()!);
        open &&= taken;
      };
      const work = async () => {
        while (open && chats.length) await next();
      };
      void next()
        .then(() => Promise.all(Array.from({ length: CHATS_AT_ONCE }, work)))
        .finally(() => this.rounds.delete(key));
    }
  }

  /** Sends what one chat has queued. False when WhatsApp or the storage does not take it now; `retry` goes on. */
  drain(key: string, chatId: string): Promise<boolean> {
    this.namespaces.add(key);
    const run = this.lock.run(JSON.stringify([key, chatId]), async () => {
      let reply: Reply | undefined;
      try {
        while (!this.stopped && (reply = await this.next(key, chatId))) await this.deliver(key, reply);
        if (!this.stopped) this.release(key, chatId);
        return true;
      } catch (err) {
        this.hold(key, chatId, err, reply ? this.now() - reply.queuedAt : 0);
        return false;
      }
    });
    this.running.add(run);
    void run.finally(() => this.running.delete(run));
    return run;
  }

  /** Starts no further send, and waits for those under way: they go out in any case, and unrecorded they would go out again. */
  async stop(): Promise<void> {
    this.stopped = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(this.running),
      new Promise((resolve) => { timer = setTimeout(resolve, STOP_MS); }),
    ]);
    clearTimeout(timer);
  }

  private hold(key: string, chatId: string, err: unknown, waited: number): void {
    this.waiting.get(key)?.chats.delete(chatId); // to the end, so that the next round starts with another chat
    this.adopt(key, [chatId]);
    const queue = this.waiting.get(key)!;
    queue.nextAt = this.now() + retryPause(waited);
    if (queue.reported) return;
    queue.reported = true;
    this.ctx.logger.warn(`Rocket.Chat agent replies wait and are tried again for a day: ${errorText(err)}`);
  }

  private release(key: string, chatId: string): void {
    const queue = this.waiting.get(key);
    if (!queue) return;
    queue.chats.delete(chatId);
    queue.nextAt = 0; // one got through, so the others need not wait
    if (!queue.chats.size) this.waiting.delete(key);
  }

  private next(key: string, chatId: string): Promise<Reply | undefined> {
    return stateLock.run(key, async () => {
      const state = await readState(this.ctx.storage, key, this.now());
      if (!state) throw UNREAD;
      return state.outbound.find((reply) => reply.chatId === chatId);
    });
  }

  /** Sends one reply and takes it from the queue. Throws when it has to stay there. */
  private async deliver(key: string, reply: Reply): Promise<void> {
    const { id, roomId, chatId, sessionId, text } = reply;
    const mark = key + id;
    let dead: string | undefined;
    if (this.sent.has(mark)) {
      // Only the write below is missing.
    } else if (this.now() - reply.queuedAt >= MAX_REPLY_WAIT_MS) {
      dead = 'WhatsApp did not take it for a day';
    } else {
      const source = { provider: 'rocketchat-adapter', externalConversationId: roomId };
      try {
        await sendWhenFree(() => this.ctx.conversations.send({ sessionId, chatId, type: 'text', text, source }));
      } catch (err) {
        const cause = errorText(err);
        if (FINAL.test(cause)) dead = cause;
        else if (!sendOutcomeUnknown(err)) throw err;
        else this.ctx.logger.warn(`Rocket.Chat agent reply in room ${roomId} may not have reached WhatsApp and is not repeated: ${cause}`);
      }
      if (!dead) this.sent.add(mark);
    }
    await stateLock.run(key, async () => {
      const state = await readState(this.ctx.storage, key, this.now());
      if (!state) throw UNREAD;
      state.outbound = state.outbound.filter((item) => item.id !== id);
      if (dead) state.outboundDead = freshDead([...state.outboundDead, { ...reply, failedAt: this.now() }], this.now());
      else state.outboundSeen = [...state.outboundSeen, id].slice(-MAX_SEEN);
      state.savedAt = this.now();
      await this.ctx.storage.set(key, state);
    });
    this.sent.delete(mark);
    if (dead) this.ctx.logger.error(`Rocket.Chat agent reply in room ${roomId} is now a dead letter: ${dead}`);
  }
}
