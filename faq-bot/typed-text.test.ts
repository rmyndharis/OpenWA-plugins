import { test } from 'node:test';
import assert from 'node:assert/strict';
import { typedText } from './typed-text.ts';

const file = { mimetype: 'application/pdf', filename: 'price list.pdf' };

test('the name of a document is not something the contact wrote', () => {
  assert.equal(typedText({ type: 'document', body: 'price list.pdf', media: file }), '');
  assert.equal(typedText({ type: 'document', body: 'price list.pdf', media: { ...file, omitted: true } }), '');
});

test('a caption and a typed text stay', () => {
  assert.equal(typedText({ type: 'document', body: 'is this still right?', media: file }), 'is this still right?');
  assert.equal(typedText({ type: 'text', body: 'price list.pdf' }), 'price list.pdf');
  assert.equal(typedText({ type: 'document', body: '', media: { mimetype: 'application/pdf' } }), '');
  assert.equal(typedText({ type: 'sticker', body: undefined as unknown as string }), '');
});

test('up to OpenWA 0.42.0 whatsapp-web.js can give a preview picture as the text of a message without a file', () => {
  const picture = `/9j/4AAQ${'Sk+Z/Rg'.repeat(300)}==`;
  for (const type of ['image', 'document', 'unknown']) assert.equal(typedText({ type, body: picture }), '');
  assert.equal(typedText({ type: 'unknown', body: 'iVBORw0KGgoAAAANSUhEUg==' }), '');
  assert.equal(typedText({ type: 'text', body: picture }), picture); // somebody pasted it
  assert.equal(typedText({ type: 'image', body: '/9j/ is how a JPEG starts' }), '/9j/ is how a JPEG starts');
});

test('up to OpenWA 0.23.3 a document whose download failed is told by the ending of its name', () => {
  assert.equal(typedText({ type: 'document', body: 'price list.pdf' }), '');
  assert.equal(typedText({ type: 'document', body: 'Notes 2024.DOCX' }), '');
  assert.equal(typedText({ type: 'document', body: 'is this still right?' }), 'is this still right?');
  assert.equal(typedText({ type: 'document', body: 'it costs 12.50' }), 'it costs 12.50');
});
