import { test } from 'node:test';
import assert from 'node:assert/strict';
import { placeholderFor, relayMessage, resolvePhone } from './relay.ts';
import { pluginWorld, RINA } from './fixtures/plugin-world.ts';
import type { IncomingMessage } from '../types/openwa';

test('group messages never get a phone, regardless of senderPhone or canonical', () => {
  assert.equal(resolvePhone({ isGroup: true, senderPhone: '+621' }, '621@c.us'), undefined);
  assert.equal(resolvePhone({ isGroup: true }, '120@g.us'), undefined);
});

test('senderPhone wins when set — normalized to +digits regardless of host-side formatting', () => {
  assert.equal(resolvePhone({ isGroup: false, senderPhone: '1234567890' }, '118367890123478@lid'), '+1234567890');
  assert.equal(resolvePhone({ isGroup: false, senderPhone: '+1234567890' }, '118367890123478@lid'), '+1234567890');
  // Separators / spaces / country-code prefixes the host might pass through.
  assert.equal(resolvePhone({ isGroup: false, senderPhone: '+1 123 456 7890' }, '118367890123478@lid'), '+11234567890');
  assert.equal(resolvePhone({ isGroup: false, senderPhone: '62-81-234-567' }, '6281234567@c.us'), '+6281234567');
});

test('senderPhone that strips to empty digits falls through to the canonical source', () => {
  // A malformed sender like '--' yields no digits; the helper must not emit a bare '+'.
  assert.equal(
    resolvePhone({ isGroup: false, senderPhone: '--' }, '1234567890@c.us'),
    '+1234567890',
  );
});

test('a canonical user-part that is not valid E.164 yields no phone at all', () => {
  // Chatwoot validates phone_number as E.164 and 422s the WHOLE contact write on a miss, which the create
  // path cannot absorb: createContact's 422 handler only recovers from a uniqueness clash, so a malformed
  // value rethrows and burns the message's retry budget into the dead-letter queue.
  assert.equal(resolvePhone({ isGroup: false }, '1183678901234780@c.us'), undefined); // 16 digits, over E.164
  assert.equal(resolvePhone({ isGroup: false }, '0621@c.us'), undefined); // a leading zero is not E.164
});

test('canonical `<digits>@c.us` is the phone when senderPhone is absent', () => {
  assert.equal(resolvePhone({ isGroup: false }, '1234567890@c.us'), '+1234567890');
  assert.equal(resolvePhone({ isGroup: false, senderPhone: null }, '6281234567@c.us'), '+6281234567');
  assert.equal(resolvePhone({ isGroup: false, senderPhone: undefined }, '6281234567@c.us'), '+6281234567');
  assert.equal(resolvePhone({ isGroup: false, senderPhone: '' }, '6281234567@c.us'), '+6281234567');
});

test('unresolved `@lid` (canonical stays `@lid`) yields no phone — pre-fix behavior preserved', () => {
  assert.equal(resolvePhone({ isGroup: false }, '118367890123478@lid'), undefined);
  assert.equal(resolvePhone({ isGroup: false, senderPhone: null }, '118367890123478@lid'), undefined);
});

test('groups (`@g.us`) and special channels (`@broadcast`, `@newsletter`) yield no phone', () => {
  assert.equal(resolvePhone({ isGroup: false }, '120363@g.us'), undefined);
  // Defensive: a chat-the-platform-doesn't-know should never produce a spurious +digits.
  assert.equal(resolvePhone({ isGroup: false }, 'newsletter@newsletter'), undefined);
  assert.equal(resolvePhone({ isGroup: false }, 'something@broadcast'), undefined);
  // A bare id (no @-suffixed domain, treated as `unknown` by the host's toNeutral) → no phone; the helper
  // does not guess at unrecognised formats, so a downstream createContact falls back to identifier-only.
  assert.equal(resolvePhone({ isGroup: false }, 'not-a-jid'), undefined);
});

test('`msg.contact?.number` is intentionally NOT consulted — it can carry lid digits for @lid senders', () => {
  // Even if the host happened to populate contact.number (= LID digits, never the real phone), the helper
  // drops it: using it would silently set a wrong phone on the contact and corrupt future merges.
  // We model the runtime shape (senderPhone undefined, contact.number the lid digits) and assert the
  // helper returns the canonical phone — which for an unresolved id is undefined, not the lid digits.
  const msgWithContact = {
    id: 'x', from: 'x', to: 'y', chatId: '118369936273478@lid', body: 'hi', type: 'chat',
    timestamp: 0, fromMe: false, isGroup: false,
    senderPhone: undefined, contact: { number: '118369936273478' },
  } as IncomingMessage;
  assert.equal(resolvePhone(msgWithContact, '118369936273478@lid'), undefined);
});

// ── placeholderFor ──────────────────────────────────────────────────────────────────────────────────
// Chatwoot rejects empty content with a 422, and the message is already marked seen by then — so an
// empty placeholder is a dropped message, not a cosmetic issue.

