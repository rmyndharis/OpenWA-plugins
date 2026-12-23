import type { PluginContext } from '../types/openwa';
import { foldCase } from './fold-case.ts';
import { sendWhenFree } from './host-calls.ts';
import { latinDigits } from './latin-digits.ts';
import { errorText, sendOutcomeUnknown } from './send-outcome.ts';
import { boundStorageKey } from './storage-key.ts';

export interface FlowNode {
  text: string;
  options?: Record<string, FlowNode>;
}

export interface SessionFlow {
  trigger: string; // e.g. "hi"; empty string = any message triggers
  greeting: string;
  options?: Record<string, FlowNode>;
}

export interface UserState {
  path: string[];
  lastActive: number;
  completed?: boolean;
  consumed?: Record<string, { t: number; handled: boolean }>;
  /**
   * CONSECUTIVE unmatched inputs at the current node, reset by any valid choice. Absent on a state
   * written before this field existed, which reads as 0.
   *
   * A miss refreshes `lastActive` like any other turn, because the bot has just re-prompted with the
   * menu and must honour the answer to it. What stops that from keeping a flow alive forever is this
   * counter, not a frozen clock: see MAX_MISSES.
   */
  misses?: number;
}

/** What a contact is shown while replies to them are on their way. */
interface Turn {
  replies: number;
  /** The position of the last menu that may have reached them, or null for none. */
  seen: UserState | null;
  /** The position stored last. */
  written: UserState;
}

const samePosition = (a: UserState | null, b: UserState): boolean =>
  JSON.stringify([a?.path, a?.lastActive, a?.completed, a?.misses]) ===
  JSON.stringify([b.path, b.lastActive, b.completed, b.misses]);

// NFC, because a letter with an accent can be typed as one character or as two.
const fold = (text: string): string => foldCase(text.normalize('NFC'));
const foldWithDigits = (text: string): string => latinDigits(fold(text));

/** The option that `input` names: spelled exactly, else in another case, else with the digits of another script. */
function chosenKey(options: FlowNode['options'], input: string): string | undefined {
  // Own keys only: `input` must not match an inherited Object.prototype name such as "constructor".
  const keys = Object.keys(options ?? {});
  const named = (as: (text: string) => string) => keys.find(key => as(key) === as(input));
  return named(text => text) ?? named(fold) ?? named(foldWithDigits);
}

export class FlowEngine {
  private static readonly TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes state expiration
  private static readonly DEDUP_TTL_MS = 3 * 24 * 60 * 60 * 1000;
  /**
   * Consecutive misses before the flow is dropped, silently, and the contact has to re-trigger.
   *
   * Every miss draws an "Invalid option" reply, so without a bound the flow answers a contact who has
   * stopped following the menu on every message, forever: refreshing `lastActive` on a miss meant the
   * TTL could never fire for the one contact it exists to release, and against an auto-replying peer
   * the two bots held each other open indefinitely. Bounding the misses is what closes that, and it
   * does so without the cure being worse than the disease: freezing the clock instead would expire a
   * flow between the bot's re-prompt and the contact's correct answer to it, so the bot would ask for
   * a choice and then ignore it.
   */
  private static readonly MAX_MISSES = 3;
  private static readonly MAX_CONSUMED = 200;
  /**
   * From OpenWA 0.23.6 a Baileys session delivers, after it reconnects, what WhatsApp queued while it
   * was disconnected, each message with its original send time. Five minutes is far above clock skew
   * between WhatsApp and the gateway and matches the host's own auto-reply age limit.
   */
  private static readonly LATE_AFTER_MS = 5 * 60_000;
  /** Per (session,chat) promise chain serializing the state read→write. Self-evicts when drained. */
  private static readonly locks = new Map<string, Promise<unknown>>();
  private static readonly replyTails = new Map<string, Promise<void>>();
  private static readonly turns = new Map<string, Turn>();

