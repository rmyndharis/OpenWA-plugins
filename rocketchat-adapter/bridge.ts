import { randomBytes } from 'node:crypto';
import type { IncomingMessage, PluginContext, WebhookRequest } from '../types/openwa';
import { RocketClient, RocketError } from './client.ts';
import { digest, stateKey, STATE_PREFIX, type Config } from './config.ts';
import { parseAgentEvent } from './protocol.ts';
import { KeyedAsyncLock } from './chat-lock.ts';
import { errorText } from './send-outcome.ts';

export const MAX_CHATS = 500;
export const MAX_PENDING = 500;
export const MAX_DEAD = 100;
/** The longest text of one message to Rocket.Chat; a default workspace lets an agent write 5,000 characters. */
const MAX_TEXT = 4096;
/** The longest text WhatsApp takes. */
const MAX_REPLY_TEXT = 65_536;
export const DEAD_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** A namespace nothing has written for this long keeps only its chat mappings. */
export const IDLE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_SEEN = 500;
export const MAX_ATTEMPTS = 5;
export const RELAY_CONCURRENCY = 4;
const RETRY_DELAY_MS = 10_000;
/** Rocket.Chat counts the calls of a caller per minute. Also the longest pause between two tries of a waiting text. */
const RATE_WINDOW_MS = 60_000;
/** How long a text waits for an agent, for the rate limit or for Rocket.Chat to come back. */
export const MAX_WAIT_MS = 7 * 24 * 60 * 60 * 1000;
export const UNREACHABLE = 'Rocket.Chat cannot be reached';
const NO_NAME = 'WhatsApp visitor';
interface ChatLink {
  chatId: string;
  token: string;
  roomId?: string;
  lastUsedAt?: number;
  /** Rocket.Chat has been told about the visitor for the current or the next room. */
  registered?: boolean;
  /** Short hashes of the name and the phone number it was told last. */
  nameHash?: string;
  phoneHash?: string;
}
interface Pending {
  id: string;
  chatId: string;
  text: string;
  name: string;
  attempts: number;
  nextAt: number;
  /** The room an earlier try may have put the text into, until the answer is known. */
  roomId?: string;
  /** When the text first had to wait; absent in state written before 0.1.11. */
  waitingSince?: number;
  failedAt?: number;
  /** Retained with dead letters so LRU eviction does not discard the credential needed for replay. */
  visitorToken?: string;
}
/** An agent reply on its way to WhatsApp. */
export interface Reply {
  id: string;
  roomId: string;
  chatId: string;
  /** Lets a reply go out after a restart, before anything has brought the settings of its session along. */
  sessionId: string;
  text: string;
  queuedAt: number;
  failedAt?: number;
}
export interface State {
  version: 1;
  links: ChatLink[];
  pending: Pending[];
  dead: Pending[];
  inboundSeen: string[];
  outboundSeen: string[];
  /** These two are absent in state written before 0.1.11. */
  outbound: Reply[];
  outboundDead: Reply[];
  maintenanceIds?: string[];
  /** When a bridge last wrote this namespace; absent in state written before 0.1.5. */
  savedAt?: number;
}
export interface MaintenanceResult {
  replayed: number;
  cleared: number;
  remaining: number;
}
const messageKey = (item: Pick<Pending, 'chatId' | 'id'>): string => JSON.stringify([item.chatId, item.id]);

/** The pause before the next try of something that has waited for `waited` ms. */
export const retryPause = (waited: number): number => Math.min(RATE_WINDOW_MS, Math.max(RETRY_DELAY_MS, waited / 4));

/** The dead letters that are kept: the newest, for a week, and only as many as `MAX_DEAD` of the usual size take up. */
export function freshDead<T extends { text: string; failedAt?: number }>(items: T[], now: number): T[] {
  let room = MAX_DEAD * MAX_TEXT;
  return items
    .filter((item) => (item.failedAt ?? now) >= now - DEAD_RETENTION_MS)
    .slice(-MAX_DEAD)
    .reverse()
    .filter((item) => (room -= item.text.length) >= 0)
    .reverse();
}

/**
 * A text in parts of at most `size` characters, cut after a space or line break where there is one and never inside a
 * character. Each part is a message of its own in the queue, so it is retried, recognised and kept in order like any
 * other. The first one keeps the id, by which a repeat of the whole text is known.
 */
