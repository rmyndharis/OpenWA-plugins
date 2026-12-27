import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleInbound, type InboundDeps } from './inbound.ts';
import { KeyedAsyncLock } from './chat-lock.ts';
import { MappingStore } from './mapping-store.ts';
import type { IncomingMessage, PluginHandoverCapability, HandoverState, PluginMappingsCapability, PluginStorage } from '../types/openwa';
type HandoverKey = Parameters<PluginHandoverCapability['set']>[0];

const msg = {
  id: 'm1', from: '621@c.us', to: 'y', chatId: '621@c.us', body: 'hello', type: 'chat',
  timestamp: 0, fromMe: false, isGroup: false, contact: { pushName: 'Budi' },
} as IncomingMessage;

function makeDeps(
  over: {
    client?: Record<string, unknown>;
    store?: Record<string, unknown>;
    engine?: Record<string, unknown>;
    handover?: Record<string, unknown>;
    backfillLimit?: number;
    onBackfillExhausted?: (chatId: string) => void;
    log?: (m: string, e?: unknown) => void;
  } = {},
) {
  let contacts = 0;
  let convs = 0;
  const posted: Array<{ id: number; c: string }> = [];
  // Same postText calls as `posted`, reshaped to {conversationId, type, body} — the shape the backfill
  // regression tests need to tell a replayed history line (body 'earlier') from the live message.
  const posts: Array<{ conversationId: number; type: string; body: string }> = [];
  const lost: string[] = [];
  const handovers: Array<[HandoverKey, HandoverState]> = [];
  const client = {
    searchContact: async () => null,
    createContact: async () => { contacts++; return { id: 9, sourceId: 'src' }; },
    findOpenConversation: async () => null,
    createConversation: async () => { convs++; return 55; },
    postText: async (id: number, c: string, o?: { messageType?: string }) => {
      posted.push({ id, c });
      posts.push({ conversationId: id, type: o?.messageType ?? 'incoming', body: c });
      return { id: 1 };
    },
    postMedia: async () => ({ id: 2 }),
    updateContact: async () => {},
    hasAgent: async () => false,
    sourceIds: async () => [],
    ...over.client,
  };
  // The real store over a fake storage. A test that needs to introspect a call overrides the method.
  const mapping = Object.assign(new MappingStore(fakeStorage(), noMappings), over.store);
  // Default: identity canonicalization (@lid resolution exercised explicitly below), and a contact list that knows nobody.
  const engine = { canonicalChatId: async (_s: string, c: string) => c, getContactById: async () => null, ...over.engine };
  const d = {
    lock: new KeyedAsyncLock(), client, store: mapping, engine, instanceId: 'inst',
    relayGroups: true, relayMedia: true, relayOwnMessages: true, backfillLimit: over.backfillLimit ?? 0, log: over.log ?? (() => {}),
    handover: {
      set: async (k: HandoverKey, s: HandoverState) => void handovers.push([k, s]),
      ...over.handover,
    },
    onInboundLost: (err: unknown) => void lost.push((err as Error).message),
    onRelayError: () => {},
    onBackfillExhausted: over.onBackfillExhausted ?? (() => {}),
    onBackfillDone: () => {},
    importPauses: new Map(),
  } as unknown as InboundDeps;
  return { deps: d, counts: () => ({ contacts, convs }), posted, posts, lost, handovers };
}

test('a migrated contact (@lid inbound, @c.us-keyed conversation) reuses the EXISTING conversation via dual-lookup, no split', async () => {
  const { deps: d, posted, counts } = makeDeps({
    engine: { canonicalChatId: async (_s: string, c: string) => (c === '621@lid' ? '621@c.us' : c) },
    store: {
      getByChat: async (_s: string, c: string) =>
        c === '621@c.us' ? { conversationId: 77, contactId: 9, sourceId: 'src', name: 'Budi' } : null,
    },
  });
  const lidMsg = { ...msg, id: 'x1', chatId: '621@lid' } as IncomingMessage;
  await handleInbound(d, 'sess', 'Engine', lidMsg);
  assert.deepEqual(posted, [{ id: 77, c: 'hello' }]); // posted into the existing @c.us conversation
  assert.deepEqual(counts(), { contacts: 0, convs: 0 }); // no duplicate conversation created
});

test('a lid whose number nobody knows gets a conversation of its own', async () => {
  const { deps: d, posted, counts } = makeDeps({
    engine: { canonicalChatId: async (_s: string, c: string) => c }, // cold: @lid stays @lid
  });
  const lidMsg = { ...msg, id: 'x2', chatId: '621@lid' } as IncomingMessage;
  await handleInbound(d, 'sess', 'Engine', lidMsg);
  assert.equal(posted.length, 1);
  assert.deepEqual(counts(), { contacts: 1, convs: 1 }); // no @c.us mapping resolvable while cold → creates
});

test('canonicalChatId throwing (session down) falls back to the raw id and still relays — never drops the message', async () => {
  const { deps: d, posted } = makeDeps({
    engine: { canonicalChatId: async () => { throw new Error('session not active'); } },
  });
  await handleInbound(d, 'sess', 'Engine', msg);
  assert.equal(posted.length, 1); // relayed via the raw fallback, not lost before markSeen/enqueue
});

test('reusing a @c.us mapping via @lid dual-lookup patches the name under the @c.us key (no repeated updateContact)', async () => {
  const patches: Array<[string, { name?: string }]> = [];
  const renames: string[] = [];
  const { deps: d } = makeDeps({
    engine: { canonicalChatId: async (_s: string, c: string) => (c === '621@lid' ? '621@c.us' : c) },
    store: {
      getByChat: async (_s: string, c: string) =>
        c === '621@c.us' ? { conversationId: 77, contactId: 9, sourceId: 'src', name: 'Old Name', assigneeRead: true } : null,
      patch: async (_s: string, c: string, p: { name?: string }) => void patches.push([c, p]),
    },
    client: { updateContact: async (_id: number, name: string) => void renames.push(name) },
  });
  const lidMsg = { ...msg, id: 'x3', chatId: '621@lid', contact: { pushName: 'Budi' } } as IncomingMessage;
  await handleInbound(d, 'sess', 'Engine', lidMsg);
  assert.deepEqual(renames, ['Budi']); // the @c.us contact is renamed correctly
  assert.deepEqual(patches, [['621@c.us', { name: 'Budi', phone: '+621' }]]); // recorded under the @c.us key
});

/** The ids of the messages in the retry queue. */
const queuedIds = async (d: InboundDeps) => (await d.store.listRetries()).map(e => e.msg.id);

test('a failed relay queues the message for retry (at-least-once), not dropped', async () => {
  const { deps: d } = makeDeps({ client: { postText: async () => { throw new Error('chatwoot 503'); } } });
  await handleInbound(d, 'sess', 'Engine', msg);
  assert.deepEqual(await queuedIds(d), ['m1']); // conversation resolved, post failed → queued (not silently dropped)
});