const bodyless = (type: string, over: Partial<IncomingMessage> = {}): IncomingMessage =>
  ({ id: 'p1', from: 'x', to: 'y', chatId: 'c@wa', body: '', type, timestamp: 0, fromMe: false, isGroup: false, ...over }) as IncomingMessage;

test('a poll relays as a marker instead of an empty bubble', () => {
  assert.equal(placeholderFor(bodyless('poll')), '📊 Poll');
});

test('every bodyless message type yields non-empty content', () => {
  for (const type of ['voice', 'sticker', 'location', 'image', 'video', 'audio', 'contact', 'poll', 'document',
                      'call', 'revoked', 'masked', 'unknown', '']) {
    assert.ok(placeholderFor(bodyless(type)).trim().length > 0, `type '${type}' produced empty content`);
  }
});

test('an unrecognized type falls back to its own name rather than an empty string', () => {
  assert.equal(placeholderFor(bodyless('revoked')), '💬 revoked');
  assert.equal(placeholderFor(bodyless('some-future-type')), '💬 some-future-type');
});

test('a real body still wins over any placeholder', () => {
  assert.equal(placeholderFor(bodyless('unknown', { body: 'actual text' })), 'actual text');
  // Whitespace is not a body — it would still be a 422.
  assert.equal(placeholderFor(bodyless('unknown', { body: '   ' })), '💬 unknown');
});

test('a location without coordinates whose body is a base64 thumbnail relays as the location placeholder', async () => {
  const { KeyedAsyncLock } = await import('./chat-lock.ts');
  const posted: string[] = [];
  const deps = {
    lock: new KeyedAsyncLock(),
    client: {
      postText: async (_conv: number, content: string) => {
        posted.push(content);
        return { id: 1 };
      },
    },
    store: { hasSeen: async () => false, markSeen: async () => {} },
    relayMedia: false, relayOwnMessages: true,
  };
  const jpegThumb = `/9j/4AAQSkZJRgABAQAAAQABAAD/${'A'.repeat(240)}`;
  await relayMessage(
    deps as never,
    'sess',
    55,
    bodyless('location', { body: jpegThumb }),
    'outgoing',
  );
  assert.deepEqual(posted, ['📍 Location']);
});

// ── what a message reads as in Chatwoot ─────────────────────────────────────────────────────────────

test('a message whose file is missing says what it came with, above its caption', async t => {
  const w = pluginWorld(t);
  await w.start();
  const gone = (mimetype: string, filename?: string) => ({ media: { mimetype, filename, omitted: true, sizeBytes: 61_000_000 } });
  await w.write('the broken part', { type: 'image', ...gone('image/jpeg') });
  await w.write('look at 0:12', { type: 'video' }); // an own message can come without a media block
  await w.write('signed', { type: 'document', ...gone('application/pdf', 'contract.pdf') });
  await w.write('contract.pdf', { type: 'document', ...gone('application/pdf', 'contract.pdf') });
  await w.write('Your code is 123', { type: 'unknown', ...gone('image/png') });
  await w.write('🛍️', { type: 'product', product: { productId: 'P1', title: 'Chair' }, ...gone('image/jpeg') });
  assert.deepEqual(w.thread(RINA), [
    '📷 Photo\nthe broken part', '🎥 Video\nlook at 0:12', '📎 contract.pdf\nsigned', '📎 contract.pdf', '📎 Attachment\nYour code is 123',
    '🛍️ Chair (product P1)\n🛍️',
  ]);
});

test('a picture is not posted as a text', async t => {
  const w = pluginWorld(t);
  await w.start();
  const picture = `/9j/${'A'.repeat(300)}`; // whatsapp-web.js up to OpenWA 0.42.0, for a message without a file
  await w.write(picture, { type: 'image' });
  await w.write(picture, { type: 'unknown' }); // a business message with buttons under a picture
  await w.write(picture);
  const invoice = 'lnbc'.repeat(60);
  await w.write(invoice, { type: 'video' });
  assert.deepEqual(w.thread(RINA), ['\u{1F4F7} Photo', '\u{1F4AC} unknown', picture, `\u{1F3A5} Video\n${invoice}`]);
});

test('so does one whose file the settings leave out, or is too large for the retry queue', async t => {
  const w = pluginWorld(t);
  await w.start();
  const photo = (bytes: number) => ({ type: 'image' as const, media: { mimetype: 'image/jpeg', filename: 'a.jpg', data: Buffer.alloc(bytes).toString('base64') } });
  await w.write('here it is', photo(300_000));
  let failures = 2; // once as it comes in, once as the next one asks for it
  w.refuse = (method, path) => (method === 'POST' && path.endsWith('/messages') && failures-- > 0 ? { status: 502 } : null);
  await w.write('the broken part', photo(300_000));
  await w.wait(2);
  w.config = { ...w.config, relayMedia: false };
  await w.write('and the box', photo(10));
  await w.write('', photo(10));
  assert.deepEqual(w.thread(RINA), ['here it is<a.jpg>', '📷 Photo\nthe broken part', '📷 Photo\nand the box', '📷 Photo']);
});