function inParts(item: Pending, size: number): Pending[] {
  const part = new RegExp(`[^]{1,${size}}$|[^]{0,${size - 1}}\\s|[^]{1,${size}}(?![\\udc00-\\udfff])`, 'g');
  return [...item.text.matchAll(part)]
    .filter(([text]) => text.trim())
    .map(({ 0: text, index }, i) => ({ ...item, id: i ? `${item.id}/${index}` : item.id, text }));
}

function isSessionScopeRefusal(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /may not fetch|is not activated for session|not allowed for session/i.test(msg);
}

/** The conversation was closed or deleted, or the visitor removed, since the last text. */
const roomLost = (err: unknown): boolean =>
  err instanceof RocketError && ['room-closed', 'invalid-room', 'invalid-token'].includes(err.refusal ?? '');

/** What a relay waits for, or undefined when waiting changes nothing. */
function waitReason(err: unknown): string | undefined {
  if (!(err instanceof RocketError)) return undefined;
  // A proxy in front of a Rocket.Chat that restarts may answer 404: the routes used here exist on every workspace.
  if ([0, 404, 408].includes(err.status) || err.status >= 500) return UNREACHABLE;
  if (err.status === 429) return 'Rocket.Chat limits the calls per minute';
  if (err.refusal === 'no-agent-online') return 'no agent is online';
  return undefined;
}

// Rooms already reported as unknown, over all bridges, so a busy one is one log line.
const reportedRooms = new Set<string>();
const MAX_REPORTED_ROOMS = 1000;

/** A privacy id (@lid) is NOT a phone number. Only real phone JID domains may supply phone. */
export function phoneFromChat(chatId: string): string | undefined {
  const match = /^(\d+)(?::\d+)?@(c\.us|s\.whatsapp\.net)$/.exec(chatId);
  return match ? `+${match[1]}` : undefined;
}

// One lock per namespace, shared by every Bridge, the Outbox and expireStates, so neither a retention sweep nor a
// bridge of a retired configuration generation overwrites another's write.
export const stateLock = new KeyedAsyncLock();

function readable(state: State): boolean {
  state.outbound ??= [];
  state.outboundDead ??= [];
  return (
    state.version === 1 &&
    [state.links, state.pending, state.dead, state.inboundSeen, state.outboundSeen].every(Array.isArray)
  );
}

export async function readState(storage: PluginContext['storage'], key: string, now: number): Promise<State | null> {
  const state = await storage.get<State>(key);
  if (!state) return null;
  if (!readable(state)) throw new Error('Unsupported Rocket.Chat state; refusing to reset stored mappings');
  // Additive migration of preview state. Old dead letters get a full retention window on first write.
  for (const dead of state.dead) {
    dead.failedAt ??= now;
    dead.visitorToken ??= state.links.find((link) => link.chatId === dead.chatId)?.token;
  }
  return state;
}

/** What a namespace has queued and has given up, in both directions. */
export async function queueStatus(
  storage: PluginContext['storage'],
  key: string,
  now: number,
): Promise<{ pending: number; dead: number }> {
  const state = await stateLock.run(key, () => readState(storage, key, now));
  if (!state) return { pending: 0, dead: 0 };
  return {
    pending: state.pending.length + state.outbound.length,
    dead: state.dead.length + state.outboundDead.length,
  };
}

export class Bridge {
  // Only short storage reads/writes hold the namespace's state lock. Provider I/O never does.
  private readonly key: string;
  /** The messages that are being handled. */
  users = 0;
  /** What the last read or write has shown: whether there is a state, and whether it holds nothing queued or given up. */
  private stored = false;
  private empty = false;
  private readonly client: RocketClient;
  private activeWorkers = 0;
  private readonly workers = new Set<Promise<void>>();
  private readonly busyChats = new Set<string>();
  private readonly pins = new Map<string, number>();
  /** Why each waiting text waits, by message key. */
  private readonly waiting = new Map<string, string>();
  constructor(
    private readonly ctx: PluginContext,
    private readonly config: Config,
    private readonly assertCurrent: () => void,
    private readonly now: () => number = Date.now,
    private readonly fetchFn: PluginContext['net']['fetch'] = (url, init) => ctx.net.fetch(url, init),
    private readonly onScopeRefusal?: () => void,
    /** Told about the chats for which agent replies have been stored. */
    private readonly onReplies: (chatIds: string[]) => void = () => {},
  ) {
    this.key = stateKey(config);
    this.client = new RocketClient(async (url, init) => {
      this.assertCurrent();
      try {
        return await this.fetchFn(url, { ...init, sessionId: this.config.sessionId });
      } catch (err) {
        if (isSessionScopeRefusal(err)) this.onScopeRefusal?.();
        // The host names the address in some of its errors, and the query of an address holds the visitor token.
        throw new RocketError(errorText(err).replace(/\?\S*/g, ''), 0);
      }
    }, config);
  }