test('creates contact + conversation and posts an incoming message', async () => {
  const { deps: d, posted, counts } = makeDeps();
  await handleInbound(d, 'sess', 'Engine', msg);
  assert.deepEqual(posted, [{ id: 55, c: 'hello' }]);
  assert.deepEqual(counts(), { contacts: 1, convs: 1 });
});

test('two concurrent inbounds for a NEW chat make exactly ONE contact + conversation', async () => {
  const { deps: d, counts } = makeDeps();
  await Promise.all([
    handleInbound(d, 'sess', 'Engine', msg),
    handleInbound(d, 'sess', 'Engine', { ...msg, id: 'm2' }),
  ]);
  assert.deepEqual(counts(), { contacts: 1, convs: 1 }); // per-chat lock + re-read prevents cold-start dupes
});

test('skips fromMe and is idempotent (already seen → no post)', async () => {
  const { deps: d, posted } = makeDeps({ store: { hasSeen: async () => true } });
  await handleInbound(d, 'sess', 'Engine', msg);
  await handleInbound(d, 'sess', 'Engine', { ...msg, fromMe: true });
  assert.equal(posted.length, 0);
});

test('forwards the quote context (source_id + in_reply_to_external_id) on a reply (#606)', async () => {
  let opts: unknown;
  const { deps: d } = makeDeps({
    client: { postText: async (_id: number, _c: string, o: unknown) => { opts = o; return { id: 1 }; } },
  });
  const reply = { ...msg, id: 'r1', quotedMessage: { id: 'orig', body: 'earlier' } } as IncomingMessage;
  await handleInbound(d, 'sess', 'Engine', reply);
  assert.deepEqual(opts, { sourceId: 'r1', inReplyToExternalId: 'orig', messageType: 'incoming' });
});

test('relays an inbound voice note as a Chatwoot voice message (#607)', async () => {
  let call: { file: { filename: string; contentType: string }; o: { isVoiceMessage?: boolean; sourceId?: string } } | undefined;
  const { deps: d } = makeDeps({
    client: {
      postMedia: async (_id: number, _c: string, file: never, o: never) => { call = { file, o }; return { id: 2 }; },
    },
  });
  const voice = { ...msg, id: 'v1', body: '', type: 'voice', media: { mimetype: 'audio/ogg; codecs=opus', data: 'AAA' } } as IncomingMessage;
  await handleInbound(d, 'sess', 'Engine', voice);
  assert.equal(call!.file.filename, 'voice.ogg');
  assert.equal(call!.o.isVoiceMessage, true);
  assert.equal(call!.o.sourceId, 'v1');
});

test('a voice note with an omitted blob posts a placeholder, not an empty bubble (#607)', async () => {
  const { deps: d, posted } = makeDeps();
  const voice = { ...msg, id: 'v2', body: '', type: 'voice', media: { mimetype: 'audio/ogg', omitted: true, sizeBytes: 999999 } } as IncomingMessage;
  await handleInbound(d, 'sess', 'Engine', voice);
  assert.deepEqual(posted, [{ id: 55, c: '🎤 Voice message' }]);
});

test('a group message relayed as a placeholder names its sender, as its text and captions do', async () => {
  const { deps: d, posted } = makeDeps();
  const voice = {
    ...msg, id: 'v3', body: '', type: 'voice', isGroup: true, chatId: '12@g.us', author: '621@c.us',
    media: { mimetype: 'audio/ogg', omitted: true, sizeBytes: 999999 },
  } as IncomingMessage;
  await handleInbound(d, 'sess', 'Engine', voice);
  assert.deepEqual(posted, [{ id: 55, c: '*Budi:* 🎤 Voice message' }]);
});

test('relays a shared location as a text bubble with a maps link (#609 P2)', async () => {
  const { deps: d, posted } = makeDeps();
  const loc = { ...msg, id: 'loc1', body: '', type: 'location', location: { latitude: -6.2, longitude: 106.8, description: 'Office' } } as IncomingMessage;
  await handleInbound(d, 'sess', 'Engine', loc);
  assert.equal(posted.length, 1);
  assert.match(posted[0].c, /📍 Office/);
  assert.match(posted[0].c, /maps\.google\.com\/\?q=-6\.2,106\.8/);
});

test('relays a sticker as a webp image attachment (#609 P2)', async () => {
  let file: { filename: string; contentType: string } | undefined;
  const { deps: d } = makeDeps({
    client: { postMedia: async (_id: number, _c: string, f: never) => { file = f; return { id: 2 }; } },
  });
  const sticker = { ...msg, id: 's1', body: '', type: 'sticker', media: { mimetype: 'image/webp', data: 'AAA' } } as IncomingMessage;
  await handleInbound(d, 'sess', 'Engine', sticker);
  assert.equal(file!.filename, 'sticker.webp');
  assert.equal(file!.contentType, 'image/webp');
});

test('relays a catalog order as a marked line with its id and note, never its token', async () => {
  const { deps: d, posted } = makeDeps();
  const order = {
    ...msg, id: 'o1', type: 'order', body: 'Tolong kirim sore ini',
    order: { orderId: '1000000000000001', token: 'SECRET-TOKEN' },
  } as IncomingMessage;
  await handleInbound(d, 'sess', 'Engine', order);
  assert.deepEqual(posted, [{ id: 55, c: '🛒 Order 1000000000000001\nTolong kirim sore ini' }]);
  assert.doesNotMatch(posted[0].c, /SECRET-TOKEN/);
});

test('relays a product card as its title and id, without repeating a body that is only the title', async () => {
  const { deps: d, posted } = makeDeps();
  const product = {
    ...msg, id: 'p1', type: 'product', body: 'Kopi Gayo 250g',
    product: { productId: '2000000000000002', title: 'Kopi Gayo 250g' },
  } as IncomingMessage;
  await handleInbound(d, 'sess', 'Engine', product);
  assert.deepEqual(posted, [{ id: 55, c: '🛍️ Kopi Gayo 250g (product 2000000000000002)' }]);
});

test('a product card with an image uploads it with the product line as its content', async () => {
  let content: string | undefined;
  const { deps: d } = makeDeps({
    client: { postMedia: async (_id: number, c: string) => { content = c; return { id: 2 }; } },
  });
  const product = {
    ...msg, id: 'p2', type: 'product', body: '',
    product: { productId: '2', title: 'Sample' }, media: { mimetype: 'image/jpeg', data: 'AAA' },
  } as IncomingMessage;
  await handleInbound(d, 'sess', 'Engine', product);
  assert.equal(content, '🛍️ Sample (product 2)');
});