  /**
   * Process an incoming message and send auto-replies according to `flow` (the resolved per-session
   * config). Returns true if the message was consumed (a reply was queued, or it arrived late inside an
   * open flow), false otherwise. Serializes per (session, conversation) so concurrent messages for the
   * same conversation can't interleave the state read→write.
   *
   * `actor` scopes the flow state to a participant: in a group, pass the sender so each member walks
   * their own menu (a group chat is shared by many people); in a 1:1 chat leave it undefined so the
   * state key is just the chatId (unchanged). Replies always go to `chatId`.
   *
   * `sentAt` is the message's own send time in unix seconds; missing or invalid reads as now.
   */
  public static async processMessage(
    context: PluginContext,
    flow: SessionFlow,
    sessionId: string,
    chatId: string,
    messageBody: string,
    messageId: string,
    actor?: string,
    sentAt?: number,
  ): Promise<boolean> {
    const conversation = actor ? `${chatId}|${actor}` : chatId;
    const stateKey = boundStorageKey(`state__${sessionId}__${conversation}`.replace(/:/g, '_'), '_');
    return this.withLock(stateKey, () =>
      this.processLocked(context, flow, sessionId, chatId, stateKey, messageBody, messageId, sentAt),
    );
  }

  private static async withLock<T>(lockKey: string, work: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(lockKey) ?? Promise.resolve();
    const run = prev.then(work);
    const tail = run.catch(() => {});
    this.locks.set(lockKey, tail);
    try {
      return await run;
    } finally {
      if (this.locks.get(lockKey) === tail) this.locks.delete(lockKey);
    }
  }

  private static consumed(state: UserState | null, now: number): NonNullable<UserState['consumed']> {
    return Object.fromEntries(Object.entries(state?.consumed ?? {})
      .filter(([, entry]) => entry && Number.isFinite(entry.t) && typeof entry.handled === 'boolean'
        && now - entry.t < this.DEDUP_TTL_MS));
  }

  /** Expire abandoned positions without discarding unexpired consumed message IDs. */
  public static async sweepExpired(context: PluginContext): Promise<number> {
    const keys = (await context.storage.list('state__')).filter(k => k.startsWith('state__'));
    const expired = (s: UserState | null): boolean =>
      !!s && (!Number.isFinite(s.lastActive) || Date.now() - s.lastActive > this.TIMEOUT_MS);
    let removed = 0;
    for (const k of keys) {
      if (!expired(await context.storage.get<UserState>(k))) continue;
      await this.withLock(k, async () => {
        const state = await context.storage.get<UserState>(k);
        if (!expired(state)) return;
        const now = Date.now();
        const consumed = this.consumed(state, now);
        if (Object.keys(consumed).length) {
          const alreadyCompacted =
            state!.completed === true &&
            Array.isArray(state!.path) &&
            state!.path.length === 0 &&
            state!.misses === undefined &&
            Number.isFinite(state!.lastActive) &&
            Object.keys(state!.consumed ?? {}).length === Object.keys(consumed).length;
          if (!alreadyCompacted) {
            const lastActive = Number.isFinite(state!.lastActive) ? state!.lastActive : now;
            await context.storage.set(k, { path: [], lastActive, completed: true, consumed });
          }
        } else {
          await context.storage.delete(k);
          removed++;
        }
      });
    }
    return removed;
  }

  private static queueReply(
    context: PluginContext,
    sessionId: string,
    chatId: string,
    messageId: string,
    text: string,
    stateKey: string,
    seen: UserState | null,
    written: UserState,
  ): void {
    const turn = this.turns.get(stateKey) ?? { replies: 0, seen, written };
    turn.replies++;
    turn.written = written;
    this.turns.set(stateKey, turn);
    const key = `${sessionId}__${chatId}`;
    // Keep delivery order without holding the state lock or the host's five-second hook dispatch.
    const run = (this.replyTails.get(key) ?? Promise.resolve())
      .then(() => sendWhenFree(() => context.messages.reply(sessionId, chatId, messageId, text)))
      .then(() => true, err => {
        context.logger.error('chat-flow: reply failed', errorText(err));
        return sendOutcomeUnknown(err);
      })
      .then(mayHaveArrived => this.settle(context, stateKey, turn, written, mayHaveArrived));
    this.replyTails.set(key, run);
    void run.finally(() => {
      if (this.replyTails.get(key) === run) this.replyTails.delete(key);
    });
  }