  /** Whether nothing is lost when it is dropped until its session's next message or webhook. */
  get idle(): boolean {
    return !this.users && this.empty;
  }

  private async read(): Promise<State> {
    const { storage } = this.ctx;
    const state = await readState(storage, this.key, this.now());
    // Before OpenWA 0.41.4 a read that failed answers null like a missing key. A new state would replace all mappings.
    if (!state && (this.stored || (await storage.list(this.key)).includes(this.key)))
      throw new Error('Rocket.Chat state could not be read');
    this.note(state);
    return (
      state ?? {
        version: 1,
        links: [],
        pending: [],
        dead: [],
        inboundSeen: [],
        outboundSeen: [],
        outbound: [],
        outboundDead: [],
      }
    );
  }

  private note(state: State | null): void {
    this.stored = state !== null;
    this.empty = !state?.pending.length && !state?.dead.length && !state?.outboundDead.length;
  }

  private pruneDead(state: State): number {
    const count = () => state.dead.length + state.outboundDead.length;
    const before = count();
    state.dead = freshDead(state.dead, this.now());
    state.outboundDead = freshDead(state.outboundDead, this.now());
    return before - count();
  }

  /** `late` is for what comes in while the settings are saved: nobody sends it again, and its queue is this one. */
  private mutate<T>(change: (state: State) => T, late = false): Promise<T> {
    return stateLock.run(this.key, async () => {
      if (!late) this.assertCurrent();
      const state = await this.read();
      let removed = this.pruneDead(state);
      const result = change(state);
      removed += this.pruneDead(state);
      if (!late) this.assertCurrent();
      state.savedAt = this.now();
      await this.ctx.storage.set(this.key, state);
      this.note(state);
      if (removed) this.ctx.logger.warn(`Rocket.Chat dead-letter retention removed ${removed} expired/oldest item(s)`);
      return result;
    });
  }

  private pin(chatId: string): void {
    this.pins.set(chatId, (this.pins.get(chatId) ?? 0) + 1);
  }
  private unpin(chatId: string): void {
    const count = (this.pins.get(chatId) ?? 1) - 1;
    if (count) this.pins.set(chatId, count);
    else this.pins.delete(chatId);
  }

  private ensureLink(state: State, chatId: string, token?: string): ChatLink {
    let link = state.links.find((item) => item.chatId === chatId);
    if (link) {
      if (token && token !== link.token)
        throw new Error('A newer visitor mapping exists; old dead letter cannot be replayed automatically');
    } else {
      if (state.links.length >= MAX_CHATS) {
        const candidate = state.links
          .filter(
            (item) =>
              !this.pins.has(item.chatId) &&
              ![...state.pending, ...state.outbound].some((queued) => queued.chatId === item.chatId),
          )
          .sort((a, b) => (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0))[0];
        if (!candidate)
          throw new Error('Rocket.Chat mappings are all pinned by pending/in-flight work; retry after work completes');
        state.links = state.links.filter((item) => item !== candidate);
      }
      link = { chatId, token: token ?? randomBytes(32).toString('hex') };
      state.links.push(link);
    }
    link.lastUsedAt = this.now();
    return link;
  }

  async enqueue(message: IncomingMessage): Promise<void> {
    await this.mutate((state) => {
      if (
        state.inboundSeen.includes(messageKey(message)) ||
        [...state.pending, ...state.dead].some((item) => messageKey(item) === messageKey(message))
      )
        return;
      const { id, chatId, body } = message;
      const name = String(message.contact?.pushName || message.contact?.name || NO_NAME)
        .slice(0, 100)
        .replace(/[\ud800-\udbff]$/, '');
      const waitingSince = this.now();
      const parts = inParts({ id, chatId, text: body, name, attempts: 0, nextAt: 0, waitingSince }, MAX_TEXT);
      // Dead letters have their own bounded retention and never consume live queue capacity.
      if (state.pending.length + parts.length > MAX_PENDING)
        throw new Error('Rocket.Chat pending queue is full; inbound message was not queued');
      this.ensureLink(state, chatId);
      state.pending.push(...parts);
    }, true);
  }