// On whatsapp-web.js up to OpenWA 0.42.0 the body of an order or product can be its base64 JPEG thumbnail, as a location's is.
test('an order or product body that is image data is never relayed as text', async () => {
  const { deps: d, posted } = makeDeps();
  await handleInbound(d, 'sess', 'Engine', {
    ...msg, id: 'o2', type: 'order', body: '/9j/4AAQSkZJRgABAQAAAQABAAD', order: { orderId: '1' },
  } as IncomingMessage);
  await handleInbound(d, 'sess', 'Engine', {
    ...msg, id: 'p3', type: 'product', body: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB', product: { productId: '2' },
  } as IncomingMessage);
  await handleInbound(d, 'sess', 'Engine', {
    ...msg, id: 'o3', type: 'order', body: 'Qk0'.repeat(80), order: { orderId: '3' },
  } as IncomingMessage);
  assert.deepEqual(posted.map(p => p.c), ['🛒 Order 1', '🛍️ Product 2', '🛒 Order 3']);
});

// The host omits the block when the id is missing (a whatsapp-web.js catalog share is typed product).
test('an order or product without its id never relays image data, and still relays its text', async () => {
  const { deps: d, posted } = makeDeps();
  await handleInbound(d, 'sess', 'Engine', {
    ...msg, id: 'p4', type: 'product', body: '/9j/4AAQSkZJRgABAQAAAQABAAD',
  } as IncomingMessage);
  await handleInbound(d, 'sess', 'Engine', { ...msg, id: 'o4', type: 'order', body: 'Pesanan saya' } as IncomingMessage);
  assert.deepEqual(posted.map(p => p.c), ['💬 product', 'Pesanan saya']);
});

test('refreshes an @lid contact name once a real pushName arrives (#609)', async () => {
  const updates: Array<[number, string]> = [];
  const patches: Array<{ name?: string }> = [];
  const { deps: d } = makeDeps({
    client: { updateContact: async (id: number, name: string) => void updates.push([id, name]) },
    store: {
      getByChat: async () => ({ conversationId: 55, contactId: 9, sourceId: 'src', name: '621@lid', assigneeRead: true }),
      patch: async (_s: string, _c: string, p: { name?: string }) => void patches.push(p),
    },
  });
  const lidMsg = { ...msg, id: 'x1', chatId: '621@lid', contact: { pushName: 'Budi' } } as IncomingMessage;
  await handleInbound(d, 'sess', 'Engine', lidMsg);
  assert.deepEqual(updates, [[9, 'Budi']]);
  // No phone: an unresolved @lid canonicalizes to itself, so there is no MSISDN to derive.
  assert.deepEqual(patches, [{ name: 'Budi' }]);
});

test('does not rename when the stored name already matches (#609)', async () => {
  const updates: unknown[] = [];
  const { deps: d } = makeDeps({
    client: { updateContact: async (id: number, name: string) => void updates.push([id, name]) },
    store: {
      getByChat: async () => ({ conversationId: 55, contactId: 9, sourceId: 'src', name: 'Budi', phone: '+621' }),
    },
  });
  await handleInbound(d, 'sess', 'Engine', { ...msg, chatId: '621@lid', contact: { pushName: 'Budi' } } as IncomingMessage);
  assert.equal(updates.length, 0);
});

test('never renames a group contact from a member pushName (#609)', async () => {
  const updates: unknown[] = [];
  const { deps: d } = makeDeps({
    client: { updateContact: async (...a: unknown[]) => void updates.push(a) },
    store: { getByChat: async () => ({ conversationId: 55, contactId: 9, sourceId: 'src', name: 'Group 12@g.us' }) },
  });
  const grp = { ...msg, isGroup: true, chatId: '12@g.us', author: '621@c.us', contact: { pushName: 'Budi' } } as IncomingMessage;
  await handleInbound(d, 'sess', 'Engine', grp);
  assert.equal(updates.length, 0);
});

// Helpers for the create-contact phone assertions below: capture the (identifier, name, phone) triple
// every createContact call was made with. Phone is the new behavior under test (resolvePhone feeds it).
function captureCreateContact() {
  const calls: Array<{ identifier: string; name: string; phone: string | undefined }> = [];
  const client = {
    createContact: async (identifier: string, name: string, phone?: string) => {
      calls.push({ identifier, name, phone });
      return { id: 9, sourceId: 'src' };
    },
  };
  return { calls, client };
}

test('@lid inbound with senderPhone set creates the contact with the real phone', async () => {
  const { calls, client } = captureCreateContact();
  const { deps: d } = makeDeps({ client });
  const lid = { ...msg, id: 'lid-pn', chatId: '118367890123478@lid' } as IncomingMessage;
  lid.senderPhone = '1234567890';
  await handleInbound(d, 'sess', 'Engine', lid);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].phone, '+1234567890');
});

test('@lid inbound with a warm lid->phone mapping (canonicalChatId resolves) creates the contact with the real phone', async () => {
  const { calls, client } = captureCreateContact();
  const { deps: d } = makeDeps({
    client,
    engine: { canonicalChatId: async (_s: string, c: string) => (c === '118367890123478@lid' ? '1234567890@c.us' : c) },
  });
  const lid = { ...msg, id: 'lid-warm', chatId: '118367890123478@lid' } as IncomingMessage;
  lid.senderPhone = undefined;
  await handleInbound(d, 'sess', 'Engine', lid);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].phone, '+1234567890');
});

test('@lid inbound with an unknown lid creates the contact without a phone', async () => {
  const { calls, client } = captureCreateContact();
  const { deps: d } = makeDeps({
    client,
    engine: { canonicalChatId: async (_s: string, c: string) => c }, // unresolved → @lid stays @lid
  });
  const lid = { ...msg, id: 'lid-cold', chatId: '118367890123478@lid' } as IncomingMessage;
  lid.senderPhone = undefined;
  await handleInbound(d, 'sess', 'Engine', lid);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].phone, undefined);
});

test('plain `@c.us` inbound without senderPhone creates the contact with the phone (resolved from the chatId user-part)', async () => {
  const { calls, client } = captureCreateContact();
  const { deps: d } = makeDeps({ client });
  // senderPhone on the host is lid-only, so a plain @c.us sender usually has no senderPhone at all.
  const c_us = { ...msg, id: 'cn1', chatId: '1234567890@c.us' } as IncomingMessage;
  c_us.senderPhone = undefined;
  await handleInbound(d, 'sess', 'Engine', c_us);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].phone, '+1234567890');
});

test('a group inbound creates the group contact without a phone, regardless of senderPhone', async () => {
  const { calls, client } = captureCreateContact();
  const { deps: d } = makeDeps({ client });
  const grp = { ...msg, id: 'g1', isGroup: true, chatId: '120363@g.us', author: '621@c.us' } as IncomingMessage;
  grp.senderPhone = '1234567890';
  await handleInbound(d, 'sess', 'Engine', grp);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].phone, undefined); // groups never get a phone
  assert.equal(calls[0].name, 'Group 120363@g.us');
});

