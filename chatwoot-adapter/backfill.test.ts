import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backfillHistory, backfillAllChats } from './backfill.ts';
import { KeyedAsyncLock } from './chat-lock.ts';
import type { InboundDeps } from './relay.ts';
import { MappingStore } from './mapping-store.ts';
import type { IncomingMessage, PluginMappingsCapability, PluginStorage } from '../types/openwa';

function fakeStorage(): PluginStorage {
  const m = new Map<string, unknown>();
  return {
    get: async <T>(k: string) => (m.has(k) ? (m.get(k) as T) : null),
    set: async (k: string, v: unknown) => void m.set(k, v),
    delete: async (k: string) => void m.delete(k),
    list: async () => [...m.keys()],
  };
}
const noMappings: PluginMappingsCapability = { upsert: async () => {}, get: async () => null, getByProvider: async () => null };

// Capture what relayMessage posts by observing the client the shared relay calls (text path only here;
// media rendering is covered by the inbound tests). `failOn` makes postText throw for a matching body.
function makeDeps(
  over: {
    engine?: Record<string, unknown>;
    store?: Record<string, unknown>;
    client?: Record<string, unknown>;
    relayGroups?: boolean;
    relayMedia?: boolean;
    backfillLimit?: number;
    failOn?: string;
  } = {},
) {
  const posts: Array<{ conversationId: number; type: string; body: string }> = [];
  const creates: string[] = [];
  const seen = new Set<string>();
  const client = {
    searchContact: async () => null,
    createContact: async () => ({ id: 9, sourceId: 'src' }),
    findOpenConversation: async () => null,
    createConversation: async () => {
      creates.push('c');
      return 54 + creates.length;
    },
    postText: async (conversationId: number, body: string, o: { messageType?: string }) => {
      if (over.failOn && body.includes(over.failOn)) throw new Error('post failed');
      posts.push({ conversationId, type: o?.messageType ?? 'incoming', body });
      return { id: 1 };
    },
    postMedia: async () => ({ id: 2 }),
    updateContact: async () => {},
    hasAgent: async () => false,
    sourceIds: async () => [],
    ...over.client,
  };
  const store = Object.assign(new MappingStore(fakeStorage(), noMappings), {
    hasSeen: async (_k: string, id: string) => seen.has(id),
    markSeen: async (_k: string, id: string) => void seen.add(id),
    ...over.store,
  });
  const deps = {
    lock: new KeyedAsyncLock(),
    client,
    store,
    engine: { canonicalChatId: async (_s: string, c: string) => c, getContactById: async () => null, getChatHistory: async () => [], getChats: async () => [], ...over.engine },
    instanceId: 'inst',
    relayGroups: over.relayGroups ?? true,
    relayMedia: over.relayMedia ?? true, relayOwnMessages: true,
    backfillLimit: over.backfillLimit ?? 20,
    backfillAllOnce: false,
    log: () => {},
    // Both callbacks are required on InboundDeps; the cast would hide an omitted one.
    onInboundLost: () => {},
    onRelayError: () => {},
    onBackfillExhausted: () => {},
    onBackfillDone: () => {},
    sweeps: new Map(),
  } as unknown as InboundDeps;
  return { deps, posts, creates, seen };
}

const hist = (id: string, ts: number, fromMe: boolean, body: string): IncomingMessage =>
  ({ id, from: 'x', to: 'y', chatId: 'c@c.us', body, type: 'chat', timestamp: ts, fromMe, isGroup: false }) as IncomingMessage;

test('backfillHistory posts oldest->newest with fromMe as outgoing (#609)', async () => {
  const history = [hist('m3', 30, false, 'third'), hist('m1', 10, true, 'first'), hist('m2', 20, false, 'second')];
  const { deps, posts } = makeDeps({ engine: { getChatHistory: async () => history } });
  await backfillHistory(deps, 'sess', 'c@c.us', 55);
  assert.deepEqual(posts, [
    { conversationId: 55, type: 'outgoing', body: 'first' },
    { conversationId: 55, type: 'incoming', body: 'second' },
    { conversationId: 55, type: 'incoming', body: 'third' },
  ]);
});

