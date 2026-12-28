import type { PluginConversationsCapability, ConversationSendEnvelope } from '../types/openwa';
import type { OutgoingPart, SessionState, Unsent } from './typebot-types.ts';
import type { SessionStore } from './session-store.ts';
import type { KeyedAsyncLock } from './chat-lock.ts';
import { sendWhenFree } from './host-calls.ts';
import { errorText, sendOutcomeUnknown } from './send-outcome.ts';

export interface DeliveryDeps {
  store: SessionStore;
  lock: KeyedAsyncLock;
  conversations: PluginConversationsCapability;
  now: () => number;
  log: (m: string, e?: unknown) => void;
}

export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const GIVE_UP_MS = 24 * 60 * 60 * 1000;
const SENDS_PER_SESSION = 8;

// Refusals that a later attempt would meet again, those of a file included. The part is left out, or the chat would
// stay stuck behind it.
const FINAL =
  /^(?:(?:Message sending|Outbound message) blocked\b|A message:sending handler |WhatsApp reports recipient |Recipient |\S+ (?:names no WhatsApp account|is not an id )|Destination address |url must be |Media |Base64 media |The picture )/;
const QUOTE_GONE = /^Message \S+ not found/;

/**
 * Stores the row and sends what it holds unsent, in order. Typebot waits at the next step already, so each part stays
 * in the row until it is out: after a refusal or a restart the contact still gets the question before anything is
 * taken as its answer. False when WhatsApp takes nothing at the moment; the rest then waits for the timer or for the
 * contact's next message.
 */
export async function deliver(deps: DeliveryDeps, key: string, state: SessionState): Promise<boolean> {
  const { waiting } = deps.store;
  let writeFailed = false;
  const save = async () => {
    if (!state.unsent?.parts.length) delete state.unsent;
    try {
      // Without an input the flow has ended or stands at a step WhatsApp cannot show: the next message starts again.
      if (state.unsent || state.awaiting.kind !== 'unsupported') await deps.store.set(key, state);
      else await deps.store.clear(key);
    } catch (e) {
      // A rejected write (the host rejects every `set` once the plugin is at its storage quota) must not swallow the
      // parts: the server has already advanced. The store goes on with its copy in memory.
      if (!writeFailed) deps.log('typebot session state write failed; delivering this turn anyway', e);
      writeFailed = true;
    }
  };

  await save();
  while (state.unsent) {
    const { afterMs, ...part } = state.unsent.parts[0];
    if (afterMs) await sleep(afterMs);
    if (deps.store.closed) return false;
    let out = performance.now(); // with an unknown outcome the contact may have had it from the start
    try {
      await sendPart(deps, state.unsent, part);
      out = performance.now();
    } catch (err) {
      if (!sendOutcomeUnknown(err) && !FINAL.test(errorText(err))) {
        if (!waiting.has(key)) deps.log(`${state.unsent.parts.length} part(s) of a turn wait until WhatsApp takes messages again`, err);
        waiting.delete(key); // to the end: the next round starts with another chat
        waiting.set(key, state.unsent.sessionId);
        return false;
      }
      // A media part can fail on its own (unreachable mediaHost, host media path); the text that follows must not
      // fall silent with it. A part that may have gone out is not repeated.
      deps.log(`failed to deliver a ${part.type} part of this turn; continuing with the rest`, err);
    }
    state.unsent.parts.shift();
    if (state.unsent.parts.length === state.unsent.afterQuestion) deps.store.noteAsked(key, out);
    state.lastActivity = deps.now(); // the time to answer runs from the moment the question is out
    await save();
  }
  waiting.delete(key);
  if (state.awaiting.kind === 'unsupported') deps.store.noteAsked(key, performance.now());
  return true;
}

export async function sendPart(deps: DeliveryDeps, to: Pick<Unsent, 'sessionId' | 'chatId' | 'replyTo'>, part: OutgoingPart): Promise<void> {
  const envelope: ConversationSendEnvelope = { sessionId: to.sessionId, chatId: to.chatId, ...part };
  // Only text parts carry the quote: OpenWA rejects replyTo on a media envelope (the engine media path can't quote).
  if (part.type === 'text' && to.replyTo) {
    try {
      await sendWhenFree(() => deps.conversations.send({ ...envelope, replyTo: to.replyTo }));
      return;
    } catch (err) {
      // The sender took the message back, or it is out of WhatsApp Web's reach. Nothing went out with it.
      if (!QUOTE_GONE.test(errorText(err))) throw err;
      delete to.replyTo;
    }
  }
  await sendWhenFree(() => deps.conversations.send(envelope));
}

/** True once a turn has waited for a day: the row goes, since nobody has seen the question its session stands at. */
export async function gaveUp(deps: DeliveryDeps, key: string, unsent: Unsent): Promise<boolean> {
  if (deps.now() - unsent.since <= GIVE_UP_MS) return false;
  deps.log('a turn could not be sent for a day; the conversation starts again with the next message');
  deps.store.waiting.delete(key);
  await deps.store.clear(key);
  return true;
}

/**
 * One round over the chats with unsent parts. Every refused send costs the gateway a log line, so each WhatsApp
 * session is tried with one chat, and the others follow only when that one gets through.
 */
export async function deliverWaiting(deps: DeliveryDeps): Promise<void> {
  const bySession = new Map<string, string[]>();
  for (const [key, sessionId] of deps.store.waiting) bySession.set(sessionId, [...(bySession.get(sessionId) ?? []), key]);
  await Promise.all(
    [...bySession.values()].map(async keys => {
      let open = true;
      const next = async () => {
        const key = keys.shift()!;
        const sent = await resume(deps, key).catch(e => {
          deps.log('sending a waiting turn failed', e);
          return false;
        });
        open &&= sent;
      };
      const work = async () => {
        while (open && keys.length) await next();
      };
      await next();
      await Promise.all(Array.from({ length: SENDS_PER_SESSION }, work));
    }),
  );
}

function resume(deps: DeliveryDeps, key: string): Promise<boolean> {
  return deps.lock.run(deps.store.keyFor(key), async () => {
    const state = await deps.store.get(key);
    if (!state?.unsent) {
      deps.store.waiting.delete(key); // the contact's own message got it out
      return true;
    }
    for (const part of state.unsent.parts) delete part.afterMs; // it has waited for a minute or longer
    return (await gaveUp(deps, key, state.unsent)) || deliver(deps, key, state);
  });
}