// ── Storage failure: the message must never disappear without saying so ─────────────────────────────
// The host rejects EVERY storage.set once a plugin is at its 50 MiB quota. Before 0.6.0 that rejection
// was swallowed: enqueueRetry's .catch logged and returned null, so the "queue full" branch never fired,
// the drop-oldest policy never ran, and healthCheck kept reporting green while messages vanished.

test('a relay failure that also fails to enqueue is reported as LOST, not swallowed', async () => {
  const { deps: d, lost } = makeDeps({
    client: { postText: async () => { throw new Error('chatwoot down'); } },
    store: { holdRetry: async () => null, enqueueRetry: async () => { throw new Error('storage quota exceeded'); } },
  });
  await handleInbound(d, 'sess', 'Engine', msg);
  assert.deepEqual(lost, ['storage quota exceeded']);
});

test('a relay failure that DOES enqueue is not reported as lost', async () => {
  const { deps: d, lost } = makeDeps({ client: { postText: async () => { throw new Error('chatwoot down'); } } });
  await handleInbound(d, 'sess', 'Engine', msg);
  assert.deepEqual(await queuedIds(d), ['m1']);
  assert.deepEqual(lost, []);
});

// The markers only prevent a second copy. At the storage quota the host refuses to write them, for every message.
test('a message whose markers cannot be stored is relayed all the same, once', async () => {
  const { deps: d, lost, posted } = makeDeps({
    store: { markSeen: async () => { throw new Error('storage quota exceeded'); } },
  });
  await handleInbound(d, 'sess', 'Engine', msg);
  assert.deepEqual(posted, [{ id: 55, c: 'hello' }]);
  assert.deepEqual(await queuedIds(d), []);
  assert.deepEqual(lost, []);
});

// The dedup read is a capability call too, and the host refuses a plugin's 33rd concurrent one: a reconnect
// that delivers a backlog across many chats can get there.
test('a dedup read the host refuses takes the retry path instead of escaping the handler', async () => {
  const { deps: d, lost, posted } = makeDeps({
    store: { hasSeen: async () => { throw new Error('capability call rejected: too many concurrent capability calls (limit 32)'); } },
  });
  await handleInbound(d, 'sess', 'Engine', msg); // must not reject
  assert.deepEqual(await queuedIds(d), ['m1']);
  assert.deepEqual(lost, []);
  assert.deepEqual(posted, []);
});

test('a message already seen is still skipped without relaying or queueing', async () => {
  let marked = 0;
  const { deps: d, posted } = makeDeps({
    store: {
      hasSeen: async () => true,
      markSeen: async () => { marked++; },
    },
  });
  await handleInbound(d, 'sess', 'Engine', msg);
  assert.deepEqual(posted, []);
  assert.equal(marked, 0);
  assert.deepEqual(await queuedIds(d), []);
});

// ── Durable per-chat backfill marker: the trigger reads back the stored state, not a one-shot inference ──

// A distinct base from `msg` above (different chatId: 'c@c.us') so these tests can drive several inbound
// messages into the SAME chat via the store fake's `links` map without colliding with the other fixture's
// hardcoded '621@c.us'.
const msgWith = (over: Partial<IncomingMessage> = {}): IncomingMessage =>
  ({ id: 'm1', from: 'x', to: 'y', chatId: 'c@c.us', body: 'hi', type: 'chat',
     timestamp: 10, fromMe: false, isGroup: false, ...over }) as IncomingMessage;

test('a failed history fetch is retried on the next inbound instead of being lost forever', async () => {
  const links = new Map<string, Record<string, unknown>>();
  let historyCalls = 0;
  const { deps, posts } = makeDeps({
    engine: {
      canonicalChatId: async (_s: string, c: string) => c,
      getChatHistory: async () => {
        historyCalls++;
        if (historyCalls === 1) throw new Error("capability 'engine.getChatHistory' timed out after 30000ms");
        return [
          { id: 'old', from: 'x', to: 'y', chatId: 'c@c.us', body: 'earlier', type: 'chat',
            timestamp: 1, fromMe: false, isGroup: false },
        ];
      },
    },
    store: {
      getByChat: async (_s: string, c: string) => links.get(c) ?? null,
      link: async (_s: string, c: string, _i: string, l: Record<string, unknown>) => { links.set(c, { ...l }); return { key: c, link: l }; },
      patch: async (_s: string, c: string, p: Record<string, unknown>) =>
        void links.set(c, { ...(links.get(c) ?? {}), ...p }),
    },
    backfillLimit: 20,
  });

  await handleInbound(deps, 'sess', 'Engine', msgWith({ id: 'm1', body: 'first' }));
  assert.equal(historyCalls, 1);
  assert.equal(links.get('c@c.us')?.backfillAttempts, 1);
  assert.equal(links.get('c@c.us')?.backfillDone, false, 'still eligible — a failed attempt is not an import');
  assert.ok(!posts.some(p => p.body === 'earlier'), 'nothing backfilled on the failed attempt');

  await handleInbound(deps, 'sess', 'Engine', msgWith({ id: 'm2', body: 'second' }));
  assert.equal(historyCalls, 2);
  assert.equal(links.get('c@c.us')?.backfillDone, true);
  assert.ok(posts.some(p => p.body === 'earlier'), 'history landed on the retry');

  // The `!backfill.done` guard is the entire point of storing the marker: without it, a chat that already
  // imported cleanly would still pay a getChatHistory call (and a full replay) on every later message.
  await handleInbound(deps, 'sess', 'Engine', msgWith({ id: 'm3', body: 'third' }));
  assert.equal(historyCalls, 2, 'an already-imported chat is never refetched');
});

test('backfill stops after MAX_BACKFILL_ATTEMPTS and reports the chat as exhausted', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const links = new Map<string, Record<string, unknown>>();
  const exhausted: string[] = [];
  let historyCalls = 0;
  const { deps } = makeDeps({
    engine: {
      canonicalChatId: async (_s: string, c: string) => c,
      getChatHistory: async () => {
        historyCalls++;
        throw new Error('timed out');
      },
    },
    store: {
      getByChat: async (_s: string, c: string) => links.get(c) ?? null,
      link: async (_s: string, c: string, _i: string, l: Record<string, unknown>) => { links.set(c, { ...l }); return { key: c, link: l }; },
      patch: async (_s: string, c: string, p: Record<string, unknown>) =>
        void links.set(c, { ...(links.get(c) ?? {}), ...p }),
    },
    onBackfillExhausted: (chatId: string) => void exhausted.push(chatId),
    backfillLimit: 20,
  });

  for (let i = 1; i <= 5; i++) {
    await handleInbound(deps, 'sess', 'Engine', msgWith({ id: `m${i}`, body: `b${i}` }));
    t.mock.timers.tick(5 * 60_000);
  }
  assert.equal(historyCalls, 3, 'stops attempting after the cap');
  assert.deepEqual(exhausted, ['c@c.us']);
  assert.equal(links.get('c@c.us')?.backfillDone, false, 'exhaustion must never be recorded as done');
});