  /** A config request id makes a repeated save/boot idempotent. No network calls in maintenance. */
  async maintenance(action: 'replay' | 'clear', requestId: string): Promise<MaintenanceResult> {
    const chatIds: string[] = [];
    const result = await this.mutate((state) => {
      const retained = () => state.dead.length + state.outboundDead.length;
      if ((state.maintenanceIds ?? []).includes(requestId)) return { replayed: 0, cleared: 0, remaining: retained() };
      let replayed = 0;
      let cleared = 0;
      if (action === 'clear') {
        cleared = retained();
        state.dead = [];
        state.outboundDead = [];
      } else {
        const remaining: Pending[] = [];
        for (const dead of state.dead) {
          if (state.inboundSeen.includes(messageKey(dead))) {
            cleared++;
            continue;
          }
          if (
            state.pending.length >= MAX_PENDING ||
            state.pending.some((item) => messageKey(item) === messageKey(dead))
          ) {
            remaining.push(dead);
            continue;
          }
          const current = state.links.find((link) => link.chatId === dead.chatId);
          // Do not silently repoint a pinned, ambiguous delivery at a new visitor/room. One that is not pinned was
          // refused, so it can go wherever the contact's conversation is now.
          if (
            dead.roomId &&
            (!dead.visitorToken ||
              (current && current.token !== dead.visitorToken) ||
              (current?.roomId && current.roomId !== dead.roomId))
          ) {
            remaining.push(dead);
            continue;
          }
          try {
            const link = this.ensureLink(state, dead.chatId, current ? undefined : dead.visitorToken);
            if (!link.roomId && dead.roomId) link.roomId = dead.roomId;
          } catch {
            remaining.push(dead);
            continue;
          }
          state.pending.push({ ...dead, attempts: 0, nextAt: 0, waitingSince: this.now(), failedAt: undefined });
          replayed++;
        }
        state.dead = remaining;
        for (const { failedAt: _, ...reply } of state.outboundDead.splice(0, MAX_PENDING - state.outbound.length)) {
          state.outbound.push({ ...reply, queuedAt: this.now() });
          chatIds.push(reply.chatId);
          replayed++;
        }
      }
      state.maintenanceIds = [...(state.maintenanceIds ?? []), requestId].slice(-100);
      return { replayed, cleared, remaining: retained() };
    });
    if (chatIds.length) this.onReplies(chatIds);
    return result;
  }

  /** Drain due work with bounded concurrency; FIFO within each chat, never across unrelated chats. */
  async pump(): Promise<void> {
    while (this.activeWorkers >= RELAY_CONCURRENCY) {
      this.assertCurrent();
      if (!this.workers.size) break;
      await Promise.race(this.workers).catch(() => {});
    }
    const slots = RELAY_CONCURRENCY - this.activeWorkers;
    if (slots <= 0) return;
    this.activeWorkers += slots;
    const attempted = new Set<string>();
    let failed = false;
    const next = () =>
      stateLock.run(this.key, async () => {
        try {
          this.assertCurrent();
          if (attempted.size >= MAX_PENDING) {
            this.activeWorkers--;
            return undefined;
          }
          const state = await this.read();
          const firstChats = new Set<string>();
          for (const item of state.pending) {
            if (firstChats.has(item.chatId)) continue;
            firstChats.add(item.chatId);
            if (this.busyChats.has(item.chatId) || attempted.has(messageKey(item)) || item.nextAt > this.now()) continue;
            attempted.add(messageKey(item));
            this.busyChats.add(item.chatId);
            this.pin(item.chatId);
            return item.chatId;
          }
          this.activeWorkers--;
          return undefined;
        } catch (err) {
          this.activeWorkers--;
          throw err;
        }
      });
    const worker = async () => {
      for (;;) {
        const chatId = await next();
        if (!chatId) return;
        try {
          await this.deliver(chatId);
        } catch {
          failed = true;
        } finally {
          this.busyChats.delete(chatId);
          this.unpin(chatId);
        }
      }
    };
    const batch = Array.from({ length: slots }, () => {
      const promise = worker();
      this.workers.add(promise);
      return promise.finally(() => {
        this.workers.delete(promise);
      });
    });
    const results = await Promise.allSettled(batch);
    if (failed || results.some((result) => result.status === 'rejected'))
      throw new Error('Rocket.Chat relay failed; message retained in pending/dead-letter storage');
  }