test('backfillHistory skips messages already seen (dedup with the live path)', async () => {
  const seen = new Set(['m1']);
  const history = [hist('m1', 10, false, 'dup'), hist('m2', 20, false, 'new')];
  const { deps, posts } = makeDeps({
    engine: { getChatHistory: async () => history },
    store: {
      hasSeen: async (_k: string, id: string) => seen.has(id),
      markSeen: async (_k: string, id: string) => void seen.add(id),
    },
  });
  await backfillHistory(deps, 'sess', 'c@c.us', 55);
  assert.deepEqual(posts.map(p => p.body), ['new']);
});

test('backfillHistory returns false on a getChatHistory failure, without posting anything', async () => {
  const { deps, posts } = makeDeps({
    engine: {
      getChatHistory: async () => {
        throw new Error('engine down');
      },
    },
  });
  await backfillHistory(deps, 'sess', 'c@c.us', 55); // must not throw
  assert.equal(posts.length, 0);
});

test('a failed history post is isolated and NOT marked seen; the rest still post (#609)', async () => {
  const history = [hist('m1', 10, false, 'ok1'), hist('bad', 20, false, 'boom'), hist('m3', 30, false, 'ok2')];
  const { deps, posts, seen } = makeDeps({ engine: { getChatHistory: async () => history }, failOn: 'boom' });
  await backfillHistory(deps, 'sess', 'c@c.us', 55);
  assert.deepEqual(
    posts.map(p => p.body),
    ['ok1', 'ok2'], // the failing message is skipped, the loop continues
  );
  assert.equal(seen.has('bad'), false); // failed message left unmarked (retryable), not a silent drop
  assert.equal(seen.has('m1'), true);
});

test('backfillAllChats sweeps each chat once, skips groups when relayGroups is off, survives a failure (#609)', async () => {
  const chats = [
    { id: 'a@c.us', name: 'A', isGroup: false, unreadCount: 0, timestamp: 1 },
    { id: 'g@g.us', name: 'G', isGroup: true, unreadCount: 0, timestamp: 2 },
    { id: 'b@c.us', name: 'B', isGroup: false, unreadCount: 0, timestamp: 3 },
  ];
  const historyByChat: Record<string, IncomingMessage[]> = {
    'a@c.us': [{ ...hist('a1', 10, false, 'from A'), chatId: 'a@c.us' }],
    'b@c.us': [{ ...hist('b1', 10, false, 'from B'), chatId: 'b@c.us' }],
  };
  let bulkDone = false;
  const { deps, posts } = makeDeps({
    relayGroups: false,
    engine: {
      getChats: async () => chats,
      getChatHistory: async (_s: string, chatId: string) => historyByChat[chatId] ?? [],
    },
    store: {
      hasSeen: async () => false,
      markSeen: async () => {},
      isBulkBackfilled: async () => bulkDone,
      setBulkBackfilled: async () => {
        bulkDone = true;
      },
    },
  });
  await backfillAllChats(deps, 'sessBulk');
  assert.deepEqual(posts.map(p => p.body).sort(), ['from A', 'from B']);
  assert.equal(bulkDone, true);
  const before = posts.length;
  await backfillAllChats(deps, 'sessBulk'); // marker set -> no-op
  assert.equal(posts.length, before);
});

test('bulk creates NO empty conversation for a chat with no fetchable history (Baileys/empty) (#609)', async () => {
  const { deps, posts, creates } = makeDeps({
    engine: {
      getChats: async () => [{ id: 'empty@c.us', name: 'E', isGroup: false, unreadCount: 0, timestamp: 1 }],
      getChatHistory: async () => {
        throw new Error('unsupported'); // Baileys rejects; wwjs-empty returns [] — both -> skip
      },
    },
  });
  await backfillAllChats(deps, 'sessEmpty');
  assert.equal(creates.length, 0); // ensureConversation/createConversation never called
  assert.equal(posts.length, 0);
});

