import type { IncomingMessage } from '../types/openwa';
import { phoneFromJid } from './jid.ts';
import type { TypebotConfig, NormalizedResponse, SessionState, Awaiting } from './typebot-types.ts';
import { TypebotHttpError } from './typebot-client.ts';
import type { TypebotClient, ContinueMessage } from './typebot-client.ts';
import { KEEP_ROW_MS, remember } from './session-store.ts';
import { deliver, gaveUp, sendPart, sleep, type DeliveryDeps } from './deliver.ts';
import { withHeldMedia } from './held-media.ts';
import { errorText } from './send-outcome.ts';
import { inScope, sessionKey } from './filters.ts';
import { renderResponse } from './render.ts';
import { mapReply, takesFile, takesSeveral, isFile, askAgain } from './reply-map.ts';
import { typedText } from './typed-text.ts';

export interface TurnDeps extends DeliveryDeps {
  cfg: TypebotConfig;
  client: TypebotClient;
  /** The `<phone>@c.us` behind a `@lid` id when OpenWA knows it, else the id itself. */
  canonicalId: (sessionId: string, id: string) => Promise<string>;
}

// From OpenWA 0.23.6 a Baileys session delivers, after it reconnects, what WhatsApp queued while it was
// disconnected, each message with its original send time. Five minutes is far above the clock skew
// between WhatsApp and the gateway and matches the host's own auto-reply age limit.
const LATE_AFTER_MS = 5 * 60_000;

const TOO_LONG = 'Sorry, that took too long. Please send a message to start again.';

// A flow may wait in a circle for something to be ready. After this many pauses it goes on with the contact's next
// message.
const MAX_PAUSES = 10;

// WhatsApp sends an album as one message per file, and only some gateways name the album. Files this close to each
// other belong together; Typebot's own WhatsApp integration waits as long.
const TOGETHER_MS = 3000;

// OpenWA ends a request after `timeoutMs` (the abort's own text) or gives up on the call; a proxy in front of Typebot
// answers with one of these statuses.
function timedOut(e: unknown): boolean {
  return e instanceof TypebotHttpError ? [408, 504, 524].includes(e.status) : /timed out|timeout|aborted/i.test(errorText(e));
}

// What Typebot answers when it has no session any more, or one that is not at a step with a file. Every other refusal
// of an upload is about the file and leaves the session as it is.
const SESSION_LOST = /can't find|session (?:not found|expired)|does not expect file upload/i;

// What to tell the contact about a failed upload; a refused file would be refused again.
function uploadProblem(e: unknown): [problem: string, request: string] {
  const { status, bodyText } = e instanceof TypebotHttpError ? e : { status: 0, bodyText: '' };
  if (/File type .* not allowed/.test(bodyText)) return ['That kind of file is not accepted here.', 'Please send a different one'];
  // The last one is what a storage behind an older Typebot answers.
  if (status === 413 || /exceeds the \d+|EntityTooLarge/.test(bodyText)) return ['That file is too large.', 'Please send a smaller one'];
  return ['Sorry, that upload failed.', 'Please try sending the file again'];
}

// The hook's way in. A file the chat's step does not take is let go here instead of waiting in memory for the
// chat's turn, and the others count toward the plugin's limit for as long as they are held.
export async function takeMessage(deps: TurnDeps, sessionId: string, source: string, msg: IncomingMessage): Promise<void> {
  const arrived = performance.now();
  if (!inScope(msg, source, deps.cfg.respondInGroups)) return;
  if (msg.media?.data) {
    const rows = await rowKeys(deps, sessionId, msg)
      .then(keys => Promise.all(keys.map(key => deps.store.get(key))))
      .catch(() => undefined); // unread: the step may take one
    if (rows && !rows.some(state => state?.awaiting && takesFile(state.awaiting, msg.type))) {
      msg = { ...msg, media: { ...msg.media, data: undefined } };
    }
  }
  return withHeldMedia(msg, held => handleTurn(deps, sessionId, source, held, arrived));
}