test('reports the mapping document key to onBackfillExhausted, not the raw chatId, when the dual-lookup diverges', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  // Mapping already lives under the canonical @c.us key (a prior @lid contact that migrated), but this
  // inbound still arrives with the raw @lid chatId — the dual-lookup case resolveConversation exists for.
  // `backfillDone: false` is what ensureConversation writes for a chat this version created; it is what
  // makes the chat eligible for an import at all.
  const links = new Map<string, Record<string, unknown>>([
    ['c@c.us', { conversationId: 55, contactId: 9, sourceId: 'src', backfillDone: false, linkedAt: Date.now() }],
  ]);
  const exhausted: string[] = [];
  const { deps } = makeDeps({
    engine: {
      canonicalChatId: async (_s: string, c: string) => (c === 'c@lid' ? 'c@c.us' : c),
      getChatHistory: async () => {
        throw new Error('timed out');
      },
    },
    store: {
      getByChat: async (_s: string, c: string) => links.get(c) ?? null,
      patch: async (_s: string, c: string, p: Record<string, unknown>) =>
        void links.set(c, { ...(links.get(c) ?? {}), ...p }),
    },
    onBackfillExhausted: (chatId: string) => void exhausted.push(chatId),
    backfillLimit: 20,
  });

  for (let i = 1; i <= 3; i++) {
    await handleInbound(deps, 'sess', 'Engine', { ...msgWith({ id: `m${i}` }), chatId: 'c@lid' });
    t.mock.timers.tick(5 * 60_000);
  }
  // The marker lives under 'c@c.us' (links.get above). An operator shown 'c@lid' would be pointed at a
  // chat id that matches no stored state at all.
  assert.deepEqual(exhausted, ['c@c.us'], 'reported id matches the document the marker is actually patched under');
});

// ── Upgrade safety: "needs import" is a POSITIVE marker, never inferred from a missing field ──────────
// Every mapping written before this version carries no backfill fields at all. A trigger of `!done`
// reads that absence as "never imported" and replays the whole window into a conversation an earlier
// release already imported under the old `created`-derived scheme — a duplicate wall in every open
// chat, posted AHEAD of the message that is actually arriving.

test('a mapping that predates the backfill marker is left alone — an upgrade never re-imports an existing chat', async () => {
  const links = new Map<string, Record<string, unknown>>([
    // Exactly what a pre-0.7.0 release stored: no backfillDone, no backfillAttempts.
    ['c@c.us', { conversationId: 55, contactId: 9, sourceId: 'src', name: 'Budi' }],
  ]);
  let historyCalls = 0;
  const { deps, posts } = makeDeps({
    engine: {
      canonicalChatId: async (_s: string, c: string) => c,
      getChatHistory: async () => {
        historyCalls++;
        return [
          { id: 'a1', from: 'x', to: 'y', chatId: 'c@c.us', body: 'ANCIENT-1', type: 'chat',
            timestamp: 1, fromMe: false, isGroup: false },
          { id: 'a2', from: 'x', to: 'y', chatId: 'c@c.us', body: 'ANCIENT-2', type: 'chat',
            timestamp: 2, fromMe: false, isGroup: false },
        ];
      },
    },
    store: {
      getByChat: async (_s: string, c: string) => links.get(c) ?? null,
      patch: async (_s: string, c: string, p: Record<string, unknown>) =>
        void links.set(c, { ...(links.get(c) ?? {}), ...p }),
    },
    backfillLimit: 50,
  });

  await handleInbound(deps, 'sess', 'Engine', msgWith({ id: 'live', body: 'new message' }));
  assert.equal(historyCalls, 0, 'an absent marker means a pre-existing chat, not an unimported one');
  assert.deepEqual(posts.map(p => p.body), ['new message'], 'only the live message is posted');
});

test('a chat created by this version is stamped backfillDone:false and is imported on its first message', async () => {
  const links = new Map<string, Record<string, unknown>>();
  const linked: Array<Record<string, unknown>> = [];
  let historyCalls = 0;
  const { deps, posts } = makeDeps({
    engine: {
      canonicalChatId: async (_s: string, c: string) => c,
      getChatHistory: async () => {
        historyCalls++;
        return [
          { id: 'old', from: 'x', to: 'y', chatId: 'c@c.us', body: 'earlier', type: 'chat',
            timestamp: 1, fromMe: false, isGroup: false },
        ];
      },
    },
    store: {
      getByChat: async (_s: string, c: string) => links.get(c) ?? null,
      link: async (_s: string, c: string, _i: string, l: Record<string, unknown>) => {
        linked.push({ ...l });
        links.set(c, { ...l });
        return { key: c, link: l };
      },
      patch: async (_s: string, c: string, p: Record<string, unknown>) =>
        void links.set(c, { ...(links.get(c) ?? {}), ...p }),
    },
    backfillLimit: 20,
  });

  await handleInbound(deps, 'sess', 'Engine', msgWith({ id: 'm1', body: 'first' }));
  // The stamp is the whole mechanism: without it on disk, the chat's SECOND message reads an absent
  // marker and is misfiled as pre-existing, so a chat that failed its first import is never retried.
  assert.equal(linked[0]?.backfillDone, false, 'the created mapping is positively marked as needing import');
  assert.equal(historyCalls, 1);
  assert.deepEqual(posts.map(p => p.body), ['earlier', 'first'], 'history replays ahead of the live message');
  assert.equal(links.get('c@c.us')?.backfillDone, true);
});

// ── The import marker is bookkeeping; the message is the product ─────────────────────────────────────
// Both patches sit on the path to relayMessage. Unguarded, a rejected marker write (the host rejects
// every `set` once the plugin is at its 50 MiB quota) threw past the live relay, so a perfectly
// relayable message became a retry-queue entry — and the drain then re-ran the whole import behind it.

test('a marker write that fails costs at most a redundant re-import, never the live message', async () => {
  const doneMarker = makeDeps({
    engine: { canonicalChatId: async (_s: string, c: string) => c, getChatHistory: async () => [] },
    store: { patch: async () => { throw new Error('storage quota exceeded'); } },
    backfillLimit: 20,
  });
  await handleInbound(doneMarker.deps, 'sess', 'Engine', msgWith({ id: 'live1', body: 'live1' }));
  assert.deepEqual(doneMarker.posts.map(p => p.body), ['live1'], 'the live message still relays');
  assert.deepEqual(await queuedIds(doneMarker.deps), [], 'and is not demoted into the retry queue');

  // Same for the attempts counter, written on the failed-import branch.
  const attemptMarker = makeDeps({
    engine: {
      canonicalChatId: async (_s: string, c: string) => c,
      getChatHistory: async () => { throw new Error('timed out'); },
    },
    store: { patch: async () => { throw new Error('storage quota exceeded'); } },
    backfillLimit: 20,
  });
  await handleInbound(attemptMarker.deps, 'sess', 'Engine', msgWith({ id: 'live2', body: 'live2' }));
  assert.deepEqual(attemptMarker.posts.map(p => p.body), ['live2'], 'the live message still relays');
  assert.deepEqual(await queuedIds(attemptMarker.deps), [], 'and is not demoted into the retry queue');
});

