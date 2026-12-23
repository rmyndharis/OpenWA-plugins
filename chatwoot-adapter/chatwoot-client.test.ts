import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChatwootClient } from './chatwoot-client.ts';

function fakeFetch(routes: Record<string, { status?: number; body: unknown }>) {
  const calls: Array<{ url: string; init?: { method?: string; headers?: Record<string, string>; body?: unknown } }> = [];
  const fn = async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array }) => {
    calls.push({ url, init });
    const r = routes[`${init?.method ?? 'GET'} ${new URL(url).pathname}`] ?? { body: {} };
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, body: JSON.stringify(r.body) };
  };
  return { fn, calls };
}
const cfg = { baseUrl: 'https://chat.acme.com', apiToken: 'tok', accountId: 3, inboxId: 7 };

test('searchContact matches on identifier (WA JID) and returns the inbox source_id', async () => {
  const { fn } = fakeFetch({
    'GET /api/v1/accounts/3/contacts/search': {
      body: {
        payload: [
          { id: 11, identifier: '621@c.us', contact_inboxes: [{ inbox: { id: 7 }, source_id: 'src-11' }] },
          { id: 12, identifier: 'other@c.us' },
        ],
      },
    },
  });
  const c = new ChatwootClient(fn, cfg);
  assert.deepEqual(await c.searchContact('621@c.us'), { id: 11, sourceId: 'src-11' });
  assert.equal(await c.searchContact('missing@c.us'), null);
});

test('createContact on 422 re-searches and returns the existing contact (find-existing)', async () => {
  const { fn } = fakeFetch({
    'POST /api/v1/accounts/3/contacts': { status: 422, body: { message: 'already exists' } },
    'GET /api/v1/accounts/3/contacts/search': {
      body: { payload: [{ id: 11, identifier: '621@c.us', contact_inboxes: [{ inbox: { id: 7 }, source_id: 'src-11' }] }] },
    },
  });
  const c = new ChatwootClient(fn, cfg);
  assert.deepEqual(await c.createContact('621@c.us', 'Budi'), { id: 11, sourceId: 'src-11' });
});

test('createContact on 422 adopts a contact that owns the phone and gives it the JID it lacks', async () => {
  // A contact created by hand holds the phone but no identifier: the identifier search misses it, and
  // before the fallback every message from the chat dead-lettered.
  const { fn, calls } = fakeFetch({
    'POST /api/v1/accounts/3/contacts': { status: 422, body: { message: 'Phone number has already been taken' } },
    'GET /api/v1/accounts/3/contacts/search': {
      body: { payload: [{ id: 21, identifier: null, phone_number: '+628123', contact_inboxes: [{ inbox: { id: 7 }, source_id: 'src-21' }] }] },
    },
    'PUT /api/v1/accounts/3/contacts/21': { body: { id: 21 } },
  });
  const c = new ChatwootClient(fn, cfg);
  assert.deepEqual(await c.createContact('628123@c.us', 'Budi', '+628123'), { id: 21, sourceId: 'src-21' });
  // The contact gets the JID so future identifier searches resolve it directly.
  const put = calls.find(x => x.init?.method === 'PUT' && x.url.endsWith('/contacts/21'))!;
  assert.deepEqual(JSON.parse(put.init!.body as string), { identifier: '628123@c.us' });
});

test('createContact adoption leaves the identifier another system gave the contact', async () => {
  // A shop that signs its customers in to the Chatwoot widget looks them up by this id. Overwritten, the
  // next sign-in makes a second contact and the two conversations stay apart.
  const { fn, calls } = fakeFetch({
    'POST /api/v1/accounts/3/contacts': { status: 422, body: { message: 'Phone number has already been taken' } },
    'GET /api/v1/accounts/3/contacts/search': {
      body: { payload: [{ id: 24, identifier: 'shop-user-42', phone_number: '+628123', contact_inboxes: [{ inbox: { id: 7 }, source_id: 'src-24' }] }] },
    },
  });
  const c = new ChatwootClient(fn, cfg);
  assert.deepEqual(await c.createContact('628123@c.us', 'Budi', '+628123'), { id: 24, sourceId: 'src-24' });
  assert.equal(calls.some(x => x.init?.method === 'PUT'), false);
});