test('bulk sweep populates `phone_number` on the new Chatwoot contact when the chat id is resolvable', async () => {
  // Three chats in one sweep: a plain @c.us (gets its real phone from the JID user-part), a group
  // (no phone — groups never get one), and a cold @lid (no phone — the mapping is genuinely unknown).
  const chats = [
    { id: '1234567890@c.us', name: 'A', isGroup: false, unreadCount: 0, timestamp: 1 },
    { id: '120363@g.us', name: 'G', isGroup: true, unreadCount: 0, timestamp: 2 },
    { id: '118367890123478@lid', name: 'L', isGroup: false, unreadCount: 0, timestamp: 3 },
  ];
  const createCalls: Array<{ identifier: string; phone: string | undefined }> = [];
  const { deps } = makeDeps({
    engine: {
      getChats: async () => chats,
      // Each chat has one history message so ensureConversation fires on the sweep.
      getChatHistory: async (_s: string, chatId: string) => [
        { ...hist(`${chatId}-1`, 10, false, 'hello'), chatId },
      ],
    },
    client: {
      createContact: async (identifier: string, _name: string, phone?: string) => {
        createCalls.push({ identifier, phone });
        return { id: 9, sourceId: 'src' };
      },
    },
  });
  await backfillAllChats(deps, 'sessPhone');
  assert.equal(createCalls.length, 3);
  const byId = Object.fromEntries(createCalls.map(c => [c.identifier, c.phone]));
  assert.equal(byId['1234567890@c.us'], '+1234567890'); // resolved from the neutral @c.us id
  assert.equal(byId['120363@g.us'], undefined);             // groups never carry a phone
  assert.equal(byId['118367890123478@lid'], undefined);     // cold lid — pre-fix behavior preserved
});

test('media is requested only for a window small enough to fit the 30s capability budget', async () => {
  const seenArgs: Array<{ limit: number; includeMedia: boolean }> = [];
  const engine = {
    getChatHistory: async (_s: string, _c: string, limit: number, includeMedia: boolean) => {
      seenArgs.push({ limit, includeMedia });
      return [];
    },
  };
  const small = makeDeps({ engine, backfillLimit: 25 });
  await backfillHistory(small.deps, 'sess', 'c@c.us', 55);
  const large = makeDeps({ engine, backfillLimit: 26 });
  await backfillHistory(large.deps, 'sess', 'c@c.us', 55);

  assert.deepEqual(seenArgs, [
    { limit: 25, includeMedia: true },
    { limit: 26, includeMedia: false },
  ]);
});

const image = (id: string, ts: number): IncomingMessage => ({ ...hist(id, ts, false, ''), type: 'image' });

test('a window too large to inline whole still imports the newest attachments', async () => {
  const reads: Array<[number, boolean]> = [];
  const posts: string[] = [];
  const { deps } = makeDeps({
    backfillLimit: 100,
    engine: {
      getChatHistory: async (_s: string, _c: string, limit: number, includeMedia: boolean) => {
        reads.push([limit, includeMedia]);
        // The second read holds only the newest messages, this time with their media.
        return includeMedia
          ? [{ ...image('new', 20), media: { mimetype: 'image/jpeg', data: 'aGk=' } }]
          : [image('old', 10), image('new', 20)];
      },
    },
    client: {
      postText: async (_c: number, body: string) => (posts.push(body), { id: 1 }),
      postMedia: async () => (posts.push('<media>'), { id: 2 }),
    },
  });
  await backfillHistory(deps, 'sess', 'c@c.us', 55);
  assert.deepEqual(reads, [[100, false], [25, true]]);
  assert.deepEqual(posts, ['📷 Photo', '<media>']);
});

test('a failed attachment read still imports the history, with placeholders', async () => {
  const { deps, posts } = makeDeps({
    backfillLimit: 100,
    engine: {
      getChatHistory: async (_s: string, _c: string, _limit: number, includeMedia: boolean) => {
        if (includeMedia) throw new Error("capability 'engine.getChatHistory' timed out after 30000ms");
        return [image('m1', 10)];
      },
    },
  });
  assert.equal(await backfillHistory(deps, 'sess', 'c@c.us', 55), true);
  assert.deepEqual(posts.map(p => p.body), ['📷 Photo']);
});

test('no attachment read when media is not relayed', async () => {
  const reads: boolean[] = [];
  const { deps } = makeDeps({
    backfillLimit: 100,
    relayMedia: false,
    engine: {
      getChatHistory: async (_s: string, _c: string, _limit: number, includeMedia: boolean) => {
        reads.push(includeMedia);
        return [image('m1', 10)];
      },
    },
  });
  await backfillHistory(deps, 'sess', 'c@c.us', 55);
  assert.deepEqual(reads, [false]);
});

test('backfillHistory distinguishes a failed fetch from a genuinely empty history', async () => {
  const emptyChat = makeDeps({ engine: { getChatHistory: async () => [] } });
  assert.equal(await backfillHistory(emptyChat.deps, 'sess', 'c@c.us', 55), true);

  const failing = makeDeps({
    engine: {
      getChatHistory: async () => {
        throw new Error("capability 'engine.getChatHistory' timed out after 30000ms");
      },
    },
  });
  assert.equal(await backfillHistory(failing.deps, 'sess', 'c@c.us', 55), false);
});