  private async deliver(chatId: string): Promise<void> {
    const snapshot = await this.mutate((state) => {
      const pending = state.pending.find((item) => item.chatId === chatId);
      const link = state.links.find((item) => item.chatId === chatId);
      if (!pending || !link) throw new Error('Rocket.Chat pending message has no visitor mapping');
      link.lastUsedAt = this.now();
      return { pending: structuredClone(pending), link: structuredClone(link) };
    });
    const { pending, link } = snapshot;
    const externalId = `owa${digest(JSON.stringify([this.key, pending.chatId, pending.id])).slice(0, 24)}`;
    try {
      if (!pending.roomId || !(await this.posted(link.token, pending.roomId, externalId))) {
        pending.roomId = undefined;
        try {
          await this.post(pending, link, externalId);
        } catch (err) {
          if (!roomLost(err)) throw err;
          link.roomId = undefined;
          link.registered = undefined;
          await this.post(pending, link, externalId);
        }
      }
      await this.complete(pending);
    } catch (err) {
      if (err instanceof RocketError && err.refusal === 'message-length-exceeds-character-limit') {
        const limit = await this.client.textLimit().catch(() => Infinity);
        if (limit < pending.text.length) {
          await this.mutate((state) => {
            state.pending = state.pending.flatMap((item) =>
              messageKey(item) === messageKey(pending) ? inParts({ ...item, roomId: undefined }, limit) : [item],
            );
          });
          return this.deliver(chatId);
        }
      }
      const waits = waitReason(err);
      // Only an answer of Rocket.Chat that waiting does not change uses up one of the attempts.
      const refused = err instanceof RocketError && !waits;
      const dead = await this.mutate((state) => {
        const current = state.pending.find((item) => messageKey(item) === messageKey(pending));
        if (!current) return false;
        const now = this.now();
        current.roomId = pending.roomId;
        if (refused) current.attempts++;
        else current.waitingSince ??= now;
        const waited = now - (current.waitingSince ?? now);
        if (refused ? current.attempts >= MAX_ATTEMPTS : waited >= MAX_WAIT_MS) {
          state.pending = state.pending.filter((item) => messageKey(item) !== messageKey(current));
          state.dead.push({ ...current, failedAt: now, visitorToken: link.token });
          return true;
        }
        if (refused) current.nextAt = now + RETRY_DELAY_MS * current.attempts;
        else if (err instanceof RocketError && err.status === 429) current.nextAt = now + RATE_WINDOW_MS;
        else current.nextAt = now + retryPause(waited);
        return false;
      });
      if (!waits || dead) {
        this.waiting.delete(messageKey(pending));
        throw new Error('Rocket.Chat relay failed; message retained');
      }
      if (!this.waitingFor().includes(waits)) {
        const cause = waits === UNREACHABLE ? ` (${errorText(err)})` : '';
        this.ctx.logger.warn(`Rocket.Chat relay waits: ${waits}${cause}; the messages stay queued and are tried again`);
      }
      this.waiting.set(messageKey(pending), waits);
    }
  }

  /** What the queued messages of this bridge wait for, each reason once. */
  waitingFor(): string[] {
    return [...new Set(this.waiting.values())];
  }

  /** Whether an earlier try whose answer got lost did put the text into the room. */
  private async posted(token: string, roomId: string, externalId: string): Promise<boolean> {
    try {
      return await this.client.contains(token, roomId, externalId);
    } catch (err) {
      if (roomLost(err)) return false;
      throw err;
    }
  }