// One WhatsApp message → one Typebot turn. Runs under the per-key lock so concurrent messages from the same
// chat serialize (a concurrent continueChat would race the same server session row).
export async function handleTurn(
  deps: TurnDeps, sessionId: string, source: string, msg: IncomingMessage, arrived = performance.now(),
): Promise<void> {
  if (!inScope(msg, source, deps.cfg.respondInGroups)) return;
  const own = sessionKey(sessionId, msg);
  const { files, handled } = deps.store;
  const file = isFile(msg) ? { key: own, msg } : undefined;
  if (file) files.add(file);
  try {
    await deps.lock.run(deps.store.keyFor(own), async () => {
      const [key, former] = await rowKeys(deps, sessionId, msg);
      const turn = async () => {
        const id = `${sessionId}:${msg.id}`;
        if (msg.id && handled.has(id)) return; // delivered twice
        // Two lines typed in a row: the first is the answer, and the contact had not seen the next question yet when
        // writing the second. The same goes for one that came while the flow was ending; it does not start it again.
        const spent = (file && belongsToLastFile(deps, file)) || [own, key].some(k => deps.store.precedesQuestion(k, arrived));
        if (!spent) {
          if (former) await deps.store.move(former, key);
          await runTurn(deps, sessionId, key, msg);
        }
        if (msg.id) remember(handled, id, true);
      };
      await (former ? deps.lock.run(deps.store.keyFor(key), turn) : turn());
    });
  } finally {
    if (file) files.delete(file);
  }
}

// WhatsApp may name a person by a privacy id in one message and by the phone number in the next. Both get the row of the
// number, once OpenWA knows it. The second key is the one a flow that began before that has its row under.
async function rowKeys(deps: TurnDeps, sessionId: string, msg: IncomingMessage): Promise<string[]> {
  const own = sessionKey(sessionId, msg);
  const person = msg.isGroup ? msg.author! : msg.chatId;
  if (!person.endsWith('@lid')) return [own];
  // A lookup that fails, or no longer names the number, must not part the contact from the row under the number.
  const { numbers } = deps.store;
  const answer = await deps.canonicalId(sessionId, person).catch(() => person); // before OpenWA 0.8.7 there is no such call
  if (answer !== person) remember(numbers, `${sessionId}:${person}`, answer);
  const id = numbers.get(`${sessionId}:${person}`) ?? person;
  return id === person ? [own] : [own.slice(0, -person.length) + id, own];
}

// An album answers one step. The rest of it is left out, also when it comes in after the next question.
function belongsToLastFile({ store }: TurnDeps, file: { key: string; msg: IncomingMessage }): boolean {
  const last = store.lastFile.get(file.key);
  const { album, timestamp } = file.msg;
  const taken = !store.files.has(file); // a turn at a step for several files has sent it already
  const close = !!last && timestamp > 0 && Math.abs(timestamp - last.at) * 1000 <= TOGETHER_MS;
  if (!taken && !close && !(album && album.id === last?.album)) return false;
  noteFile(store, file.key, file.msg);
  return true;
}

function noteFile(store: TurnDeps['store'], key: string, msg: IncomingMessage): void {
  remember(store.lastFile, key, { album: msg.album?.id, at: msg.timestamp });
}

