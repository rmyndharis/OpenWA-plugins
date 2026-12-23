import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isBroadcastJid } from './jid.ts';

// Identical copies of this helper in the other responders are kept in sync by scripts/shared-copies.test.mjs.
test('a channel, a broadcast list, a status and WhatsApp\'s own assistant are no conversation to answer', () => {
  for (const id of [
    '120363000000000000@newsletter',
    '1700000000@broadcast',
    'status@broadcast',
    '867051314767696@bot',
    '13135550002@c.us',
    '13135550002@s.whatsapp.net',
    '13165550012@c.us',
  ]) {
    assert.equal(isBroadcastJid(id), true, id);
  }
});

test('people and groups are', () => {
  for (const id of ['628110000001@c.us', '131355500021@c.us', '13135550002@lid', '120363000000000000@g.us', 'odd']) {
    assert.equal(isBroadcastJid(id), false, id);
  }
});