  private async post(pending: Pending, link: ChatLink, externalId: string): Promise<void> {
    if (link.roomId) {
      // A new name or number is not worth holding the text back for; the next message brings it again.
      await this.register(pending, link).catch(() => {});
    } else {
      await this.register(pending, link);
      link.roomId = await this.client.room(link.token);
    }
    const roomId = link.roomId;
    await this.mutate((state) => {
      const current = state.pending.find((item) => messageKey(item) === messageKey(pending));
      const mapping = state.links.find((item) => item.chatId === link.chatId);
      if (!current || !mapping || mapping.token !== link.token)
        throw new Error('Rocket.Chat mapping changed during relay');
      current.roomId = roomId;
      Object.assign(mapping, link, { lastUsedAt: this.now() });
    });
    pending.roomId = roomId;
    try {
      await this.client.message(link.token, roomId, externalId, pending.text);
    } catch (err) {
      // Refused, so the text is not in the room and the next try need not look for it there.
      if (err instanceof RocketError && err.status >= 400 && err.status < 500) pending.roomId = undefined;
      throw err;
    }
  }

  /** Tells Rocket.Chat about the visitor when they are new or their name or number is, never for every message. */
  private async register(pending: Pending, link: ChatLink): Promise<void> {
    const name = pending.name === NO_NAME ? undefined : pending.name;
    const phone = await this.visitorPhone(link.chatId);
    const hash = (value: string) => digest(JSON.stringify([link.chatId, value])).slice(0, 16);
    const nameHash = name ? hash(name) : link.nameHash;
    const phoneHash = phone ? hash(phone) : link.phoneHash;
    if (link.registered && nameHash === link.nameHash && phoneHash === link.phoneHash) return;
    // The name goes along only when it is new, so one an agent corrected stays. A visitor Rocket.Chat has no name for,
    // for example one that was removed there, gets the contact's again, or the placeholder.
    let visitor = await this.client.visitor(link.token, nameHash === link.nameHash ? undefined : name, phone);
    if (!visitor.named) visitor = await this.client.visitor(visitor.token, pending.name);
    const before = link.token;
    Object.assign(link, { token: visitor.token, registered: true, nameHash, phoneHash });
    await this.mutate((state) => {
      const mapping = state.links.find((item) => item.chatId === link.chatId);
      if (!mapping || mapping.token !== before) throw new Error('Rocket.Chat mapping changed during relay');
      Object.assign(mapping, link);
      for (const item of [...state.pending, ...state.dead]) {
        if (item.chatId === link.chatId && item.visitorToken === before) item.visitorToken = link.token;
      }
    });
  }