test('bulk sweep isolates a failed chat: the rest of the sweep still creates and replays (#609)', async () => {
  const chats = [
    { id: 'fail@c.us', name: 'F', isGroup: false },
    { id: 'ok@c.us', name: 'OK', isGroup: false },
  ];
  const createCalls: string[] = [];
  const logs: string[] = [];
  const { deps, posts } = makeDeps({
    engine: {
      getChats: async () => chats,
      getChatHistory: async (_s: string, chatId: string) => {
        if (chatId === 'fail@c.us') throw new Error('timed out');
        return [{ ...hist('ok1', 10, false, 'hello from ok'), chatId }];
      },
    },
    client: {
      createContact: async (identifier: string) => {
        createCalls.push(identifier);
        return { id: 9, sourceId: 'src' };
      },
    },
  });
  deps.log = (m: string) => void logs.push(m);
  await backfillAllChats(deps, 'sessIsolate');

  assert.deepEqual(createCalls, ['ok@c.us']); // only the surviving chat gets a conversation
  assert.deepEqual(posts.map(p => p.body), ['hello from ok']); // and its history is replayed, unaffected
  // fetchHistory's own catch is the ONLY thing that should log for the failed chat. A guard that regressed
  // to `ordered.length` (no optional chaining) would throw on the `null`, get caught by the surrounding
  // per-chat catch, and log a SECOND time -- misreporting an already-explained failed fetch as a crashed
  // bulk-backfill step.
  assert.deepEqual(logs, ['history fetch failed']);
});

test('the bulk sweep records each imported chat so the lazy path does not refetch it', async () => {
  const patches: Array<{ chatId: string; patch: Record<string, unknown> }> = [];
  const { deps } = makeDeps({
    engine: {
      getChats: async () => [{ id: 'c@c.us', name: 'C', isGroup: false }],
      getChatHistory: async () => [hist('m1', 10, false, 'earlier')],
    },
    store: {
      patch: async (_s: string, chatId: string, patch: Record<string, unknown>) =>
        void ('backfillDone' in patch && patches.push({ chatId, patch })),
    },
  });
  await backfillAllChats(deps, 'sess');
  assert.deepEqual(patches, [{ chatId: 'c@c.us', patch: { backfillDone: true } }]);
});

// ── A successful fetch followed by a failed replay must not be recorded as a completed import ─────────
// backfillHistory previously returned true whenever the FETCH succeeded, even if every post then failed
// (Chatwoot down at the moment this chat's first message arrived). The caller durably wrote backfillDone
// on that `true`, so the chat's history was permanently skipped: no retry, no onBackfillExhausted, no
// visibility — the exact silent loss this feature exists to remove, now recorded to disk as "done".

test('backfillHistory returns false when the fetch succeeds but every post fails — a partial replay is not a completed import', async () => {
  const history = [hist('m1', 10, false, 'boom-one'), hist('m2', 20, false, 'boom-two')];
  const { deps, posts } = makeDeps({ engine: { getChatHistory: async () => history }, failOn: 'boom' });
  const result = await backfillHistory(deps, 'sess', 'c@c.us', 55);
  assert.equal(result, false, 'a fetch that succeeded but replayed nothing is not a completed import');
  assert.equal(posts.length, 0);
});

test('bulk sweep does not record backfillDone when every post in the replay fails', async () => {
  const patches: Array<{ chatId: string; patch: Record<string, unknown> }> = [];
  const { deps } = makeDeps({
    engine: {
      getChats: async () => [{ id: 'c@c.us', name: 'C', isGroup: false }],
      getChatHistory: async () => [hist('m1', 10, false, 'boom')],
    },
    store: {
      patch: async (_s: string, chatId: string, patch: Record<string, unknown>) =>
        void ('backfillDone' in patch && patches.push({ chatId, patch })),
    },
    failOn: 'boom',
  });
  await backfillAllChats(deps, 'sess');
  assert.deepEqual(patches, [], 'a chat the sweep could not actually post into must not be marked imported');
});