test('createContact adoption never re-keys a contact already keyed to a WA JID', async () => {
  // The phone can collide with a contact this adapter itself minted under the OTHER JID form (a chat seen
  // as @lid before the lid->phone cache warmed, or the reverse). Adopting it is right; overwriting its
  // identifier is not — that would flip the contact between the two forms on every mapping-loss event.
  const { fn, calls } = fakeFetch({
    'POST /api/v1/accounts/3/contacts': { status: 422, body: { message: 'Phone number has already been taken' } },
    'GET /api/v1/accounts/3/contacts/search': {
      body: { payload: [{ id: 23, identifier: '628123@c.us', phone_number: '+628123', contact_inboxes: [{ inbox: { id: 7 }, source_id: 'src-23' }] }] },
    },
  });
  const c = new ChatwootClient(fn, cfg);
  assert.deepEqual(await c.createContact('118367890123478@lid', 'Budi', '+628123'), { id: 23, sourceId: 'src-23' });
  assert.equal(calls.some(x => x.init?.method === 'PUT'), false);
});

test('createContact adoption still returns the contact when the identifier re-key fails', async () => {
  const { fn } = fakeFetch({
    'POST /api/v1/accounts/3/contacts': { status: 422, body: { message: 'taken' } },
    'GET /api/v1/accounts/3/contacts/search': {
      body: { payload: [{ id: 22, phone_number: '+628123', contact_inboxes: [{ inbox: { id: 7 }, source_id: 'src-22' }] }] },
    },
    'PUT /api/v1/accounts/3/contacts/22': { status: 422, body: { message: 'identifier taken elsewhere' } },
  });
  const c = new ChatwootClient(fn, cfg);
  assert.deepEqual(await c.createContact('628123@c.us', 'Budi', '+628123'), { id: 22, sourceId: 'src-22' });
});

test('createContact on 422 with no identifier or phone match rethrows the original error', async () => {
  const { fn } = fakeFetch({
    'POST /api/v1/accounts/3/contacts': { status: 422, body: { message: 'taken' } },
    'GET /api/v1/accounts/3/contacts/search': { body: { payload: [{ id: 30, phone_number: '+9999' }] } },
  });
  const c = new ChatwootClient(fn, cfg);
  await assert.rejects(
    c.createContact('628123@c.us', 'Budi', '+628123'),
    (err: Error & { status?: number }) => err.status === 422,
  );
});

test('postText posts an incoming message with the api token header', async () => {
  const { fn, calls } = fakeFetch({ 'POST /api/v1/accounts/3/conversations/55/messages': { body: { id: 999 } } });
  const res = await new ChatwootClient(fn, cfg).postText(55, 'hello');
  assert.equal(res.id, 999);
  const last = calls.at(-1)!;
  assert.deepEqual(JSON.parse(last.init!.body as string), { content: 'hello', message_type: 'incoming', private: false });
  assert.equal(last.init!.headers!['api_access_token'], 'tok');
});

test('postText and postMedia honor an outgoing message_type (backfilled business messages)', async () => {
  const { fn, calls } = fakeFetch({ 'POST /api/v1/accounts/3/conversations/55/messages': { body: { id: 1 } } });
  const c = new ChatwootClient(fn, cfg);
  await c.postText(55, 'sent by agent', { messageType: 'outgoing' });
  assert.equal(JSON.parse(calls.at(-1)!.init!.body as string).message_type, 'outgoing');
  await c.postMedia(55, '', { filename: 'x.jpg', contentType: 'image/jpeg', data: new Uint8Array([1]) }, { messageType: 'outgoing' });
  const raw = Buffer.from(calls.at(-1)!.init!.body as Uint8Array).toString('latin1');
  assert.match(raw, /name="message_type"\r\n\r\noutgoing/);
});