  /**
   * Take the outcome of a reply into account. After one that certainly was not sent the contact still looks at
   * an earlier menu, so the stored position goes back to it: their next answer would otherwise be matched
   * against a menu they never got. That waits until none of their replies is on its way any more.
   */
  private static async settle(
    context: PluginContext,
    stateKey: string,
    turn: Turn,
    written: UserState,
    mayHaveArrived: boolean,
  ): Promise<void> {
    if (mayHaveArrived) turn.seen = written;
    turn.replies--;
    if (turn.seen === turn.written) {
      this.turns.delete(stateKey);
      return;
    }
    await this.withLock(stateKey, async () => {
      if (turn.replies > 0) return; // Another reply is on its way, and this runs again after it.
      this.turns.delete(stateKey);
      const stored = await context.storage.get<UserState>(stateKey);
      // Not when a later message ended the flow without a reply.
      if (!samePosition(stored, turn.written)) return;
      await context.storage.set(stateKey, {
        ...(turn.seen ?? { path: [], completed: true }),
        lastActive: turn.written.lastActive,
        consumed: stored!.consumed,
      });
    }).catch(err => context.logger.error('chat-flow: could not go back to the earlier menu', errorText(err)));
  }

  private static async processLocked(
    context: PluginContext,
    flow: SessionFlow,
    sessionId: string,
    chatId: string,
    stateKey: string,
    messageBody: string,
    messageId: string,
    sentAt: number | undefined,
  ): Promise<boolean> {
    // No log line on an ordinary path: since OpenWA 0.31.0 the worker admits 198 lines per 10 s whatever their
    // level, so a backlog of messages would crowd out the error line of a reply that really failed.
    const input = messageBody.trim();
    const stored = await context.storage.get<UserState>(stateKey);
    const now = Date.now();
    const consumed = this.consumed(stored, now);
    if (Object.hasOwn(consumed, messageId)) return consumed[messageId].handled;
    let state =
      stored &&
      typeof stored === 'object' &&
      !stored.completed &&
      Number.isFinite(stored.lastActive) &&
      now - stored.lastActive <= this.TIMEOUT_MS &&
      Array.isArray(stored.path) &&
      stored.path.every((p): p is string => typeof p === 'string')
        ? { ...stored, path: [...stored.path] }
        : null;
    const save = async (next: UserState | null, handled: boolean): Promise<UserState> => {
      const merged = Object.entries({ ...consumed, [messageId]: { t: now, handled } });
      const cappedConsumed =
        merged.length > this.MAX_CONSUMED
          ? Object.fromEntries(
              merged
                .sort((a, b) => (a[0] === messageId ? 1 : b[0] === messageId ? -1 : a[1].t - b[1].t))
                .slice(-this.MAX_CONSUMED),
            )
          : Object.fromEntries(merged);
      const written = next ?? { path: [], lastActive: now, completed: true };
      await context.storage.set(stateKey, { ...written, consumed: cappedConsumed });
      return written;
    };
    const answer = async (next: UserState | null, text: string): Promise<true> => {
      const written = await save(next, true);
      this.queueReply(context, sessionId, chatId, messageId, text, stateKey, state, written);
      return true;
    };
    // A message written more than LATE_AFTER_MS before the menu on screen, and delivered that late, was
    // never typed at that menu: a backlog from a disconnect. Matched here it would walk into sub-menus
    // the contact never saw or spend the miss budget. Claim it without a reply so no sibling answers it.
    const sent = new Date((sentAt ?? 0) * 1000);
    const at = sent.getTime() > 0 ? sent.getTime() : Date.now();
    if (state && Date.now() - at > this.LATE_AFTER_MS && state.lastActive - at > this.LATE_AFTER_MS) {
      await save(state, true);
      return true;
    }

    const trigger = flow.trigger.trim();
    const isTriggerWord = trigger !== '' && foldWithDigits(input) === foldWithDigits(trigger);

    let currentNode: FlowNode = { text: flow.greeting, options: flow.options };
    if (state && !isTriggerWord) {
      for (const key of state.path) {
        if (!currentNode.options || !Object.hasOwn(currentNode.options, key)) {
          state = null;
          break;
        }
        currentNode = currentNode.options[key];
      }
    }

    // If no active flow state, check if we should start one
    if (!state) {
      if (trigger !== '' && !isTriggerWord) {
        if (stored) {
          if (Object.keys(consumed).length) {
            const alreadyCompacted =
              stored.completed === true &&
              Array.isArray(stored.path) &&
              stored.path.length === 0 &&
              stored.misses === undefined &&
              Number.isFinite(stored.lastActive) &&
              Object.keys(stored.consumed ?? {}).length === Object.keys(consumed).length;
            if (!alreadyCompacted) {
              const lastActive = Number.isFinite(stored.lastActive) ? stored.lastActive : now;
              await context.storage.set(stateKey, { path: [], lastActive, completed: true, consumed });
            }
          } else await context.storage.delete(stateKey);
        }
        return false;
      }
      // Store the state BEFORE the greeting goes out. A write that fails after a delivered greeting
      // leaves the flow unstarted, and with the documented empty `trigger` the next message reads as
      // another first message and greets again: one outbound message per inbound message, uncapped.
      // The other order is self-healing: `settle` takes the state back when the greeting certainly was not
      // sent, and otherwise the fallback at the bottom of this method repeats the greeting text.
      return answer({ path: [], lastActive: now }, flow.greeting);
    }

    // If trigger word is received while in flow, restart the flow
    if (isTriggerWord) return answer({ path: [], lastActive: now }, flow.greeting);

    const key = chosenKey(currentNode.options, input);
    if (key !== undefined) {
      const nextNode = currentNode.options![key];
      const hasOptions = nextNode.options && Object.keys(nextNode.options).length > 0;
      // Record the move before the reply goes out, for the same reason as the greeting above. Sending a
      // sub-menu the stored path never moved to means the contact's next answer is matched against the
      // menu they were shown a level up, where the same key usually names a different option.
      return answer(
        // Progress resets the misses: the budget is per stall, not per flow. A leaf ends the flow.
        hasOptions ? { ...state, path: [...state.path, key], lastActive: Date.now(), misses: 0 } : null,
        nextNode.text,
      );
    } else if (!currentNode.options || Object.keys(currentNode.options).length === 0) {
      // The resolved node is a leaf with no way forward (config changed under the user). End the flow
      // instead of looping "Invalid option" forever; the next trigger starts cleanly.
      context.logger.debug('[FlowEngine] Resolved node is a dead leaf (config changed). Ending flow.');
      await save(null, false);
      return false;
    } else {
      const misses = (typeof state.misses === 'number' && Number.isFinite(state.misses) && state.misses >= 0 ? state.misses : 0) + 1;
      if (misses >= FlowEngine.MAX_MISSES) {
        // Budget spent: end the flow WITHOUT another reply. This is the bound on the runaway, so it
        // must not itself send, or two bots would still trade one message per flow forever.
        context.logger.debug('[FlowEngine] Miss budget spent. Ending flow silently.');
        await save(null, false);
        return false;
      }
      const invalidMsg = `Invalid option. Please choose one of the available options:\n\n${currentNode.text}`;
      // Recorded BEFORE the reply, like every other branch here: a reply that goes out against a miss
      // the store never counted is a miss that never expires the budget.
      return answer({ ...state, misses, lastActive: Date.now() }, invalidMsg);
    }
  }
}