async function runTurn(deps: TurnDeps, sessionId: string, key: string, msg: IncomingMessage): Promise<void> {
  let state = await deps.store.get(key);
  const botKey = `${deps.cfg.apiHost}|${deps.cfg.publicId}`;
  if (state?.botKey && state.botKey !== botKey) state = null;
  if (state && msg.id && state.seenIds?.includes(msg.id)) return;
  const seenIds = msg.id
    ? [...(state?.seenIds ?? []).filter(id => id !== msg.id), msg.id].slice(-50)
    : state?.seenIds;
  if (state?.unsent && !(await gaveUp(deps, key, state.unsent))) {
    // The contact has not read all the bot said, so this is no answer to it. It brings the rest instead.
    state = { ...state, seenIds };
    if (!(await deliver(deps, key, state)) || state.awaiting.kind !== 'pause') return;
  }
  if (state?.unsent || state?.awaiting?.kind === 'unsupported') state = null;
  // When the contact wrote. `timestamp` is unix seconds; a missing, zero, negative, unrepresentable or
  // future one counts as now.
  const now = deps.now();
  const sent = new Date((msg.timestamp ?? 0) * 1000);
  const at = sent.getTime() > 0 ? Math.min(sent.getTime(), now) : now;
  // Idle is judged at the send time, so a reply typed during an outage still answers the step it saw.
  if (state && at - state.lastActivity > deps.cfg.sessionTimeoutMinutes * 60_000) state = null; // idle reset
  // Delivered late AND written well before the current step went out: the contact never saw that
  // prompt, so this is not its answer. index.ts has already claimed it; nothing is sent or stored.
  if (state && now - at > LATE_AFTER_MS && (state.askedAt ?? state.lastActivity) - at > LATE_AFTER_MS) return;

  let resp = await inTime(deps, ask(deps, sessionId, key, state, msg));
  // After a file that was refused or did not come through, another one of its album may still be the answer.
  if (isFile(msg) && (resp || !takesFile(state!.awaiting, msg.type))) noteFile(deps.store, sessionKey(sessionId, msg), msg);
  if (!resp) return stay(deps, key, { ...state!, seenIds });
  for (let pauses = 0; ; pauses++) {
    const { input, goOnAfterMs } = resp;
    const sid: string = resp.sessionId ?? state?.sessionId ?? '';
    const parts = renderResponse(resp);
    // The last bubble asks, and the prompt of the step only lists the options or says how to answer.
    const bubbles = renderResponse({ bubbles: resp.bubbles }).length;
    const left = state?.unsent; // of the part before the pause
    state = {
      sessionId: sid,
      awaiting: !sid ? ENDED : input ?? (goOnAfterMs === undefined ? ENDED : PAUSED),
      lastActivity: deps.now(),
      keepMs: Math.max(KEEP_ROW_MS, deps.cfg.sessionTimeoutMinutes * 60_000),
      botKey,
      seenIds,
      unsent: {
        ...(left ?? { ...recipient(sessionId, msg), since: deps.now() }),
        parts: [...(left?.parts ?? []), ...parts],
        afterQuestion: bubbles ? parts.length - bubbles : 0,
      },
    };
    await deliver(deps, key, state);
    if (state.awaiting.kind !== 'pause') return;
    if (pauses === MAX_PAUSES) return deps.log(`the flow paused ${pauses} times without a question; it goes on with the contact's next message`);
    await sleep(goOnAfterMs!);
    resp = await inTime(deps, deps.client.continueChat(sid));
  }
}

// Answered with a prompt; the step stays, and the time to answer runs from here.
function stay(deps: TurnDeps, key: string, state: SessionState): Promise<void> {
  return deps.store
    .set(key, { ...state, askedAt: state.askedAt ?? state.lastActivity, lastActivity: deps.now() })
    .catch(e => deps.log('typebot session state write failed', e));
}

const ENDED: Awaiting = { kind: 'unsupported', blockId: '', typeLabel: '' };
const PAUSED: Awaiting = { kind: 'pause', blockId: '' };

// Typebot goes on with a turn nobody waits for any more, so the next answer could land one step further. A response
// without an input ends the session here, and the contact's next message starts again.
async function inTime<T>(deps: TurnDeps, turn: Promise<T>): Promise<T | NormalizedResponse> {
  try {
    return await turn;
  } catch (e) {
    if (!timedOut(e)) throw e;
    deps.log('typebot took too long to answer; the flow starts again', e);
    return { bubbles: [{ kind: 'text', markdown: TOO_LONG }] };
  }
}

// In a group the reply quotes the sender's message, so that it is clear whom the bot answers.
function recipient(sessionId: string, msg: IncomingMessage): { sessionId: string; chatId: string; replyTo?: string } {
  return { sessionId, chatId: msg.chatId, replyTo: (msg.isGroup && msg.id) || undefined };
}