test('sourceIds looks back one list of messages at a time until it has enough, and through five of them at most', async () => {
  const asked: string[] = [];
  const c = new ChatwootClient(async url => {
    const { search, searchParams } = new URL(url);
    asked.push(search);
    const before = Number(searchParams.get('before') ?? 201);
    const payload = Array.from({ length: 20 }, (_, i) => before - 20 + i).map(id => ({ id, created_at: 1000 + id, source_id: id % 2 ? null : `wa${id}` }));
    return { ok: true, status: 200, body: JSON.stringify({ payload }) };
  }, cfg);
  assert.equal((await c.sourceIds(9))?.length, 50);
  assert.deepEqual(asked.splice(0), ['', '?before=181', '?before=161', '?before=141', '?before=121']);
  const since: number[] = [];
  const ids = await c.sourceIds(9, (found, oldest) => (since.push(oldest), found.includes('wa170')));
  assert.deepEqual([ids?.includes('wa170'), since, asked.length], [true, [1181, 1161], 2]);
});

test('updateContact PUTs the new name to the contact', async () => {
  const { fn, calls } = fakeFetch({ 'PUT /api/v1/accounts/3/contacts/9': { body: { id: 9 } } });
  await new ChatwootClient(fn, cfg).updateContact(9, 'Budi');
  const last = calls.at(-1)!;
  assert.equal(last.init!.method, 'PUT');
  assert.deepEqual(JSON.parse(last.init!.body as string), { name: 'Budi' });
});

test('updateContact sends only the fields it was given, so neither can clear the other', async () => {
  const { fn, calls } = fakeFetch({ 'PUT /api/v1/accounts/3/contacts/9': { body: { id: 9 } } });
  const c = new ChatwootClient(fn, cfg);
  await c.updateContact(9, 'Budi', '+628123');
  assert.deepEqual(JSON.parse(calls.at(-1)!.init!.body as string), { name: 'Budi', phone_number: '+628123' });
  await c.updateContact(9, undefined, '+628123');
  // No `name` key at all: an absent key leaves Chatwoot's value alone, an empty one would overwrite it.
  assert.deepEqual(JSON.parse(calls.at(-1)!.init!.body as string), { phone_number: '+628123' });
});

test('postText forwards source_id and the in_reply_to_external_id thread pointer when given', async () => {
  const { fn, calls } = fakeFetch({ 'POST /api/v1/accounts/3/conversations/55/messages': { body: { id: 1 } } });
  await new ChatwootClient(fn, cfg).postText(55, '..', { sourceId: 'wa1', inReplyToExternalId: 'wa0' });
  const body = JSON.parse(calls.at(-1)!.init!.body as string);
  assert.equal(body.source_id, 'wa1');
  assert.deepEqual(body.content_attributes, { in_reply_to_external_id: 'wa0' });
});

test('postMedia marks a voice note and threads it (is_voice_message + source_id in the multipart body)', async () => {
  const { fn, calls } = fakeFetch({ 'POST /api/v1/accounts/3/conversations/55/messages': { body: { id: 2 } } });
  await new ChatwootClient(fn, cfg).postMedia(
    55,
    '',
    { filename: 'voice.ogg', contentType: 'audio/ogg', data: new Uint8Array([1, 2, 3]) },
    { sourceId: 'wa5', isVoiceMessage: true },
  );
  const raw = Buffer.from(calls.at(-1)!.init!.body as Uint8Array).toString('latin1');
  assert.match(raw, /name="is_voice_message"\r\n\r\ntrue/);
  assert.match(raw, /name="source_id"\r\n\r\nwa5/);
  assert.match(raw, /filename="voice.ogg"/);
});