test('in a group every sender is named, but the account itself only by a name it has', async t => {
  const w = pluginWorld(t);
  await w.start();
  const group = { chatId: '1203@g.us', isGroup: true };
  await w.write('hello', { ...group, author: '62811@c.us', contact: { pushName: 'Rina' } });
  await w.write('hi', { ...group, author: '62822@c.us' });
  await w.write('hey', group);
  await w.write('Closed tomorrow.', { ...group, fromMe: true });
  await w.write('We are here.', { ...group, fromMe: true, type: 'location', location: { latitude: 1, longitude: 2 } });
  await w.write('Open again.', { ...group, fromMe: true, contact: { pushName: 'The shop' } });
  assert.deepEqual(w.thread('1203@g.us'), [
    '*Rina:* hello', '*62822@c.us:* hi', '*unknown:* hey', 'Closed tomorrow.', '📍 https://maps.google.com/?q=1,2\nWe are here.', '*The shop:* Open again.',
  ]);
});

test('a location reads as its place, its link and the text written with it', async t => {
  const w = pluginWorld(t);
  await w.start();
  const at = { latitude: 1, longitude: 2 };
  const map = `/9j/${'A'.repeat(300)}`; // the body of a location without a text on whatsapp-web.js
  await w.write('on my way', { type: 'location', location: at });
  await w.write('', { type: 'location', location: { ...at, description: 'Office', address: '1 High Street' } });
  // whatsapp-web.js puts the address into the description as well.
  await w.write(map, { type: 'location', location: { ...at, description: 'Office\n1 High Street', address: '1 High Street', url: 'https://office.example' } });
  await w.write(map, { type: 'location', location: { ...at, description: '1 High Street', address: '1 High Street' } });
  assert.deepEqual(w.thread(RINA), [
    '📍 https://maps.google.com/?q=1,2\non my way',
    '📍 Office \u2014 1 High Street\nhttps://maps.google.com/?q=1,2',
    '📍 Office \u2014 1 High Street\nhttps://office.example',
    '📍 1 High Street\nhttps://maps.google.com/?q=1,2',
  ]);
});

test('a quoted message Chatwoot cannot find is quoted in the text', async t => {
  const w = pluginWorld(t);
  await w.start();
  const first = await w.write('I want the blue one');
  await w.reply('Shall I ship it today?');
  const question = await w.reply('Shall I cancel the red one?\nIt is **paid**.');
  const quote = (id: string, body: string) => ({ quotedMessage: { id, body } });
  await w.write('this one, sorry', quote(first.id, first.body));
  await w.write('yes please', quote(question, 'Shall I cancel the red one?\nIt is *paid*.'));
  await w.write('like this', { type: 'image', media: { mimetype: 'image/jpeg', filename: 'a.jpg', data: 'AAAA' }, ...quote(question, 'Shall I cancel the red one?') });
  await w.write('is that still true?', quote('3EB0F00000000000000A', 'Free delivery in May'));
  await w.write('here', { type: 'location', location: { latitude: 1, longitude: 2 }, ...quote(question, 'Where are you?') });
  // Nothing to show: a photo without a caption, and a location, whose text on whatsapp-web.js is its map as an image.
  await w.write('this?', quote('3EB0F00000000000000B', ''));
  await w.write('there?', quote('3EB0F00000000000000C', `/9j/${'A'.repeat(300)}`));
  assert.deepEqual(w.thread(RINA).slice(3), [
    '[I want the blue one] this one, sorry',
    '> Shall I cancel the red one?\n> It is *paid*.\n\nyes please',
    '> Shall I cancel the red one?\n\nlike this<a.jpg>',
    '> Free delivery in May\n\nis that still true?',
    '> Where are you?\n\n📍 https://maps.google.com/?q=1,2\nhere',
    'this?',
    'there?',
  ]);
});

test('a long quoted message is cut, and one that cannot be looked up does not cost the answer', async () => {
  const posted: string[] = [];
  const deps = {
    client: { postText: async (_conversationId: number, content: string) => { posted.push(content); return { id: 1 }; } },
    store: {
      hasSeen: async (_kind: string, id: string) => { if (id === 'quoted') throw new Error('the plugin storage could not be read'); return false; },
      markSeen: async () => {},
    },
  };
  const quotedMessage = { id: 'quoted', body: `${'a'.repeat(299)}😀${'b'.repeat(5000)}` };
  await relayMessage(deps as never, 'sess', 55, bodyless('text', { body: 'yes', quotedMessage }), 'incoming');
  assert.deepEqual(posted, [`> ${'a'.repeat(299)}…\n\nyes`]);
});