// ── 404 mid-relay recovery: a dangling mapping (Chatwoot conversation deleted out of band) self-heals ──

test('a 404 on inbound relay mid-flight rebuilds the mapping and retries once (no retry-queue entry, no duplicate conversation)', async () => {
  // Operator deleted the Chatwoot conversation out-of-band: the cached conv id is dead. The plugin must
  // drop the stale mapping (forward + scoped + legacy reverse), re-resolve through ensureConversation,
  // and re-post the message into a fresh conversation instead of looping the dead id forever.
  const unlinksChat: string[] = [];
  const unlinksConv: number[] = [];
  const postedTo: number[] = [];
  // Seed a stale mapping under the chatId that `handleInbound` will look up (msg.chatId = '621@c.us').
  const seeded = new Map<string, unknown>([
    ['sess:621@c.us', { conversationId: 191, contactId: 9, sourceId: 'src' }],
  ]);
  const { deps: d } = makeDeps({
    store: {
      getByChat: async (s: string, c: string) => seeded.get(`${s}:${c}`) ?? null,
      link: async (s: string, c: string, _i: string, l: unknown) => { seeded.set(`${s}:${c}`, l); return { key: c, link: l }; },
      unlinkByChatId: async (_s: string, c: string, conv?: number) => void unlinksChat.push(`${c} ${conv}`),
      unlinkByConversationId: async (_s: string, conv: number) => void unlinksConv.push(conv),
    },
    client: {
      searchContact: async () => ({ id: 9, sourceId: 'src' }), // contact already on Chatwoot — no createContact
      findOpenConversation: async () => null, // the old conv is deleted; no orphan open conv
      createConversation: async () => 192,
      postText: async (id: number) => {
        postedTo.push(id);
        if (id === 191) {
          const e = new Error('Chatwoot POST .../conversations/191/messages -> 404') as Error & { status?: number };
          Object.assign(e, { status: 404, gone: true });
          throw e;
        }
        return { id: 1 };
      },
    },
  });
  await handleInbound(d, 'sess', 'Engine', msg);
  assert.deepEqual(unlinksChat, ['621@c.us 191'], 'only a link to the deleted conversation is dropped');
  assert.deepEqual(unlinksConv, [191], 'scoped + legacy reverse mappings dropped');
  assert.deepEqual(postedTo, [191, 192], 'first post 404s against the dead id; second post succeeds against the rebuilt one');
  assert.deepEqual(await queuedIds(d), [], 'no retry-queue entry: the 404 was recovered in-band');
  // The rebuild reuses the existing Chatwoot contact (searchContact hit) so no second createContact fires,
  // and exactly one new conversation is minted for the contact. counts() counts both via the default
  // createContact/createConversation wrappers on the CLIENT overrides above — when an override replaces
  // them, the default counters stop incrementing, so we assert by the recorded calls instead.
  assert.ok(seeded.has('sess:621@c.us'), 'the fresh link is written back under the same chatId');
  const fresh = seeded.get('sess:621@c.us') as { conversationId: number };
  assert.equal(fresh.conversationId, 192, 'mapping now points at the new conversation id');
});

test('a 404 on the REBUILT inbound conversation propagates to the retry queue (no silent loop)', async () => {
  // Catastrophic case: even the freshly-created conversation is already gone, or Chatwoot is fully down.
  // The recovery must NOT swallow the second 404 on the rebuilt conv — the failure has to surface so the
  // existing enqueueRetry + drainRetries (5-attempt cap) takes over.
  const unlinksConv: number[] = [];
  const postedTo: number[] = [];
  const logCalls: string[] = [];
  // Seed the SAME stale mapping shape as the previous test.
  const seeded = new Map<string, unknown>([
    ['sess:621@c.us', { conversationId: 55, contactId: 9, sourceId: 'src' }],
  ]);
  const { deps: d } = makeDeps({
    store: {
      getByChat: async (s: string, c: string) => seeded.get(`${s}:${c}`) ?? null,
      link: async (s: string, c: string, _i: string, l: unknown) => { seeded.set(`${s}:${c}`, l); return { key: c, link: l }; },
      unlinkByChatId: async () => {},
      unlinkByConversationId: async (_s: string, conv: number) => void unlinksConv.push(conv),
    },
    client: {
      searchContact: async () => ({ id: 9, sourceId: 'src' }),
      findOpenConversation: async () => null,
      createConversation: async () => 200,
      postText: async (id: number) => {
        postedTo.push(id);
        const e = new Error(`Chatwoot POST .../conversations/${id}/messages -> 404`) as Error & { status?: number };
        Object.assign(e, { status: 404, gone: true });
        throw e; // BOTH the dead id AND the rebuilt id 404 — the recovery cannot succeed
      },
    },
    log: (m: string) => { logCalls.push(m); },
  });
  await handleInbound(d, 'sess', 'Engine', { ...msg, id: 'm-recover-twice' });
  assert.deepEqual(unlinksConv, [55], 'still unlinks the dead conv mapping once');
  assert.deepEqual(postedTo, [55, 200], 'posts were attempted against the dead id and then the rebuilt one');
  assert.deepEqual((await d.store.listRetries()).map(e => [e.msg.id, e.attempts]), [['m-recover-twice', 1]],
    'the second 404 surfaces to the retry queue, and counts toward its cap: every try can make a conversation');
  assert.deepEqual(logCalls, ['relay failed; queued for retry']);
});

// ── contact phone backfill (#114) ────────────────────────────────────────────

test('fills the phone number on a contact that has none, even when the name already matches (#114)', async () => {
  const updates: Array<[number, string | undefined, string | undefined]> = [];
  const patches: Array<Record<string, unknown>> = [];
  const { deps: d } = makeDeps({
    client: {
      updateContact: async (id: number, name?: string, phone?: string) => void updates.push([id, name, phone]),
    },
    store: {
      // A contact created before the number was derivable: name in sync, no phone recorded.
      getByChat: async () => ({ conversationId: 55, contactId: 9, sourceId: 'src', name: 'Budi', assigneeRead: true }),
      patch: async (_s: string, _c: string, patch: Record<string, unknown>) => void patches.push(patch),
    },
  });
  await handleInbound(d, 'sess', 'Engine', msg);
  assert.deepEqual(updates, [[9, undefined, '+621']]); // phone alone; the name is not re-sent
  assert.deepEqual(patches, [{ phone: '+621' }]);
});

