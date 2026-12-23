import type { TestContext } from 'node:test';
import ChatwootAdapter from '../index.ts';
import { hostMappings } from './host-mappings.ts';
import type { ConversationSendEnvelope, HookContext, HookHandler, IncomingMessage, PluginContext, WebhookHandler } from '../../types/openwa';

export const TICK = 30_000;
export const RINA = '62811@c.us';
export const BUDI = '62822@c.us';

export type Answer = { status: number; body?: string } | 'no answer';
interface Post {
  id: number; created_at?: number; source_id?: string; content: string; message_type: string; file?: string;
  content_attributes?: { in_reply_to_external_id?: string };
  /** The message of the thread it answers. */
  quoted?: string;
}

export const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

let worlds = 0;
/**
 * The plugin as a whole, between a gateway and a Chatwoot that keep what they have over a restart of the plugin. Its
 * timers and the clock stand still but for `wait`.
 */
export function pluginWorld(t: TestContext) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_800_000_000_000 });
  const data = new Map<string, unknown>();
  const rows: NonNullable<Parameters<typeof hostMappings>[1]> = [];
  const contacts: Array<{ id: number; identifier: string }> = [];
  const conversations = new Map<number, { contact: number; status: string; thread: Post[] }>();

  const w = {
    data,
    /** The gateway's mapping table. */
    rows,
    /** The state each chat is in for the other plugins, by session and chat. */
    handover: {} as Record<string, string>,
    config: { baseUrl: `https://chat${++worlds}.example.com`, apiToken: 'token', accountId: 3, inboxId: 7 } as Record<string, unknown>,
    /** What Chatwoot answers instead of doing its work. */
    refuse: null as ((method: string, path: string, body: string) => Answer | null | undefined) | null,
    /** What becomes of the answer to a request Chatwoot has done. */
    lose: null as ((method: string, path: string, body: string) => boolean) | null,
    lookup: async (_sessionId: string, chatId: string): Promise<string> => chatId,
    /** What WhatsApp has of each chat, and how the engine reads it. */
    history: new Map<string, IncomingMessage[]>(),
    readHistory: async (chatId: string, limit: number, _media: boolean): Promise<IncomingMessage[]> => (w.history.get(chatId) ?? []).slice(-limit),
    /** The most bytes the host lets the plugin store. */
    quota: Infinity,
    /** How many seconds the clock of Chatwoot is slow. */
    slow: 0,
    requests: [] as string[],
    /** What agents sent to WhatsApp. */
    sent: [] as Array<ConversationSendEnvelope & { id: string }>,
    log: [] as string[],
    contacts,
    conversations,
    /** The newest id Chatwoot has given anything. */
    lastId: 0,
    threads: () => [...conversations.values()].map(c => c.thread.map(p => p.content)),
    /** The one thread of a chat: `[quoted message] text<file>`. */
    thread: (chatId: string): string[] =>
      (conversationOf(chatId)?.[1].thread ?? []).map(p => `${p.quoted === undefined ? '' : `[${p.quoted}] `}${p.content}${p.file ? `<${p.file}>` : ''}`),
    plugin: new ChatwootAdapter(),
  };
  const conversationOf = (chatId: string) => {
    const contact = contacts.find(c => c.identifier === chatId)?.id;
    const own = [...conversations].filter(([, c]) => c.contact === contact);
    if (own.length > 1) throw new Error(`${chatId} has ${own.length} conversations`);
    return own[0];
  };

  const parsePost = (body: string | Uint8Array): Omit<Post, 'id'> => {
    if (typeof body === 'string') return JSON.parse(body) as Post;
    const raw = Buffer.from(body).toString('latin1');
    const field = (name: string) => new RegExp(`name="${name}"\\r\\n\\r\\n([^]*?)\\r\\n--`).exec(raw)?.[1];
    const text = Buffer.from(field('content') ?? '', 'latin1').toString();
    return {
      content: text, message_type: field('message_type')!, source_id: field('source_id'), file: /filename="([^"]*)"/.exec(raw)?.[1],
      content_attributes: { in_reply_to_external_id: field('content_attributes\\[in_reply_to_external_id\\]') },
    };
  };
  const chatwoot = (method: string, path: string, query: URLSearchParams, body: string | Uint8Array): { status: number; body: string } => {
    const json = (value: unknown, status = 200) => ({ status, body: JSON.stringify(value) });
    const part = path.split('/').slice(1); // e.g. conversations 12 messages
    const contact = (c: { id: number; identifier: string }) => ({ ...c, contact_inboxes: [{ inbox: { id: 7 }, source_id: `src${c.id}` }] });
    if (path === '/contacts/search') return json({ payload: contacts.filter(c => c.identifier === query.get('q')).map(contact) });
    if (method === 'POST' && path === '/contacts') {
      contacts.push({ id: ++w.lastId, identifier: (JSON.parse(String(body)) as { identifier: string }).identifier });
      return json({ payload: { contact: contact(contacts.at(-1)!) } });
    }
    if (part[0] === 'contacts' && part[2] === 'conversations') {
      return json({ payload: [...conversations].filter(([, c]) => c.contact === Number(part[1])).map(([id, c]) => ({ id, inbox_id: 7, status: c.status })) });
    }
    if (method === 'POST' && path === '/conversations') {
      conversations.set(++w.lastId, { contact: (JSON.parse(String(body)) as { contact_id: number }).contact_id, status: 'open', thread: [] });
      return json({ id: w.lastId });
    }
    if (part[0] !== 'conversations') return json({});
    const conversation = conversations.get(Number(part[1]));
    if (!conversation) return json({ error: 'Resource could not be found' }, 404);
    if (part[2] !== 'messages') return json({ meta: {} });
    if (method === 'GET') return json({ payload: conversation.thread.filter(p => p.id < Number(query.get('before') ?? Infinity)).slice(-20) });
    if (method === 'PATCH') return json({}); // a reply shown as sent or failed
    const post = parsePost(body);
    // Chatwoot finds a quoted message by its source_id, and forgets the quote when there is none.
    const answers = post.content_attributes?.in_reply_to_external_id;
    const quoted = answers && conversation.thread.find(p => p.source_id === answers)?.content;
    conversation.thread.push({ ...post, id: ++w.lastId, created_at: Math.floor(Date.now() / 1000) - w.slow, ...(quoted ? { quoted } : {}) });
    return json({ id: w.lastId });
  };

  const stored = (values: Iterable<unknown> = data.values()): number => {
    let bytes = 0;
    for (const v of values) bytes += JSON.stringify(v).length;
    return bytes;
  };
  const store = (key: string, value: unknown): void => {
    const total = stored() - stored(data.has(key) ? [data.get(key)] : []) + stored([value]);
    if (total > w.quota) {
      throw new Error(`Plugin chatwoot-adapter storage quota exceeded: this write would bring the plugin to ${total} bytes (max ${w.quota}). Delete unused keys or raise PLUGIN_STORAGE_MAX_BYTES.`);
    }
    data.set(key, structuredClone(value));
  };

  let handlers: Record<string, HookHandler> = {};
  let deliver: WebhookHandler | undefined;
  let run = { stopped: false };
  /** Starts the plugin, on the storage as the last run left it. */
  const start = async () => {
    const mine = (run = { stopped: false });
    // A stopped worker gets no answer any more, and nothing it still wants reaches the host.
    const never = new Promise<never>(() => {});
    const host = <A extends unknown[], R>(call: (...args: A) => R | Promise<R>) => async (...args: A): Promise<R> => {
      if (mine.stopped) return never;
      const result = await Promise.resolve().then(() => call(...args));
      return mine.stopped ? never : result;
    };
    const mappings = hostMappings([], rows);
    handlers = {};
    const ctx = {
      get config() { return w.config; },
      storage: {
        get: host((k: string) => structuredClone(data.get(k) ?? null)),
        set: host(store),
        delete: host((k: string) => void data.delete(k)),
        list: host((prefix: string = '') => [...data.keys()].filter(k => k.startsWith(prefix)).sort()),
      },
      mappings: { get: host(mappings.get), upsert: host(mappings.upsert), getByProvider: host(mappings.getByProvider) },
      handover: { set: host((key: { sessionId: string; chatId: string }, state: string) => void (w.handover[`${key.sessionId} ${key.chatId}`] = state)) },
      conversations: {
        send: host((envelope: ConversationSendEnvelope) => {
          const id = `3EB0A${String(w.sent.length).padStart(15, '0')}`;
          w.sent.push({ ...envelope, id });
          return { messageId: id };
        }),
      },
      engine: {
        canonicalChatId: host((s: string, c: string) => w.lookup(s, c)),
        getContactById: host(() => null),
        getChats: host(() => [...w.history.keys()].map(id => ({ id, name: id, isGroup: false, unreadCount: 0, timestamp: 1 }))),
        getChatHistory: host((_s: string, chatId: string, limit: number, media: boolean) => w.readHistory(chatId, limit, media)),
      },
      net: {
        fetch: host(async (url: string, init?: { method?: string; body?: string | Uint8Array }) => {
          const { pathname, searchParams } = new URL(url);
          const [method, path, body] = [init?.method ?? 'GET', pathname.replace('/api/v1/accounts/3', ''), init?.body ?? ''];
          w.requests.push(`${method} ${path}`);
          const text = typeof body === 'string' ? body : Buffer.from(body).toString('latin1');
          const refused = w.refuse?.(method, path, text);
          if (refused === 'no answer') throw new Error('fetch failed: connect ECONNREFUSED');
          const answer = refused ?? chatwoot(method, path, searchParams, body);
          if (w.lose?.(method, path, text)) throw new Error('fetch failed: The operation was aborted due to timeout');
          return { ok: answer.status < 400, headers: {}, body: '', ...answer };
        }),
      },
      logger: { log() {}, debug() {}, warn: (m: string) => void w.log.push(m), error: (m: string, e?: unknown) => void w.log.push(`${m} ${String(e ?? '')}`) },
      registerHook: (event: string, handler: HookHandler) => void (handlers[event] = handler),
      registerWebhook: (_route: string, handler: WebhookHandler) => void (deliver = handler),
    } as unknown as PluginContext;
    w.plugin = new ChatwootAdapter();
    await w.plugin.onEnable(ctx);
  };
  const emit = async (event: string, sessionId: string, message?: unknown): Promise<void> => {
    await handlers[event]?.({ event, sessionId, source: 'Engine', timestamp: new Date(), data: message ?? {} } as HookContext);
    await settle();
  };
  /** Chatwoot's webhook about the conversation of a chat, to the instances of these sessions. */
  const webhook = async (chatId: string, event: Record<string, unknown>, sessions = ['s1']): Promise<void> => {
    const sender = contacts.find(c => c.identifier === chatId);
    const rawBody = JSON.stringify({ private: false, inbox: { id: 7 }, conversation: { id: conversationOf(chatId)![0], meta: { sender } }, ...event });
    for (const s of sessions) {
      await deliver!({ instanceId: s, sessionId: s, method: 'POST', headers: {}, query: {}, body: rawBody, rawBody, verified: true, deliveryId: `d${event.id}` });
    }
  };
  let messages = 100;
  /** A message of a chat as WhatsApp keeps it. Its id says nothing about its place: a later one sorts before the earlier ones. */
  const message = (body: string, over: Partial<IncomingMessage> = {}): IncomingMessage =>
    ({ id: `3EB0${String(--messages).padStart(16, '0')}`, from: RINA, to: 'me', chatId: RINA, body, type: 'text', timestamp: Math.floor(Date.now() / 1000), fromMe: false, isGroup: false, ...over }) as IncomingMessage;
  return Object.assign(w, {
    start,
    emit,
    /** Leaves no room for another byte. */
    fill: () => void (w.quota = stored()),
    /** Ends the plugin with whatever it was doing. */
    stop: () => { run.stopped = true; },
    message,
    /** A message WhatsApp delivers while the plugin runs. */
    write: async (body: string, over: Partial<IncomingMessage> & { sessionId?: string } = {}): Promise<IncomingMessage> => {
      const { sessionId = 's1', ...fields } = over;
      const sent = message(body, fields);
      await emit(sent.fromMe ? 'message:sent' : 'message:received', sessionId, sent);
      return sent;
    },
    webhook,
    /** An agent answers in the thread of a chat. Returns the id WhatsApp gives the answer. */
    reply: async (content: string, chatId = RINA, sessions?: string[]): Promise<string> => {
      const post: Post = { id: ++w.lastId, created_at: Math.floor(Date.now() / 1000) - w.slow, content, message_type: 'outgoing' };
      conversationOf(chatId)![1].thread.push(post);
      await webhook(chatId, { event: 'message_created', ...post }, sessions);
      return w.sent.at(-1)!.id;
    },
    /** Lets the retry timer fire `times` times. */
    wait: async (times: number): Promise<void> => {
      for (let i = 0; i < times; i++) {
        t.mock.timers.tick(TICK);
        await settle();
      }
    },
    queued: () => [...data.keys()].filter(k => k.startsWith('retry:')).length,
    health: () => w.plugin.healthCheck(),
  });
}
