import {
  ChatGateway,
  ConfigStore,
  GroupState,
  InboundMessage,
  ParsedCommand,
  ParticipantState,
  Translation,
  Translator,
  TranslationLogger,
  CommandTarget,
  DetectResult,
} from './ports';
import { parseCommand } from './command.parser';
import {
  buildHelpText,
  displayName,
  formatCombinedReply,
  formatStatus,
  isOwnPost,
  personLabel,
} from './reply.formatter';
import { limitHostCalls } from '../host-calls.ts';
import { errorText, sendOutcomeUnknown } from '../send-outcome.ts';

export interface CoordinatorOptions {
  prefix: string;
  minLength: number;
  maxLength: number;
  denyReply: boolean;
  /** Post the unsolicited introduction into a group the first time this plugin sees a message there.
   *  Off unless the operator turns it on: the account running this plugin is usually a person's own
   *  WhatsApp, and enabling the plugin would otherwise announce it into every group that account is in. */
  announceInGroups: boolean;
}

// One token that is nothing but picture characters: pictographic base, skin-tone modifier, variation selector, the
// zero-width joiner that binds a composite emoji together, the two letters of a flag, the tag characters behind the
// flag of a region, or a keycap. A digit counts only as part of a keycap.
const EMOJI_RUN =
  /^(?:[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u{FE0F}\u{200D}\u{E0020}-\u{E007F}]|[0-9#*]\u{FE0F}?\u{20E3})+$/u;

// WhatsApp writes a mention as `@` and the digits of the member's id; only its own clients show a name there.
const MENTION = /(?<![\w./])@\d{6,}\b/g;

/** The words of a message: what language it is in, and whether there is anything to translate, is for them to say. */
const withoutMentions = (body: string): string => body.replace(MENTION, ' ').trim();

// LibreTranslate renamed three codes in 2025 and still takes the old ones. A group can hold both: a member learned
// before a backend update beside one learned after it, or a code an admin typed.
const RENAMED_LANGUAGES: Record<string, string> = { zh: 'zh-hans', zt: 'zh-hant', pb: 'pt-br' };

function sameLanguage(a: string, b: string): boolean {
  const key = (lang: string) => RENAMED_LANGUAGES[lang.toLowerCase()] ?? lang.toLowerCase();
  return key(a) === key(b);
}

/**
 * True when a message carries nothing worth translating: whitespace, links, emoji, or a mix.
 *
 * Scanned token by token rather than matched as one pattern. The previous form,
 * `/^(?:\s|\p{Emoji}|https?:\/\/\S+)+$/u`, backtracked catastrophically — `\p{Emoji}` matches ASCII
 * digits, `#` and `*` (they are keycap-sequence components), so it overlapped `\S+` in the URL branch
 * and every additional token multiplied the search space. 145 characters took seconds, and `maxLength`
 * allows 2000. `\p{Extended_Pictographic}` is the property that actually means "picture character",
 * which also stops a message of "1" from being classed as emoji and silently left untranslated.
 */
export function isUrlOrEmojiOnly(text: string): boolean {
  const tokens = text.split(/\s+/).filter((token) => token !== '');
  if (tokens.length === 0) return true;
  return tokens.every(
    (token) => token.startsWith('http://') || token.startsWith('https://') || EMOJI_RUN.test(token),
  );
}

/** Object keys that index the prototype chain rather than an own property; never valid as a wid. */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const NOOP_LOGGER: TranslationLogger = { debug: () => {}, info: () => {}, warn: () => {} };

/** Cap on the memoized `@lid` -> phone id table: more than the members of one group (1024), whose stored ids are
 *  all compared for one message when they arrive in the other form. */
const MAX_CANONICAL_WIDS = 5000;

/** How long an id the host could not map is not asked about again. A command asks again at once. */
const UNKNOWN_WID_MS = 60_000;

/** The same after a lookup that got no answer, which the next one may get. */
const NO_ANSWER_MS = 5_000;

/** Minimum gap between two `/tr help` answers in the same group. */
const HELP_COOLDOWN_MS = 60_000;

/** Cap on the per-group `/tr help` timestamps, mirroring MAX_CANONICAL_WIDS: one entry per group that
 *  has asked, evicted oldest-first rather than growing without limit. */
const MAX_HELP_ENTRIES = 500;
const MAX_TRANSLATE_CONCURRENCY = 4;

/** Messages at the backend at once, over all groups: one admitted is answered soon, however many wait. */
const MAX_MESSAGES_AT_BACKEND = 6;

/** A translation that has waited longer than this for the backend is dropped: the group has moved on. */
const MAX_WAIT_MS = 60_000;

/** Runs `fn` after everything queued under `key` before it, and forgets the key once its queue is empty. */
export function inTurn<T>(queues: Map<string, Promise<unknown>>, key: string, fn: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(fn);
  // A settled tail, so one rejection cannot wedge the queue.
  const tail = run.catch(() => {});
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}

async function mapSettled<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const out = new Array<PromiseSettledResult<R>>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const idx = next++;
      try {
        out[idx] = { status: 'fulfilled', value: await fn(items[idx]) };
      } catch (reason) {
        out[idx] = { status: 'rejected', reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return out;
}

/**
 * Compare two WhatsApp IDs tolerantly: exact match, or same user part ignoring
 * an `@domain` and any `:device` suffix (e.g. `123@c.us` === `123:7@c.us`).
 * Note: this does NOT bridge the LID (`@lid`) and phone (`@c.us`) namespaces —
 * those have different user numbers (see spec §16).
 */
function widEquals(a: string, b: string): boolean {
  if (a === b) return true;
  const userPart = (w: string): string => w.split('@')[0].split(':')[0];
  return userPart(a) === userPart(b);
}

const isLid = (wid: string): boolean => wid.endsWith('@lid');

export class TranslationCoordinator {
  /** `${sessionId}:${wid}` -> canonical `@c.us` wid, or null when the host could not resolve it at `at`, or gave no
   *  answer then (`failed`). */
  private readonly canonicalWids = new Map<string, { wid: string | null; at: number; failed: boolean }>();
  /** `${sessionId}:${chatId}` -> epoch ms of the last `/tr help` answer posted there. In memory and per
   *  coordinator, like the LibreTranslate circuit breaker: a rebuild or a disable/enable clears it,
   *  which at worst allows one extra answer. */
  private readonly helpAt = new Map<string, number>();
  /** Groups whose waiting translations are being dropped, so that one burst makes one warning. */
  private readonly behind = new Set<string>();
  private readonly atBackend = limitHostCalls((work: () => Promise<string | null>) => work(), MAX_MESSAGES_AT_BACKEND);

  constructor(
    private readonly translator: Translator,
    private readonly store: ConfigStore,
    private readonly gateway: ChatGateway,
    private readonly opts: CoordinatorOptions,
    private readonly logger: TranslationLogger = NOOP_LOGGER,
    private readonly locks = new Map<string, Promise<unknown>>(),
  ) {}

  /** True when handleMessage would run `msg` as a command, with the same gate and the same prefix. */
  isCommand(msg: InboundMessage): boolean {
    return (
      msg.isGroup &&
      !msg.fromMe &&
      !!msg.author &&
      !msg.isForwarded &&
      parseCommand(msg.body, this.opts.prefix) !== null
    );
  }

  async handleMessage(sessionId: string, msg: InboundMessage): Promise<{ swallow: boolean }> {
    if (!msg.isGroup || msg.fromMe || !msg.author) return { swallow: false };
    // Delivered long after it was sent (a reconnect replay): a translation would quote a message the
    // group has moved past, and a command could apply stale or out of order (a replay is dispatched
    // several at a time, not in send order). A command is still claimed so no responder answers it.
    if (msg.late) {
      this.logger.debug('message delivered late; not translated or run', { action: 'translation_skipped_late' });
      return { swallow: this.isCommand(msg) };
    }
    const arrivedAt = Date.now();
    const key = `${sessionId}:${msg.chatId}`;
    // Concurrent messages for the same group must not interleave load→mutate→save (lost updates /
    // duplicate announcements), so each such step takes its turn. The backend is asked outside of these turns:
    // a command is run at once, however many translations wait.
    const { swallow, translate } = await inTurn(this.locks, key, () => this.receive(sessionId, msg));
    if (translate) {
      // Translations wait for each other in a queue of their own, which keeps the replies in the order of the messages.
      const queue = `${key}:translations`;
      if (!this.locks.has(queue)) this.behind.delete(key);
      await inTurn(this.locks, queue, () => this.translateMessage(sessionId, msg, arrivedAt));
    }
    return { swallow };
  }

  /** The introduction and the commands. `translate` is true for a message that is to be translated. */
  private async receive(sessionId: string, msg: InboundMessage): Promise<{ swallow: boolean; translate: boolean }> {
    const state = await this.store.load(sessionId, msg.chatId);

    // Opt-in, and off by default. This is the only place the plugin speaks without being addressed,
    // and it fires per GROUP, so simply enabling the plugin used to post an introduction into every
    // group the account was in. `/tr help` gives anyone the same text on request.
    if (this.opts.announceInGroups && !state.announced) await this.introduce(state);

    const command = msg.isForwarded ? null : parseCommand(msg.body, this.opts.prefix);
    if (command) {
      await this.handleCommand(sessionId, msg, state, command);
      return { swallow: true, translate: false };
    }

    const words = withoutMentions(msg.body);
    const translatable =
      words.length >= this.opts.minLength &&
      words.length <= this.opts.maxLength &&
      !isUrlOrEmojiOnly(words) &&
      !isOwnPost(words, msg.quotes === true, this.knownLanguages(state));
    return { swallow: false, translate: state.active && translatable };
  }

  /** Post the introduction. A failure to post it must not cost the group the message that drew it. */
  private async introduce(state: GroupState): Promise<void> {
    const { sessionId, chatId } = state;
    state.announced = true;
    await this.store.save(state);
    try {
      await this.gateway.sendText(sessionId, chatId, buildHelpText(this.opts.prefix, state.active));
    } catch (err) {
      this.logger.warn('introduction not posted', {
        action: 'translation_introduction_failed',
        error: errorText(err),
      });
      // Posted on the next message instead, unless it may have gone out after all.
      if (!sendOutcomeUnknown(err)) {
        state.announced = false;
        await this.store.save(state).catch(() => {});
        return;
      }
    }
    this.helpDue(`${sessionId}:${chatId}`); // it is the help text, so a `/tr help` right behind it is answered
  }

  private async translateMessage(sessionId: string, msg: InboundMessage, arrivedAt: number): Promise<void> {
    const reply = await this.atBackend(() => this.translate(sessionId, msg, arrivedAt));
    if (!reply) return;
    // `/tr off` or `/tr ignore` may have run while the backend was working.
    const wanted = await this.locked(sessionId, msg, () => this.lookUp(sessionId, msg)).catch(() => true);
    if (wanted) await this.gateway.sendCombinedReply(sessionId, msg.chatId, msg.id, reply);
  }

  private locked<T>(sessionId: string, msg: InboundMessage, fn: () => Promise<T>): Promise<T> {
    return inTurn(this.locks, `${sessionId}:${msg.chatId}`, fn);
  }

  /** The group's state and the sender in it as they are now, or null when the message is not to be translated. */
  private async lookUp(
    sessionId: string,
    msg: InboundMessage,
  ): Promise<{ state: GroupState; senderKey: string; sender: ParticipantState | undefined } | null> {
    const state = await this.store.load(sessionId, msg.chatId);
    if (!state.active) return null;
    const senderKey = await this.resolveSenderKey(sessionId, state, msg);
    const sender = Object.hasOwn(state.participants, senderKey) ? state.participants[senderKey] : undefined;
    return sender?.enabled === false || this.mayBeIgnored(state, msg.author) ? null : { state, senderKey, sender };
  }

  /** Whether nobody can say now that the author is not an ignored member: the host did not answer who is behind an id. */
  private mayBeIgnored({ sessionId, participants }: GroupState, author: string): boolean {
    return Object.keys(participants).some(
      id =>
        !participants[id].enabled &&
        isLid(id) !== isLid(author) &&
        this.canonicalWids.get(`${sessionId}:${isLid(id) ? id : author}`)?.failed,
    );
  }

  /** The combined translations of a message, or null when there is nothing to post. */
  private async translate(sessionId: string, msg: InboundMessage, arrivedAt: number): Promise<string | null> {
    const key = `${sessionId}:${msg.chatId}`;
    if (Date.now() - arrivedAt > MAX_WAIT_MS) {
      if (!this.behind.has(key)) {
        this.behind.add(key);
        this.logger.warn('translations dropped after a minute of waiting; the backend is slower than the group', {
          action: 'translation_dropped_waiting',
        });
      }
      return null;
    }
    // The backend gets no text of an ignored member.
    if (!(await this.locked(sessionId, msg, () => this.lookUp(sessionId, msg)))) return null;

    let detected: DetectResult;
    try {
      detected = await this.translator.detect(withoutMentions(msg.body));
    } catch (err) {
      // Every backend failure lands here: an unreachable instance, a host that refused the fetch
      // because libretranslateUrl names something the allowlist does not admit, the SSRF guard blocking
      // a loopback address without SSRF_ALLOWED_HOSTS. This used to return with nothing recorded at
      // all, so a group that had simply stopped being translated left no trace of why.
      this.logger.warn('detect failed; message left untranslated', {
        action: 'translation_detect_failed',
        error: errorText(err),
      });
      return null;
    }

    // Digits, signs, a laugh: LibreTranslate answers `en` with a confidence of 0 when it recognises no language.
    if (detected.confidence === 0) {
      this.logger.debug('no language recognised; message left as it is', { action: 'translation_no_language' });
      return null;
    }

    const plan = await this.locked(sessionId, msg, () => this.learnAndPlan(sessionId, msg, detected.lang));
    if (!plan) return null;
    const { text, ...decision } = plan;
    const { source, targets } = decision;

    const settled = await mapSettled(targets, MAX_TRANSLATE_CONCURRENCY, t =>
      this.translator.translate(text, source, t),
    );
    const translations: Translation[] = [];
    settled.forEach((r, i) => {
      // A blank translation is dropped HERE, not at the send: the formatter prefixes each entry with a
      // flag + language code, so an empty value still renders a non-empty "🇪🇸 ES:" bubble that the
      // gateway's emptiness guard can never see. Dropping it here also keeps the decision log honest.
      if (r.status === 'fulfilled') {
        if (r.value.trim()) translations.push({ lang: targets[i], text: r.value });
      } else {
        this.logger.warn('translate call failed', {
          action: 'translation_translate_failed',
          source,
          target: targets[i],
          error: errorText(r.reason),
        });
      }
    });

    this.logger.debug('translate decision', {
      action: 'translation_decision',
      detected: detected.lang,
      ...decision,
      sent: translations.length,
    });

    return translations.length > 0 ? formatCombinedReply(translations) : null;
  }

  /**
   * Learn the sender's language from a message, and decide what is translated from and into which languages. The state
   * is read again for it: a command may have changed it while the backend was asked. Saved before anything is sent, so
   * that a reply the host refuses costs only the reply.
   */
  private async learnAndPlan(
    sessionId: string,
    msg: InboundMessage,
    detected: string,
  ): Promise<{
    text: string;
    source: string;
    senderLang: string | null;
    knownLangs: string[];
    targets: string[];
  } | null> {
    const found = await this.lookUp(sessionId, msg);
    if (!found) return null;
    const { state, senderKey } = found;
    // Forwarded text was written by someone else, so do not attribute its language to the sender.
    const sender = msg.isForwarded ? found.sender : this.ensureParticipant(state, senderKey);
    let stateChanged = false;
    // Record the pushName, but never overwrite a different existing value (a misrouted message
    // could otherwise poison the identity anchor).
    if (sender && msg.pushName && sender.pushName === undefined) {
      sender.pushName = msg.pushName;
      stateChanged = true;
    }
    if (sender && !msg.isForwarded) {
      this.applyLearning(sender, detected);
      stateChanged = true;
    }
    if (stateChanged) await this.remember(state);

    // Pick the effective source language. Detection misfires on short/colloquial text, often
    // returning a near-neighbour language (e.g. es misread as gl/ca), so for self-written messages
    // trust the detected code only when it names a language the group actually uses; otherwise fall
    // back to the sender's known language. Combined with excluding the sender's own language from
    // the targets below, this stops a self-written message ever being "translated" into its own
    // language (the duplicate/echo bug). A forwarded message is not in the forwarder's language, so
    // it keeps its detected source and includes the forwarder's language in the target set.
    const knownLangs = this.knownLanguages(state);
    const senderLang = sender?.lang ?? null;
    const known = knownLangs.some(l => sameLanguage(l, detected));
    const source = !msg.isForwarded && !known ? (senderLang ?? detected) : detected;

    // The sender never needs their own message translated back (this also guards against a detection misfire leaving
    // the source language in the target set).
    const foreign = knownLangs.filter(l => !sameLanguage(l, source));
    let targets = foreign.filter(l => msg.isForwarded || !senderLang || !sameLanguage(l, senderLang));
    if (targets.length === 0) {
      // Backstop: a real message detected in a known language must never be silently dropped due
      // to a sender/source mismatch (e.g. a misrouted @lid author keyed to the wrong participant).
      // Translate into every known language except the source, guaranteeing delivery.
      targets = foreign;
      if (targets.length === 0) {
        this.logger.debug('no targets; group speaks only the source language', {
          action: 'translation_no_targets',
          source,
        });
        return null;
      }
      this.logger.warn('target backstop engaged (possible misroute or cross-language write)', {
        action: 'translation_backstop',
        source,
        senderLang,
        targets,
      });
    }
    return { text: await this.withNames(state, msg), source, senderLang, knownLangs, targets };
  }

  /** The message with a name in place of each mention, so that neither the backend nor the group gets the number. */
  private async withNames(state: GroupState, msg: InboundMessage): Promise<string> {
    const names = new Map<string, string>();
    const tokens = [...new Set(msg.body.match(MENTION))];
    // Members the text does not name. OpenWA before 0.26.0 may give their phone number while the text holds the digits
    // of their `@lid`. The others were mentioned without a word about it, as bots do to reach a whole group.
    const unnamed = msg.mentionedIds.filter(id => !tokens.some(token => widEquals(id, token.slice(1))));
    for (const token of tokens) {
      const digits = token.slice(1);
      const wid =
        msg.mentionedIds.find(id => widEquals(id, digits)) ??
        (await this.findPerson(state.sessionId, unnamed, `${digits}@lid`));
      // Without a mention, "@150000" is a price or a phone number, and stays.
      if (wid) names.set(token, `@${displayName(await this.nameOf(state, wid)) || 'member'}`);
    }
    return msg.body.trim().replace(MENTION, token => names.get(token) ?? token);
  }

  /** The display name stored for the person behind `wid`, whichever form of their id it is stored under. */
  private async nameOf(state: GroupState, wid: string): Promise<string | undefined> {
    const key = await this.findPerson(state.sessionId, Object.keys(state.participants), wid);
    return key === undefined ? undefined : state.participants[key].pushName;
  }

  /** Save what a message taught. The translation does not depend on it, and the next message teaches it again. */
  private async remember(state: GroupState): Promise<void> {
    await this.store.save(state).catch((err: unknown) =>
      this.logger.warn('what a message taught was not saved', {
        action: 'translation_state_save_failed',
        error: errorText(err),
      }),
    );
  }

  /** Distinct languages currently spoken by enabled participants. */
  private knownLanguages(state: GroupState): string[] {
    const langs: string[] = [];
    for (const { enabled, lang } of Object.values(state.participants)) {
      if (enabled && lang && !langs.some(l => sameLanguage(l, lang))) langs.push(lang);
    }
    return langs;
  }

  /** 2-message debounce: a learned language only switches after a new language is seen twice in a row. */
  private applyLearning(p: ParticipantState, detected: string): void {
    p.samples++;
    p.seenAt = new Date().toISOString();
    if (p.source === 'pinned') return;
    if (p.lang && sameLanguage(p.lang, detected)) {
      p.pendingLang = undefined;
      return;
    }
    if (p.pendingLang && sameLanguage(p.pendingLang, detected)) {
      p.lang = detected;
      p.pendingLang = undefined;
    } else {
      p.pendingLang = detected;
      if (p.lang === null) p.lang = detected; // cold start: adopt immediately
    }
    p.updatedAt = new Date().toISOString();
  }

  /**
   * Resolve which participant a message belongs to: the author's id decides, whichever form it was stored in.
   *
   * The display name is free text and helps out in two cases only, both when exactly one other entry carries it.
   * whatsapp-web.js can misroute a group message's `@lid` author after a reconnect, so a known author who suddenly
   * writes under another member's name is taken for that member. And an author without an entry, whose id the host
   * cannot relate to the entry's, is taken for that member when one id is a `@lid` and the other a phone number: from
   * OpenWA 0.26.0 the same person can arrive in the other form, and may have asked not to be translated.
   */
  private async resolveSenderKey(sessionId: string, state: GroupState, msg: InboundMessage): Promise<string> {
    const { author, pushName } = msg;
    const keys = await this.storedKeys(sessionId, state, author);
    if (keys.some(key => key !== author)) {
      this.joinEntries(state, keys, author);
      await this.remember(state);
    }
    if (!pushName) return author;

    const own = keys.length > 0 ? state.participants[author] : undefined;
    if (own && (own.pushName === undefined || own.pushName === pushName)) return author;
    const matches = Object.keys(state.participants).filter(
      key => key !== author && state.participants[key].pushName === pushName,
    );
    if (matches.length === 1 && (own || (await this.maybeSamePerson(sessionId, matches[0], author)))) {
      this.logger.info('sender reconciled by pushName', {
        action: 'translation_sender_reconciled',
      });
      return matches[0];
    }
    if (matches.length > 1) {
      this.logger.debug('ambiguous pushName; not reconciling', {
        action: 'translation_pushname_ambiguous',
        candidates: matches.length,
      });
    }
    return author;
  }

  /** Keys of the entries stored for the person behind `wid`, in whichever form of their id. */
  private async storedKeys(sessionId: string, state: GroupState, wid: string): Promise<string[]> {
    const keys: string[] = [];
    for (const key of Object.keys(state.participants)) {
      if (await this.samePerson(sessionId, key, wid)) keys.push(key);
    }
    return keys;
  }

  /**
   * Make one entry, under `key`, of all those stored for one person. A command named them by number while their
   * messages carry the `@lid`, or the other way round: ignored in one is ignored, a pinned language beats a learned
   * one, and the later of two choices holds.
   */
  private joinEntries(state: GroupState, keys: string[], key: string): void {
    const entries = keys.map(k => state.participants[k]);
    const rank = (p: ParticipantState) => (p.source === 'pinned' ? 2 : p.lang ? 1 : 0);
    const when = (p: ParticipantState) => (p.source === 'pinned' ? p.updatedAt : (p.seenAt ?? p.updatedAt));
    const [kept] = [...entries].sort((a, b) => rank(b) - rank(a) || (when(a) < when(b) ? 1 : -1));
    for (const k of keys) delete state.participants[k];
    state.participants[key] = {
      ...kept,
      enabled: entries.every(p => p.enabled),
      pushName: kept.pushName ?? entries.find(p => p.pushName)?.pushName,
    };
  }

  private ensureParticipant(state: GroupState, wid: string): ParticipantState {
    if (UNSAFE_KEYS.has(wid)) {
      // A real WhatsApp id never equals a prototype key; refuse to index the map by it so a crafted
      // author/target can't read or write Object.prototype. Return a throwaway, non-persisted state.
      return { lang: null, source: 'learned', enabled: true, samples: 0, updatedAt: '' };
    }
    if (!Object.prototype.hasOwnProperty.call(state.participants, wid)) {
      state.participants[wid] = { lang: null, source: 'learned', enabled: true, samples: 0, updatedAt: '' };
    }
    return state.participants[wid];
  }

  private async handleCommand(
    sessionId: string,
    msg: InboundMessage,
    state: GroupState,
    cmd: ParsedCommand,
  ): Promise<void> {
    if (cmd.name === 'help') {
      // The only reply this plugin gives a user it has not authorized, so it is also the only command a
      // stranger can repeat to make the bot post into the group on every attempt: exactly the
      // amplification the denial reply below is opt-in (denyReply) in order to withhold. Answer once
      // per group per window. The command stays discoverable, which is all it is for, and repeating it
      // adds nothing the first answer did not already say.
      const key = `${sessionId}:${msg.chatId}`;
      if (!this.helpDue(key)) return;
      try {
        await this.gateway.sendText(sessionId, msg.chatId, buildHelpText(this.opts.prefix, state.active));
      } catch (err) {
        if (!sendOutcomeUnknown(err)) this.helpAt.delete(key);
        throw err;
      }
      return;
    }

    // Every state-changing command is authorized, with no self-serve exemption. `setlang`/`auto`
    // targeting yourself used to skip this block entirely, which contradicted all three shipped
    // descriptions of the plugin (README "every other command needs a group admin" and its per-command
    // table, and the manifest's "Admin-gated" that plugins.json publishes) and, because
    // parseCommand defaults an absent target to `me`, made the plain `<prefix> setlang es` form open
    // to anyone. The confirmation it sent is unconditional, so any member could draw a bot post into
    // the group on every attempt: the same amplification `help` is explicitly bounded against a few
    // lines up, but unbounded. Routing these through authorize is the fix rather than a second
    // cooldown, because with the default denyReply:false an unauthorized attempt now says nothing at
    // all, and it also puts the unvalidated-language write below behind an admin.
    // An admin list the host could not read counts as an empty one, the outcome a null group read
    // already gives. From OpenWA 0.23.6 a whatsapp-web.js read that outruns the protocol timeout throws
    // where it used to return null.
    const admins = await this.gateway.getGroupAdmins(sessionId, msg.chatId).catch((error: unknown) => {
      this.logger.warn('group admin lookup failed; no sender is recognized as an admin', {
        action: 'translation_admin_lookup_failed',
        error: errorText(error),
      });
      return [];
    });
    // Reading the group has just told the gateway which number is behind which `@lid`, so an id it could not map a
    // moment ago is asked about again.
    for (const [key, { wid }] of this.canonicalWids) if (wid === null) this.canonicalWids.delete(key);
    const adminOnly = cmd.name === 'grant' || cmd.name === 'revoke';
    const allowed = adminOnly ? admins : [...admins, ...state.delegatedControllers];
    if ((await this.findPerson(sessionId, allowed, msg.author)) === undefined) {
      // Reply on denial only when the operator opted in (denyReply). Default is silent, so an
      // unauthorized user spamming a restricted command can't amplify replies out of the group.
      if (this.opts.denyReply) {
        await this.gateway.sendText(
          sessionId,
          msg.chatId,
          adminOnly
            ? '⛔ Only group admins can use that command.'
            : '⛔ Only group admins or delegated users can use that command.',
        );
      }
      return;
    }

    let targetWid = this.resolveTarget(msg, cmd.target);
    // `revoke` also reaches someone who has left the group: it only looks for them among the controllers.
    if (targetWid && cmd.target && cmd.name !== 'revoke') {
      targetWid = await this.memberKey(state, targetWid, cmd.target.kind === 'number');
      if (!targetWid) {
        return this.replyError(
          sessionId,
          msg,
          "⚠️ I can't find that number in this group. Write it with the country code, or @mention the person instead.",
        );
      }
    }

    switch (cmd.name) {
      case 'status':
        // Behind the same gate as every other command. The participant table is this plugin's own
        // access-control state (who is ignored, who holds delegated control, the language learned for
        // each member), and answering any member on every attempt both published that roster and gave
        // back the amplification `/tr help` is bounded against above.
        await this.gateway.sendText(
          sessionId,
          msg.chatId,
          formatStatus(state, await this.translator.isHealthy(), await this.controllerLabels(state)),
        );
        return;
      case 'on':
        state.active = true;
        await this.confirm(sessionId, msg, '✅ Translation activated.', state);
        return;
      case 'off':
        state.active = false;
        await this.confirm(sessionId, msg, '✅ Translation deactivated.', state);
        return;
      case 'setlang': {
        if (!targetWid || !cmd.lang)
          return this.replyError(sessionId, msg, 'Usage: ' + this.opts.prefix + ' setlang <code> [me|@user|number]');
        const { lang } = cmd;
        const langs = await this.safeLanguages();
        const listed = langs?.find(l => sameLanguage(l, lang));
        if (langs && !listed) {
          return this.replyError(sessionId, msg, `Unsupported language "${lang}". Supported: ${langs.join(', ')}`);
        }
        const p = this.ensureParticipant(state, targetWid);
        p.lang = listed ?? lang;
        p.source = 'pinned';
        p.pendingLang = undefined;
        p.updatedAt = new Date().toISOString();
        p.seenAt = p.updatedAt;
        await this.confirm(sessionId, msg, `✅ Set ${await this.labelOf(state, targetWid)} to ${p.lang}.`, state);
        return;
      }
      case 'auto': {
        if (!targetWid) return this.replyError(sessionId, msg, this.targetHelp());
        const p = this.ensureParticipant(state, targetWid);
        p.source = 'learned';
        p.pendingLang = undefined;
        p.seenAt = new Date().toISOString();
        await this.confirm(sessionId, msg, `✅ ${await this.labelOf(state, targetWid)} set to auto-detect.`, state);
        return;
      }
      case 'ignore':
      case 'unignore': {
        if (!targetWid) return this.replyError(sessionId, msg, this.targetHelp());
        const p = this.ensureParticipant(state, targetWid);
        p.enabled = cmd.name === 'unignore';
        p.seenAt = new Date().toISOString();
        await this.confirm(
          sessionId,
          msg,
          `✅ ${cmd.name === 'ignore' ? 'Ignoring' : 'Including'} ${await this.labelOf(state, targetWid)}.`,
          state,
        );
        return;
      }
      case 'grant':
      case 'revoke': {
        if (!targetWid) return this.replyError(sessionId, msg, this.targetHelp());
        const held = state.delegatedControllers;
        if (cmd.name === 'grant') {
          if ((await this.findPerson(sessionId, held, targetWid)) === undefined) held.push(targetWid);
        } else {
          const kept: string[] = [];
          for (const c of held) if (!(await this.samePerson(sessionId, c, targetWid))) kept.push(c);
          if (kept.length === held.length) {
            return this.replyError(
              sessionId,
              msg,
              `⚠️ ${await this.labelOf(state, targetWid)} holds no control here. \`${this.opts.prefix} status\` lists who does; revoke them by @mention.`,
            );
          }
          state.delegatedControllers = kept;
        }
        await this.confirm(
          sessionId,
          msg,
          `✅ ${cmd.name === 'grant' ? 'Granted' : 'Revoked'} control for ${await this.labelOf(state, targetWid)}.`,
          state,
        );
        return;
      }
    }
  }

  private resolveTarget(msg: InboundMessage, target?: CommandTarget): string | null {
    if (!target || target.kind === 'me') return msg.author;
    if (target.kind === 'mention') return msg.mentionedIds[0] ?? null;
    // The member may be stored, and listed in the group, under a `@lid` instead: see memberKey.
    if (!target.number) return null;
    return `${target.number}@c.us`;
  }

  /**
   * The key a command's change is stored under: the entry the person has already, else their id. A number has to
   * belong to somebody in the group, or the change would be confirmed for a member nobody is; null when it does not.
   */
  private async memberKey(state: GroupState, wid: string, isNumber: boolean): Promise<string | null> {
    const { sessionId, chatId } = state;
    const keys = await this.storedKeys(sessionId, state, wid);
    if (keys.length > 0) {
      const key = keys.find(isLid) ?? keys[0];
      if (keys.length > 1) this.joinEntries(state, keys, key);
      return key;
    }
    if (!isNumber) return wid;
    const members = await this.gateway.getGroupMembers(sessionId, chatId).catch(() => null);
    if (!members) return wid; // the group cannot be read now, so nobody can say
    return (await this.findPerson(sessionId, members, wid)) ?? null;
  }

  private async labelOf(state: GroupState, wid: string): Promise<string> {
    return personLabel(wid, await this.nameOf(state, wid));
  }

  private async controllerLabels(state: GroupState): Promise<string[]> {
    const labels: string[] = [];
    for (const wid of state.delegatedControllers) labels.push(await this.labelOf(state, wid));
    return labels;
  }

  private async safeLanguages(): Promise<string[] | null> {
    try {
      return await this.translator.languages();
    } catch {
      return null; // can't validate — allow
    }
  }

  private async confirm(sessionId: string, msg: InboundMessage, text: string, state: GroupState): Promise<void> {
    await this.store.save(state);
    await this.gateway.sendText(sessionId, msg.chatId, text);
  }

  private replyError(sessionId: string, msg: InboundMessage, text: string): Promise<void> {
    return this.gateway.sendText(sessionId, msg.chatId, text);
  }

  private targetHelp(): string {
    return "⚠️ Couldn't identify that user. Target them by @mention, by phone number, or use 'me' for yourself.";
  }

  /**
   * Whether two ids name one person.
   *
   * WhatsApp hands the author of a group message a `@lid` privacy id, while the group participant list
   * comes back keyed `@c.us`. Those are different user numbers, so no amount of string normalization
   * relates them (see widEquals): a promoted admin simply failed every comparison, and a member ignored by
   * phone number went on being translated. So when the direct comparison finds nothing and one of the two is a
   * `@lid`, ask the host for its canonical `@c.us` identity and compare again. Two ids of the same kind with
   * different digits are two people, and cost no lookup.
   */
  private async samePerson(sessionId: string, a: string, b: string): Promise<boolean> {
    if (widEquals(a, b)) return true;
    if (isLid(a) === isLid(b)) return false;
    const canonical = await this.canonicalWid(sessionId, isLid(a) ? a : b);
    return canonical !== null && widEquals(canonical, isLid(a) ? b : a);
  }

  /** Whether two ids of different kinds could name one person, because the host cannot say who is behind the `@lid`. */
  private async maybeSamePerson(sessionId: string, a: string, b: string): Promise<boolean> {
    return isLid(a) !== isLid(b) && (await this.canonicalWid(sessionId, isLid(a) ? a : b)) === null;
  }

  /** The one of `ids` that names the person behind `wid`. The lookups are spent only when none matches as it is. */
  private async findPerson(sessionId: string, ids: string[], wid: string): Promise<string | undefined> {
    const direct = ids.find(id => widEquals(id, wid));
    if (direct !== undefined) return direct;
    for (const id of ids) {
      if (await this.samePerson(sessionId, id, wid)) return id;
    }
    return undefined;
  }

  /** True when a `/tr help` answer is due in `key` (`${sessionId}:${chatId}`), recording the send.
   *  Bounded the same way as {@link canonicalWid}: oldest-first eviction, never unbounded growth. */
  private helpDue(key: string): boolean {
    const now = Date.now();
    const last = this.helpAt.get(key);
    if (last !== undefined && now - last < HELP_COOLDOWN_MS) return false;
    this.helpAt.delete(key); // re-insert so iteration order tracks recency
    this.helpAt.set(key, now);
    if (this.helpAt.size > MAX_HELP_ENTRIES) {
      const oldest = this.helpAt.keys().next().value;
      if (oldest !== undefined) this.helpAt.delete(oldest);
    }
    return true;
  }

  /** Memoized {@link ChatGateway.resolveCanonicalWid}: a lid<->phone binding does not change. An id the host could
   *  not map reads as null for a minute only, because the gateway learns new pairs as it runs, and one it gave no
   *  answer for just long enough that one message does not ask for each member again. */
  private async canonicalWid(sessionId: string, wid: string): Promise<string | null> {
    const key = `${sessionId}:${wid}`;
    const hit = this.canonicalWids.get(key);
    if (hit && (hit.wid !== null || Math.abs(Date.now() - hit.at) < (hit.failed ? NO_ANSWER_MS : UNKNOWN_WID_MS)))
      return hit.wid;

    const answer = await this.gateway.resolveCanonicalWid(sessionId, wid).catch(() => undefined);
    const resolved = answer ?? null;
    // Bounded: evict oldest-first (Map preserves insertion order) rather than growing without limit in a busy
    // multi-group deployment.
    this.canonicalWids.delete(key);
    if (this.canonicalWids.size >= MAX_CANONICAL_WIDS) {
      const oldest = this.canonicalWids.keys().next().value;
      if (oldest !== undefined) this.canonicalWids.delete(oldest);
    }
    this.canonicalWids.set(key, { wid: resolved, at: Date.now(), failed: answer === undefined });
    return resolved;
  }
}