test('a phone Chatwoot refuses with 422 is recorded, so it is never re-sent (#114)', async () => {
  const updates: unknown[] = [];
  const patches: Array<Record<string, unknown>> = [];
  let stored: Record<string, unknown> = { conversationId: 55, contactId: 9, sourceId: 'src', name: 'Old Name', assigneeRead: true };
  const { deps: d, posted } = makeDeps({
    client: {
      updateContact: async (...args: unknown[]) => {
        updates.push(args);
        throw Object.assign(new Error('Phone number has already been taken'), { status: 422 });
      },
    },
    store: {
      getByChat: async () => stored,
      patch: async (_s: string, _c: string, patch: Record<string, unknown>) => {
        patches.push(patch);
        stored = { ...stored, ...patch };
      },
    },
  });
  await handleInbound(d, 'sess', 'Engine', msg);
  assert.equal(posted.length, 1); // the refusal never blocks the relay
  assert.deepEqual(updates[0], [9, 'Budi', '+621']); // both fields rode the same PUT
  assert.deepEqual(patches, [{ phone: '+621' }]); // only the phone is recorded, despite the 422
  await handleInbound(d, 'sess', 'Engine', { ...msg, id: 'm2' } as IncomingMessage);
  // The name is re-sent alone, and succeeds now that the phone is suppressed.
  assert.deepEqual(updates[1], [9, 'Budi', undefined]);
});

test('does not record a name or phone it cannot know Chatwoot holds (#114)', async () => {
  const links: Array<Record<string, unknown>> = [];
  const { deps: d } = makeDeps({
    // A contact that already exists in Chatwoot for this inbox: createContact never runs. The same holds
    // when it DOES run and 422s into one of its adoption branches, which is why nothing is recorded.
    client: { searchContact: async () => ({ id: 9, sourceId: 'src' }) },
    store: {
      getByChat: async () => null,
      link: async (_s: string, c: string, _i: string, l: Record<string, unknown>) => { links.push(l); return { key: c, link: l }; },
    },
  });
  await handleInbound(d, 'sess', 'Engine', msg);
  assert.equal(links.length, 1);
  assert.equal('name' in links[0], false);
  assert.equal('phone' in links[0], false);
});

test('a non-422 failure leaves the phone unrecorded, so it is retried (#114)', async () => {
  const updates: unknown[] = [];
  const patches: Array<Record<string, unknown>> = [];
  const { deps: d, posted } = makeDeps({
    client: {
      updateContact: async (...args: unknown[]) => {
        updates.push(args);
        throw Object.assign(new Error('chatwoot 503'), { status: 503 });
      },
    },
    store: {
      getByChat: async () => ({ conversationId: 55, contactId: 9, sourceId: 'src', name: 'Budi', assigneeRead: true }),
      patch: async (_s: string, _c: string, patch: Record<string, unknown>) => void patches.push(patch),
    },
  });
  await handleInbound(d, 'sess', 'Engine', msg);
  assert.equal(posted.length, 1); // still never blocks the relay
  assert.deepEqual(patches, []); // nothing recorded: a transient failure must not suppress the retry
  await handleInbound(d, 'sess', 'Engine', { ...msg, id: 'm2' } as IncomingMessage);
  assert.equal(updates.length, 2); // so the next message tries again
});

test('inbound messages with empty msg.id both relay without poisoning seen dedup', async () => {
  const seenIds: string[] = [];
  const { deps: d, posted } = makeDeps({
    store: {
      hasSeen: async (_k: string, id: string) => seenIds.includes(id),
      markSeen: async (_k: string, id: string) => void seenIds.push(id),
    },
  });
  await handleInbound(d, 'sess', 'Engine', { ...msg, id: '', body: 'first id-less' } as IncomingMessage);
  await handleInbound(d, 'sess', 'Engine', { ...msg, id: '', body: 'second id-less' } as IncomingMessage);
  assert.deepEqual(posted.map(p => p.c), ['first id-less', 'second id-less']);
  assert.equal(seenIds.includes(''), false, 'must not write empty seen id');
});

function fakeStorage(): PluginStorage {
  const m = new Map<string, unknown>();
  return {
    get: async <T>(k: string) => (m.has(k) ? (m.get(k) as T) : null),
    set: async (k: string, v: unknown) => void m.set(k, v),
    delete: async (k: string) => void m.delete(k),
    list: async () => [...m.keys()],
  };
}

test('a 404 of the proxy in front of Chatwoot leaves the chat in its conversation and queues the message', async () => {
  const unlinked: string[] = [];
  const { deps: d, counts } = makeDeps({
    client: { postText: async () => { throw Object.assign(new Error('Chatwoot POST -> 404'), { status: 404 }); } },
    store: {
      getByChat: async () => ({ conversationId: 55, contactId: 9, sourceId: 'src', name: 'Budi', phone: '+621' }),
      unlinkByChatId: async (_s: string, c: string) => void unlinked.push(c),
    },
  });
  await handleInbound(d, 'sess', 'Engine', msg);
  assert.deepEqual(unlinked, []);
  assert.equal(counts().convs, 0);
  assert.deepEqual(await queuedIds(d), ['m1']);
});

test('inbound 404 recovery hands the chat back to the bots when the deleted conversation held it', async () => {
  const upsertKeys: HandoverKey[] = [];
  const mappings: PluginMappingsCapability = {
    upsert: async key => void upsertKeys.push(key),
    get: async () => null,
    getByProvider: async () => null,
  };
  const mappingStore = new MappingStore(fakeStorage(), mappings);
  await mappingStore.link('sess', '621@c.us', 'inst', { conversationId: 55, contactId: 9, sourceId: 'oldSrc', name: 'Budi', handoverState: 'human' });

  const { deps: d, handovers, posted } = makeDeps({
    store: realStore(mappingStore),
    client: {
      postText: async (id: number, c: string) => {
        if (id === 55) throw Object.assign(new Error('Chatwoot POST -> 404'), { status: 404, gone: true });
        posted.push({ id, c });
        return { id: 1 };
      },
      searchContact: async () => ({ id: 9, sourceId: 'newSrc' }),
      findOpenConversation: async () => null,
      createConversation: async () => 88,
    },
  });
  await handleInbound(d, 'sess', 'Engine', { ...msg, id: 'm-404-create' } as IncomingMessage);
  assert.deepEqual(posted, [{ id: 88, c: 'hello' }]);
  assert.equal(handovers.length, 1);
  assert.equal(handovers[0][1], 'bot');
  assert.deepEqual(handovers[0][0], upsertKeys[upsertKeys.length - 1]);
  assert.deepEqual(handovers[0][0], { sessionId: 'sess', chatId: '621@c.us', instanceId: 'inst' });
});