// Hands the message to Typebot and returns its turn, or null when the contact got a prompt and the step stays.
async function ask(
  deps: TurnDeps, sessionId: string, key: string, state: SessionState | null, msg: IncomingMessage,
): Promise<NormalizedResponse | null> {
  const start = () => deps.client.startChat({ prefilledVariables: deps.cfg.passContactVariables ? contactVars(msg) : undefined });
  // Start from the top: the triggering message begins the session, it is NOT consumed as an answer.
  if (!state) return start();

  const { awaiting } = state;
  // The prompt is only a hint, so a failure to send it changes nothing.
  const prompt = async (text: string): Promise<null> => {
    await sendPart(deps, recipient(sessionId, msg), { type: 'text', text }).catch(e => deps.log('failed to deliver a prompt', e));
    return null; // state stays intact so the user can retry
  };
  const batch = isFile(msg) && takesSeveral(awaiting, msg.type) ? await filesTogether(deps, sessionKey(sessionId, msg)) : [msg];
  const intents = batch.map(each => mapReply(awaiting, each));
  const uploads = intents.flatMap(each => (each.kind === 'file' || each.kind === 'audio' ? [each] : []));
  let message: ContinueMessage | undefined;
  let notice: string | undefined;
  if (uploads.length) {
    const results = await Promise.allSettled(uploads.map(file => deps.client.uploadFile(state.sessionId, awaiting.blockId, file)));
    const urls = results.flatMap(result => (result.status === 'fulfilled' ? [result.value] : []));
    const failure: unknown = results.find(result => result.status === 'rejected')?.reason;
    if (failure instanceof TypebotHttpError && SESSION_LOST.test(failure.bodyText)) {
      await deps.store.clear(key); // expired session -> restart from the top
      return start();
    }
    if (failure) deps.log('typebot upload failed', failure);
    if (!urls.length) return prompt(askAgain(awaiting, ...uploadProblem(failure)));
    if (urls.length < batch.length) notice = `Only ${urls.length} of your ${batch.length} files came through.`;
    // A `file input` block's answer IS the file: Typebot validates message.text as the URL (several with a comma
    // between them) and rejects an empty text with attachedFileUrls. Text inputs carry captions with attachments;
    // audio clips use their own message type so Typebot saves the URL in the audio variable.
    message = uploads.length === 1 && uploads[0].kind === 'audio'
      ? { type: 'audio', url: urls[0] }
      : awaiting.kind === 'file'
        ? { type: 'text', text: urls.join(', ') }
        : { type: 'text', text: batch.map(each => typedText(each).trim()).filter(Boolean).join('\n'), attachedFileUrls: urls };
  } else {
    const [intent] = intents;
    if (intent.kind === 'fallback') return prompt(intent.text);
    if (intent.kind === 'text') message = intent.message;
  }
  // A 'skip' leaves `message` undefined, which is how Typebot skips an optional file step.
  try {
    const resp = await deps.client.continueChat(state.sessionId, message);
    return notice ? { ...resp, bubbles: [{ kind: 'text', markdown: notice }, ...resp.bubbles] } : resp;
  } catch (e) {
    // Typebot itself refuses with JSON. A proxy may answer 404 with a page of its own while Typebot restarts.
    if (!(e instanceof TypebotHttpError && (e.status === 400 || e.status === 404) && e.bodyText.trimStart().startsWith('{'))) {
      if (!timedOut(e)) {
        await prompt('Sorry, that did not come through. Please send it again.');
        await stay(deps, key, state);
      }
      throw e;
    }
    await deps.store.clear(key); // expired session → restart from the top
    return start();
  }
}

// The files of the chat that are there once none has followed for a while, in the order they came.
async function filesTogether({ store }: TurnDeps, key: string): Promise<IncomingMessage[]> {
  const waiting = () => [...store.files].filter(file => file.key === key);
  let files = waiting();
  for (let before = 0; files.length > before; files = waiting()) {
    before = files.length;
    await sleep(TOGETHER_MS);
  }
  for (const file of files) store.files.delete(file);
  return files.map(file => file.msg);
}

function contactVars(msg: IncomingMessage): Record<string, string> {
  // `senderPhone` is assigned by the host AFTER the message:received chain has run, and only for @lid
  // senders — so at hook time it is ALWAYS unset and {{waNumber}} reached every flow empty. Verified on a
  // live 0.12.1 host: the same flow rendered `num=[628999000]` when called directly and `num=[]` through
  // this plugin. Read it first anyway (harmless, and correct if the host ever moves the resolution), then
  // fall back to the JID's user part, which for a plain @c.us chat IS the number.
  // A group message is keyed by `author`; `from`/`chatId` there is the group, not a person.
  const jid = msg.author ?? msg.from;
  return {
    waNumber: msg.senderPhone ?? phoneFromJid(jid),
    waName: msg.contact?.pushName ?? msg.contact?.name ?? '',
    waChatId: msg.chatId,
  };
}
