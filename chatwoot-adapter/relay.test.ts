import { test } from 'node:test';
import assert from 'node:assert/strict';
import { placeholderFor, resolvePhone } from './relay.ts';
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
  const { relayMessage } = await import('./relay.ts');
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
    store: { markSeen: async () => {} },
    relayMedia: false,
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