test('inbound 404 recovery reusing an existing open conversation does not reset handover', async () => {
  const { deps: d, handovers, posted } = makeDeps({
    client: {
      postText: async (id: number, c: string) => {
        if (id === 55) throw Object.assign(new Error('Chatwoot POST -> 404'), { status: 404, gone: true });
        posted.push({ id, c });
        return { id: 1 };
      },
      searchContact: async () => ({ id: 9, sourceId: 'newSrc' }),
      findOpenConversation: async () => 88,
    },
  });
  await d.store.link('sess', '621@c.us', 'inst', { conversationId: 55, contactId: 9, sourceId: 'oldSrc', name: 'Budi', handoverState: 'human' });
  await handleInbound(d, 'sess', 'Engine', { ...msg, id: 'm-404-reuse' } as IncomingMessage);
  assert.deepEqual(posted, [{ id: 88, c: 'hello' }]);
  assert.deepEqual(handovers, []);
});

test('inbound 404 recovery keeps the handover when the deleted conversation recorded no hold', async () => {
  // The chat can be held through another conversation of the same contact (a lid thread and a phone
  // thread); a hold this link never recorded is not this conversation's to release.
  for (const recorded of [undefined, 'bot', 'closed'] as const) {
    const { deps: d, handovers, posted } = makeDeps({
      client: {
        postText: async (id: number, c: string) => {
          if (id === 55) throw Object.assign(new Error('Chatwoot POST -> 404'), { status: 404, gone: true });
          posted.push({ id, c });
          return { id: 1 };
        },
        searchContact: async () => ({ id: 9, sourceId: 'newSrc' }),
        findOpenConversation: async () => null,
        createConversation: async () => 88,
      },
    });
    await d.store.link('sess', '621@c.us', 'inst', { conversationId: 55, contactId: 9, sourceId: 'oldSrc', name: 'Budi', handoverState: recorded });
    await handleInbound(d, 'sess', 'Engine', { ...msg, id: `m-404-${recorded}` } as IncomingMessage);
    assert.deepEqual(posted, [{ id: 88, c: 'hello' }]);
    assert.deepEqual(handovers, []);
  }
});

// A store the test can look into.
const realStore = (mappingStore: MappingStore) => mappingStore as unknown as Record<string, unknown>;
const noMappings: PluginMappingsCapability = { upsert: async () => {}, get: async () => null, getByProvider: async () => null };

test('inbound 404 recovery drops both id forms linked to the deleted conversation and relays at once', async () => {
  // A migrated contact whose lid was adopted onto its phone thread by an earlier version: two links, one conversation.
  const storage = fakeStorage();
  await storage.set('conv:sess:123@lid', { conversationId: 55, contactId: 9, sourceId: 'src', name: 'Budi' });
  await storage.set('conv:sess:621@c.us', { conversationId: 55, contactId: 9, sourceId: 'src', name: 'Budi', handoverState: 'human' });
  const mappingStore = new MappingStore(storage, noMappings);
  const { deps: d, handovers, posted, lost } = makeDeps({
    engine: { canonicalChatId: async (_s: string, c: string) => (c === '123@lid' ? '621@c.us' : c) },
    store: realStore(mappingStore),
    client: {
      postText: async (id: number, c: string) => {
        if (id === 55) throw Object.assign(new Error('Chatwoot POST -> 404'), { status: 404, gone: true });
        posted.push({ id, c });
        return { id: 1 };
      },
      searchContact: async () => ({ id: 9, sourceId: 'src' }),
      findOpenConversation: async () => null,
      createConversation: async () => 88,
    },
  });
  await handleInbound(d, 'sess', 'Engine', { ...msg, id: 'm-404-both', chatId: '123@lid', from: '123@lid' } as IncomingMessage);
  assert.deepEqual(posted, [{ id: 88, c: 'hello' }]);
  assert.deepEqual(lost, []);
  assert.equal(await mappingStore.getByChat('sess', '621@c.us'), null);
  assert.equal((await mappingStore.getByChat('sess', '123@lid'))?.conversationId, 88);
  assert.deepEqual(handovers.map(h => h[1]), ['bot']);
});

test('inbound 404 recovery leaves a link another recovery already moved to a live conversation', async () => {
  const mappingStore = new MappingStore(fakeStorage(), noMappings);
  await mappingStore.link('sess', '621@c.us', 'inst', { conversationId: 55, contactId: 9, sourceId: 'src', name: 'Budi', handoverState: 'human' });
  let created = 0;
  const { deps: d, handovers, posted } = makeDeps({
    store: realStore(mappingStore),
    client: {
      postText: async (id: number, c: string) => {
        if (id !== 55) {
          posted.push({ id, c });
          return { id: 1 };
        }
        // While this request was out, an own-send recovery relinked the chat and an agent took the result.
        await mappingStore.link('sess', '621@c.us', 'inst', { conversationId: 88, contactId: 9, sourceId: 'new', name: 'Budi', handoverState: 'human', handoverAt: 2000 });
        throw Object.assign(new Error('Chatwoot POST -> 404'), { status: 404, gone: true });
      },
      searchContact: async () => ({ id: 9, sourceId: 'new' }),
      findOpenConversation: async () => null,
      createConversation: async () => { created++; return 99; },
    },
  });
  await handleInbound(d, 'sess', 'Engine', { ...msg, id: 'm-404-moved' } as IncomingMessage);
  assert.deepEqual(posted, [{ id: 88, c: 'hello' }]);
  assert.equal(created, 0);
  assert.deepEqual(handovers, []);
  const link = await mappingStore.getByChat('sess', '621@c.us');
  assert.deepEqual([link?.conversationId, link?.handoverState, link?.handoverAt], [88, 'human', 2000]);
});

test('inbound 404 recovery still relays the message when the handover reset fails', async () => {
  const logs: string[] = [];
  const { deps: d, posted, lost } = makeDeps({
    log: m => void logs.push(m),
    handover: { set: async () => { throw new Error('capability call rejected'); } },
    client: {
      postText: async (id: number, c: string) => {
        if (id === 55) throw Object.assign(new Error('Chatwoot POST -> 404'), { status: 404, gone: true });
        posted.push({ id, c });
        return { id: 1 };
      },
      searchContact: async () => ({ id: 9, sourceId: 'newSrc' }),
      findOpenConversation: async () => null,
      createConversation: async () => 88,
    },
  });
  await d.store.link('sess', '621@c.us', 'inst', { conversationId: 55, contactId: 9, sourceId: 'oldSrc', name: 'Budi', handoverState: 'human' });
  await handleInbound(d, 'sess', 'Engine', { ...msg, id: 'm-404-reset-fails' } as IncomingMessage);
  assert.deepEqual(posted, [{ id: 88, c: 'hello' }]);
  assert.deepEqual(lost, []);
  assert.deepEqual(logs, ['handover reset after conversation rebuild failed']);
});