  private async visitorPhone(chatId: string): Promise<string | undefined> {
    const direct = phoneFromChat(chatId);
    if (direct || !chatId.endsWith('@lid')) return direct;
    // Only authoritative phone JIDs are accepted. Contact.number may contain the LID digits.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        (async () => {
          const canonical = await this.ctx.engine.canonicalChatId(this.config.sessionId, chatId);
          const cached = phoneFromChat(canonical);
          if (cached) return cached;
          const contact = await this.ctx.engine.getContactById(this.config.sessionId, chatId);
          if (!contact || typeof contact !== 'object' || !('id' in contact)) return undefined;
          return typeof contact.id === 'string' ? phoneFromChat(contact.id) : undefined;
        })(),
        new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), 1500); }),
      ]);
    } catch {
      return undefined; // An unavailable phone lookup must not interrupt text delivery.
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async complete(pending: Pending): Promise<void> {
    await this.mutate((state) => {
      state.pending = state.pending.filter((item) => messageKey(item) !== messageKey(pending));
      const id = messageKey(pending);
      state.inboundSeen = [...state.inboundSeen.filter((item) => item !== id), id].slice(-MAX_SEEN);
    });
    this.waiting.delete(messageKey(pending));
  }

  async webhook(req: WebhookRequest): Promise<void> {
    if (!req.verified || req.sessionId !== this.config.sessionId)
      throw new Error('Webhook must be verified and bound to the configured session');
    const event = parseAgentEvent(req.body);
    if (!event || !event.messages.length) return;
    const chatId = await stateLock.run(this.key, async () => {
      const state = await this.read();
      const links = state.links.filter((item) => item.token === event.visitorToken);
      // While a text of the contact is queued its room may just be opening, and a bot can answer there before
      // Rocket.Chat has told us the room. Otherwise the room must match: the visitor may also be using the website widget.
      const link =
        links.find((item) => item.roomId === event.roomId) ??
        links.find((item) => state.pending.some((pending) => pending.chatId === item.chatId));
      return link?.chatId;
    });
    if (!chatId) return this.reportUnknownRoom(event.roomId);
    await this.mutate((state) => {
      const link = state.links.find((item) => item.chatId === chatId);
      if (link) link.lastUsedAt = this.now();
      for (const { id: messageId, text } of event.messages) {
        const id = JSON.stringify([event.roomId, messageId]);
        if (state.outboundSeen.includes(id) || [...state.outbound, ...state.outboundDead].some((item) => item.id === id))
          continue;
        if (text.length > MAX_REPLY_TEXT) {
          const room = `Rocket.Chat agent reply in room ${event.roomId}`;
          this.ctx.logger.warn(`${room} is not sent: WhatsApp takes ${MAX_REPLY_TEXT} characters at most`);
          continue;
        }
        const queued = state.outbound.reduce((sum, reply) => sum + reply.text.length, text.length);
        if (state.outbound.length >= MAX_PENDING || queued > MAX_PENDING * MAX_TEXT)
          throw new Error('Rocket.Chat reply queue is full; agent reply was not queued');
        const { sessionId } = this.config;
        state.outbound.push({ id, roomId: event.roomId, chatId, sessionId, text, queuedAt: this.now() });
      }
    }, true);
    this.onReplies([chatId]);
  }

  /** The workspace posts every agent reply here, those of its website widget included. */
  private reportUnknownRoom(roomId: string): void {
    const id = JSON.stringify([this.key, roomId]);
    if (reportedRooms.has(id)) return;
    if (reportedRooms.size >= MAX_REPORTED_ROOMS) reportedRooms.clear();
    reportedRooms.add(id);
    this.ctx.logger.warn(
      `Rocket.Chat agent reply not delivered: room ${roomId} is no known chat of this WhatsApp session. That is normal ` +
        'for a room of the website widget. If it belongs to another WhatsApp session: a workspace serves one session only',
    );
  }
}

/**
 * Retention for every namespace in storage, including those of an origin, department or session no longer
 * configured, which no bridge touches again: deletes dead letters older than DEAD_RETENTION_MS, and empties the
 * queues and delivery history of a namespace nothing has written for IDLE_RETENTION_MS. Its chat mappings stay
 * until uninstall: an agent can answer an old room at any time, a reply without its mapping is dropped, and a
 * quiet session's namespace cannot be told from a retired one here. The sweep's own writes do not count as
 * activity. `onReplies` is told about the chats with queued agent replies, such as those a restart left behind.
 */
export async function expireStates(
  storage: PluginContext['storage'],
  now: number,
  onReplies: (key: string, chatIds: string[]) => void = () => {},
): Promise<{ dead: number; idle: number }> {
  let dead = 0;
  let idle = 0;
  for (const key of (await storage.list(STATE_PREFIX)).filter((k) => k.startsWith(STATE_PREFIX))) {
    await stateLock.run(key, async () => {
      const state = await storage.get<State>(key);
      // A shape this version cannot read is left alone, as the bridge leaves it.
      if (!state || !readable(state)) return;
      const legacy = !Number.isFinite(state.savedAt);
      if (!legacy && now - (state.savedAt as number) > IDLE_RETENTION_MS) {
        const lists = [
          state.pending,
          state.dead,
          state.inboundSeen,
          state.outboundSeen,
          state.outbound,
          state.outboundDead,
        ];
        if (!lists.some((list) => list.length)) return;
        for (const list of lists) list.length = 0;
        await storage.set(key, state);
        idle++;
        return;
      }
      if (state.outbound.length) onReplies(key, state.outbound.map((reply) => reply.chatId));
      let stamped = false;
      for (const item of state.dead) {
        if (typeof item.failedAt !== 'number' || !Number.isFinite(item.failedAt)) {
          item.failedAt = now;
          stamped = true;
        }
      }
      const count = () => state.dead.length + state.outboundDead.length;
      const before = count();
      state.dead = freshDead(state.dead, now);
      state.outboundDead = freshDead(state.outboundDead, now);
      if (!legacy && !stamped && count() === before) return;
      dead += before - count();
      if (legacy) state.savedAt = now; // the idle clock of state written before savedAt existed starts now
      await storage.set(key, state);
    });
  }
  return { dead, idle };
}