test('the bulk sweep skips channel and broadcast chats', async () => {
  // The engine's chat list carries followed channels alongside real conversations and neither adapter
  // filters them, so the one-time sweep was a second door for the junk contacts and conversations the
  // live relay already refuses, created in bulk on first enable.
  const chats = [
    { id: '628111@c.us', name: 'Real', isGroup: false },
    { id: '120363000000000000@newsletter', name: 'Channel', isGroup: false },
    { id: '628999-1@broadcast', name: 'Broadcast', isGroup: false },
  ];
  const touched: string[] = [];
  const { deps, posts } = makeDeps({
    engine: {
      getChats: async () => chats,
      getChatHistory: async (_s: string, chatId: string) => {
        touched.push(chatId);
        return [hist('m1', 10, false, 'hello')];
      },
    },
  });
  await backfillAllChats(deps, 's1');
  assert.deepEqual(touched, ['628111@c.us'], 'only the real chat is fetched');
  assert.equal(posts.length, 1);
});

test('id-less history never posts an id-less live message twice and never marks the empty id seen', async () => {
  const history = [hist('', 10, false, 'older no-id'), hist('h1', 15, false, 'older with id'), hist('', 20, false, 'live no-id')];
  // Lazy path: the live message has no id, so every id-less entry is skipped; relayInbound posts it.
  const lazy = makeDeps({ engine: { getChatHistory: async () => history } });
  assert.equal(await backfillHistory(lazy.deps, 'sess', 'c@c.us', 55, hist('', 20, false, 'live no-id')), true);
  assert.deepEqual(lazy.posts.map(p => p.body), ['older with id']);
  assert.equal(lazy.seen.has(''), false);
  // Bulk sweep: no live message to exclude, so id-less history is replayed, still without an '' marker.
  const bulk = makeDeps({
    engine: { getChats: async () => [{ id: 'c@c.us', name: 'C', isGroup: false }], getChatHistory: async () => history },
  });
  await backfillAllChats(bulk.deps, 'sess-bulk');
  assert.deepEqual(bulk.posts.map(p => p.body), ['older no-id', 'older with id', 'live no-id']);
  assert.equal(bulk.seen.has(''), false);
});

// OpenWA 0.31.0: a Baileys chat held under a privacy id (@lid) with no name of its own lists name '' and,
// when the session can map the id, its phone digits. Core says to title such a chat by phone, else by id.
test('bulk sweep titles an unnamed privacy-id chat by its phone and gives the contact that number', async () => {
  const chats = [{ id: '118367890123478@lid', name: '', phone: '5491154759191', isGroup: false, unreadCount: 0, timestamp: 1 }];
  const created: Array<{ name: string; phone?: string }> = [];
  const { deps } = makeDeps({
    engine: {
      getChats: async () => chats,
      getChatHistory: async (_s: string, chatId: string) => [{ ...hist(`${chatId}-1`, 10, false, 'hello'), chatId }],
    },
    client: {
      createContact: async (_identifier: string, name: string, phone?: string) => {
        created.push({ name, phone });
        return { id: 9, sourceId: 'src' };
      },
    },
  });
  await backfillAllChats(deps, 'sessLid');
  assert.deepEqual(created, [{ name: '5491154759191', phone: '+5491154759191' }]);
});

test('backfillHistory skips HD dual-upload copies (hdCopyOf)', async () => {
  const history: IncomingMessage[] = [
    { ...hist('std1', 10, false, 'photo caption'), type: 'image' },
    { ...hist('hd1', 11, false, 'photo caption'), type: 'image', hdCopyOf: 'std1' },
    hist('m2', 20, true, 'thanks'),
  ];
  const { deps, posts, seen } = makeDeps({ engine: { getChatHistory: async () => history } });
  assert.equal(await backfillHistory(deps, 'sess', 'c@c.us', 55), true);
  assert.deepEqual(posts.map(p => p.body), ['📷 Photo\nphoto caption', 'thanks']);
  assert.equal(seen.has('hd1'), false);
});

test('backfillAllChats creates no conversation when the history window holds only HD copies', async () => {
  const history: IncomingMessage[] = [
    { ...hist('hd1', 11, false, 'photo caption'), type: 'image', hdCopyOf: 'std1' },
  ];
  const { deps, creates, posts } = makeDeps({
    engine: {
      getChats: async () => [{ id: 'c@c.us', name: 'C', isGroup: false }],
      getChatHistory: async () => history,
    },
  });
  await backfillAllChats(deps, 'sess-hd-only');
  assert.equal(creates.length, 0);
  assert.equal(posts.length, 0);
});