test('postMedia picks an unpredictable boundary instead of deriving it from the attachment', async () => {
  // The boundary was `----cw<conversationId><data.byteLength>` — both halves derivable from an attachment
  // the sender controls, so crafted bytes carrying that exact boundary would forge extra multipart parts.
  const { fn, calls } = fakeFetch({ 'POST /api/v1/accounts/3/conversations/55/messages': { body: { id: 1 } } });
  const c = new ChatwootClient(fn, cfg);
  const file = { filename: 'a.jpg', contentType: 'image/jpeg', data: new Uint8Array([1, 2, 3]) };
  const boundaryOf = () => /boundary=(.+)$/.exec(calls.at(-1)!.init!.headers!['Content-Type'])![1];

  await c.postMedia(55, '', file);
  const first = boundaryOf();
  await c.postMedia(55, '', file);
  const second = boundaryOf();

  assert.notEqual(first, second, 'two identical posts must not reuse a boundary');
  assert.doesNotMatch(first, /^----cw\d+$/, 'boundary must not be conversation id + byte length');
  // The header and the body must agree, or Chatwoot cannot parse the parts at all.
  const raw = Buffer.from(calls.at(-1)!.init!.body as Uint8Array).toString('latin1');
  assert.ok(raw.startsWith(`--${second}\r\n`), 'body must open with the boundary the header announces');
});

test('a 404 says the conversation is gone only when Chatwoot itself answered it', async () => {
  // The recovery rebuilds the conversation on `gone`. A proxy answers 404 too, while Chatwoot restarts.
  const post = async (body: string, kind: 'text' | 'media') => {
    const c = new ChatwootClient(async () => ({ ok: false, status: 404, body }), cfg);
    const sent = kind === 'text' ? c.postText(55, 'hi') : c.postMedia(55, 'hi', { filename: 'a.jpg', contentType: 'image/jpeg', data: new Uint8Array([1]) });
    return sent.then(() => assert.fail('must reject'), (err: { status?: number; gone?: boolean }) => [err.status, Boolean(err.gone)]);
  };
  for (const kind of ['text', 'media'] as const) {
    assert.deepEqual(await post('{"error":"Resource could not be found"}', kind), [404, true]);
    assert.deepEqual(await post('404 page not found', kind), [404, false]);
    assert.deepEqual(await post('<html><h1>404 Not Found</h1></html>', kind), [404, false]);
    assert.deepEqual(await post('', kind), [404, false]);
  }
});

test('a request without an answer, or with a page instead of JSON, carries a status that says so', async () => {
  const status = (fetch: () => Promise<{ ok: boolean; status: number; body: string }>) =>
    new ChatwootClient(fetch, cfg).postText(55, 'hi').then(() => 'ok', (err: { status?: number }) => err.status);
  assert.equal(await status(async () => { throw new Error('connect ECONNREFUSED 10.0.0.5:443'); }), 0);
  assert.equal(await status(async () => ({ ok: true, status: 200, body: '<html>Sign in to the tunnel</html>' })), 200);
});

test('an upload gets the longest time the host allows, a text the default', async () => {
  const inits: Array<{ timeoutMs?: number } | undefined> = [];
  const c = new ChatwootClient(async (_url, init) => { inits.push(init); return { ok: true, status: 200, body: '{"id":1}' }; }, cfg);
  await c.postMedia(55, '', { filename: 'clip.mp4', contentType: 'video/mp4', data: new Uint8Array([1]) });
  await c.postText(55, 'hi');
  assert.deepEqual(inits.map(i => i?.timeoutMs), [30_000, undefined]);
});

test('searchContact scrubs query strings from rejected fetch errors so phone/JID stays out of healthCheck', async () => {
  const fn = async (url: string) => {
    throw new Error(`Plugin chatwoot-adapter may not fetch ${url} - add its host`);
  };
  const c = new ChatwootClient(fn, cfg);
  await assert.rejects(
    c.searchContact('628123456789@c.us'),
    (err: Error) => !err.message.includes('628123456789') && err.message.includes('/contacts/search?…'),
  );
});

test('setMessageStatus shows an error only with a failed message', async () => {
  const { fn, calls } = fakeFetch({});
  const c = new ChatwootClient(fn, cfg);
  await c.setMessageStatus(55, '31', 'failed', 'Session is not connected.');
  await c.setMessageStatus(55, '31', 'sent');
  assert.deepEqual(calls.map(x => [x.init?.method, new URL(x.url).pathname, JSON.parse(String(x.init?.body))]), [
    ['PATCH', '/api/v1/accounts/3/conversations/55/messages/31', { status: 'failed', external_error: 'Session is not connected.' }],
    ['PATCH', '/api/v1/accounts/3/conversations/55/messages/31', { status: 'sent' }],
  ]);
});
