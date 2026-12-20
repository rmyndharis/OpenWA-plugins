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

test('createContact on 422 adopts a contact that owns the phone under a different identifier', async () => {
  // A contact created by hand or by another integration holds the phone but not our JID identifier —
  // the identifier search misses it, and before the fallback every message from the chat dead-lettered.
  const { fn, calls } = fakeFetch({
    'POST /api/v1/accounts/3/contacts': { status: 422, body: { message: 'Phone number has already been taken' } },
    'GET /api/v1/accounts/3/contacts/search': {
      body: { payload: [{ id: 21, identifier: 'wa:628123', phone_number: '+628123', contact_inboxes: [{ inbox: { id: 7 }, source_id: 'src-21' }] }] },
    },
    'PUT /api/v1/accounts/3/contacts/21': { body: { id: 21 } },
  });
  const c = new ChatwootClient(fn, cfg);
  assert.deepEqual(await c.createContact('628123@c.us', 'Budi', '+628123'), { id: 21, sourceId: 'src-21' });
  // The contact is re-keyed to the JID so future identifier searches resolve it directly.
  const put = calls.find(x => x.init?.method === 'PUT' && x.url.endsWith('/contacts/21'))!;
  assert.deepEqual(JSON.parse(put.init!.body as string), { identifier: '628123@c.us' });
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

test('postMedia on a non-ok response rejects with err.status set (so the 404 mapping-rebuild path can branch on it)', async () => {
  // Inbound/sent recovery branches on `err.status === 404` to rebuild the dangling conversation mapping.
  // json() already attaches status; postMedia did NOT — a media 404 would silently dead-letter. This test
  // pins the status-attaching behaviour in place.
  const { fn } = fakeFetch({ 'POST /api/v1/accounts/3/conversations/55/messages': { status: 404, body: 'gone' } });
  const c = new ChatwootClient(fn, cfg);
  await assert.rejects(
    c.postMedia(55, 'hi', { filename: 'a.jpg', contentType: 'image/jpeg', data: new Uint8Array([1]) }),
    (err: Error & { status?: number }) => err.status === 404,
  );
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
