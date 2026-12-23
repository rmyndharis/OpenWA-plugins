import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from '../types/openwa';
import type { Awaiting } from './typebot-types.ts';
import { mapReply } from './reply-map.ts';

const msg = (over: Partial<IncomingMessage> = {}): IncomingMessage =>
  ({ id: 'm', from: 'x', to: 'y', chatId: 'c', body: '', type: 'chat', timestamp: 0,
     fromMe: false, isGroup: false, ...over }) as IncomingMessage;

const choice: Awaiting = { kind: 'choice', blockId: 'b', multiple: false, items: [
  { id: '1', content: 'Sales' }, { id: '2', content: 'Support' },
] };

test('numeric choice maps to the item content; out-of-range/non-numeric passes raw text', () => {
  assert.deepEqual(mapReply(choice, msg({ body: '2' })), { kind: 'text', message: 'Support' });
  assert.deepEqual(mapReply(choice, msg({ body: '9' })), { kind: 'text', message: '9' });
  assert.deepEqual(mapReply(choice, msg({ body: 'sales please' })), { kind: 'text', message: 'sales please' });
});

test('multi-choice joins picked contents', () => {
  const multi: Awaiting = { ...choice, multiple: true };
  assert.deepEqual(mapReply(multi, msg({ body: '1, 2' })), { kind: 'text', message: 'Sales, Support' });
});

const list = (...labels: string[]): Awaiting => ({ kind: 'choice', blockId: 'b', multiple: false, items: labels.map((content, i) => ({ id: `i${i}`, content })) });
const answer = (awaiting: Awaiting, body: string) => {
  const reply = mapReply(awaiting, msg({ body }));
  return reply.kind === 'text' ? reply.message : reply;
};

test('one choice: the number as the list shows it or in the digits of any keyboard, and the label in any case', () => {
  for (const typed of ['2', '2.', '2)', ' 2 . ', '2. Support', '2) support', '2.Support', '2 Support', 'support', 'SUPPORT', '٢', '۲', '२']) {
    assert.equal(answer(choice, typed), 'Support', typed);
  }
  assert.equal(answer(list('\u0130ptal', 'Devam'), 'iptal'), '\u0130ptal', 'the capital with the dot of a Turkish keyboard');
  assert.equal(answer(list('\u0130ptal', 'Devam'), 'I\u0307ptal'), '\u0130ptal', 'the letter and its dot as two characters');
  assert.equal(answer(list('Caf\u00e9', 'Tea'), '1. cafe\u0301'), 'Caf\u00e9');
  // Everything else goes to Typebot as it was typed.
  for (const typed of ['3', '0', '2. Sales', '2 of them', '2nd', '22', '2-1', 'I need support']) assert.equal(answer(choice, typed), typed);
  assert.equal(answer(list('1.5', '5', '2.5'), '2.5'), '2.5');
  assert.equal(answer(list('1.5', '5', '3'), '2.5'), '2.5', 'not option 2, although that one is called 5');
});

test('several choices: only a list of numbers picks by number, a label with a number in it does not', () => {
  const days: Awaiting = { ...list('10 Jan', '3 Jan', '2 Jan', '1 Jan'), multiple: true } as Awaiting;
  for (const typed of ['2, 4', '2,4', '2 4', '2. 4.', '2) 4)', '2, 4.', '٢\u060c ٤', '2\uff0c4', '2\u30014']) assert.equal(answer(days, typed), '3 Jan, 1 Jan', typed);
  assert.equal(answer(days, '3'), '2 Jan');
  for (const typed of ['3 Jan', '2 Jan and 1 Jan', '3pm', '2 of them', '1 and 3', '2, 9']) assert.equal(answer(days, typed), typed);
});

test('several pictures: one without a title goes out as its number, options from a variable as the ids Typebot gave them', () => {
  const pictures = (ids: string[], ...titles: string[]): Awaiting => ({
    kind: 'choice', blockId: 'b', multiple: true,
    items: titles.map((title, i) => {
      const picture = `https://cdn.example/photo-${i + 1}.png`;
      return { id: ids[i], content: title || picture, picture };
    }),
  });
  const ids = ['clw1a', 'clw2b', 'clw3c', 'clw4d'];
  for (const typed of ['1, 3', '3 1', '\u0663 \u0661', '1. 3.', '01, 3, 3']) assert.equal(answer(pictures(ids, '', '', '', ''), typed), '1, 3', typed);
  assert.equal(answer(pictures(ids, 'Cat', '', 'Dog', ''), '2, 1'), '1, 2');
  assert.equal(answer(pictures(ids, 'Cat', '', 'Dog', ''), '1, 3'), 'Cat, Dog');
  assert.equal(answer(pictures(['0', '1', '2', '3'], '', '', '', ''), '3, 1'), '0, 2');
  assert.equal(answer(pictures(['0', '1', '2', '3'], 'Cat', '', 'Dog', ''), '1, 3'), 'Cat, Dog');
  // One picture is still named by its address, which no Typebot takes for another option.
  assert.equal(answer({ ...pictures(ids, '', ''), multiple: false } as Awaiting, '2'), 'https://cdn.example/photo-2.png');
});

test('a number, a date or a phone number reaches Typebot in the digits it reads, a free text as it was typed', () => {
  assert.equal(answer({ kind: 'rating', blockId: 'b', min: 1, max: 5 }, '٤'), '4');
  const numeric: Awaiting = { kind: 'text', blockId: 'b', attachmentsEnabled: false, numeric: true };
  assert.equal(answer(numeric, '٢٥/١٢/٢٠٢٦'), '25/12/2026');
  assert.equal(answer(numeric, '٣\u066b٥'), '3.5');
  assert.equal(answer(numeric, '+٦٢٨١'), '+6281');
  assert.equal(answer({ kind: 'text', blockId: 'b', attachmentsEnabled: false }, 'Jl. Merdeka ١٠'), 'Jl. Merdeka ١٠');
});

test('a document sent without a caption is no typed answer, although WhatsApp Web gives it its name as text', () => {
  const text: Awaiting = { kind: 'text', blockId: 'b', attachmentsEnabled: false };
  const report = (body: string) => msg({ type: 'document', body, media: { mimetype: 'application/pdf', filename: 'report.pdf', data: 'AAA' } });
  assert.equal(mapReply(text, report('report.pdf')).kind, 'fallback');
  assert.deepEqual(mapReply(text, report('My report')), { kind: 'text', message: 'My report' });
});

test('file input: media uploads; omitted media falls back; no media prompts', () => {
  const file: Awaiting = { kind: 'file', blockId: 'b' };
  assert.deepEqual(
    mapReply(file, msg({ media: { mimetype: 'image/png', filename: 'p.png', data: 'AAA' } })),
    { kind: 'file', mime: 'image/png', filename: 'p.png', data: 'AAA' },
  );
  assert.equal(mapReply(file, msg({ media: { mimetype: 'image/png', omitted: true } })).kind, 'fallback');
  assert.equal(mapReply(file, msg({ body: 'skip' })).kind, 'fallback');
});

// From host 0.23.2 a shared contact card carries its vCard as the body and a poll its question, so
// `body` alone no longer means the contact typed an answer. A vCard holding a bare in-range digit (a
// street number, an extension) would silently select a numbered choice.
test('a contact card or a poll prompts instead of answering the step', () => {
  const vcard = 'BEGIN:VCARD\nVERSION:3.0\nFN:Budi\nADR:;;2;Jakarta\nEND:VCARD';
  assert.deepEqual(
    mapReply(choice, msg({ body: '2', type: 'text' })),
    { kind: 'text', message: 'Support' },
    'guard rail: as text, a bare 2 does select the second option',
  );
  const card = mapReply(choice, msg({ body: vcard, type: 'contact' }));
  assert.equal(card.kind, 'fallback', 'a contact card must not advance the flow');
  const poll = mapReply(choice, msg({ body: 'Sales', type: 'poll' }));
  assert.equal(poll.kind, 'fallback', 'a poll must not advance the flow');
});

// From host 0.23.5 a Baileys catalog order carries its note (else its title) as the body, so an order
// noting a bare in-range digit would select a numbered choice.
test('an order prompts instead of answering the step', () => {
  const r = mapReply(choice, msg({ body: '2', type: 'order' }));
  assert.equal(r.kind, 'fallback', 'an order must not advance the flow');
});

// From host 0.23.5 a Baileys product card carries its text (else the product title) as the body, so on a
// multi-select step any in-range digit in a title would pick that item.
test('a product card prompts instead of answering the step', () => {
  const multi: Awaiting = { ...choice, multiple: true };
  const r = mapReply(multi, msg({ body: 'Kopi Gayo 1 kg', type: 'product' }));
  assert.equal(r.kind, 'fallback', 'a product card must not advance the flow');
});

test('a contact card at a file step keeps that step\'s own wording', () => {
  const file: Awaiting = { kind: 'file', blockId: 'b' };
  const r = mapReply(file, msg({ body: 'BEGIN:VCARD\nEND:VCARD', type: 'contact' }));
  assert.deepEqual(r, { kind: 'fallback', text: 'Please send a file or photo to continue.' });
});

test('attachment-enabled text inputs reject cards with or without a media envelope', () => {
  const awaiting: Awaiting = { kind: 'text', blockId: 'b', attachmentsEnabled: true };
  for (const type of ['contact', 'poll', 'order', 'product']) {
    for (const media of [undefined, { mimetype: 'image/png', data: 'AAA' }, { mimetype: 'image/png', omitted: true }]) {
      assert.deepEqual(
        mapReply(awaiting, msg({ type, body: 'Shared content', media })),
        { kind: 'fallback', text: 'Please type your answer to continue.' },
        `${type} with media ${JSON.stringify(media)}`,
      );
    }
  }
});

test('a card with media at an optional file step neither uploads nor skips', () => {
  const awaiting: Awaiting = { kind: 'file', blockId: 'b', skipLabel: 'Skip' };
  for (const type of ['contact', 'poll', 'order', 'product']) {
    assert.deepEqual(
      mapReply(awaiting, msg({ type, body: 'Skip', media: { mimetype: 'image/png', data: 'AAA' } })),
      { kind: 'fallback', text: 'Please send a file or photo to continue. Or reply "Skip" to skip this step.' },
    );
  }
});

test('attachment-enabled text inputs still accept ordinary typed text without media', () => {
  assert.deepEqual(
    mapReply({ kind: 'text', blockId: 'b', attachmentsEnabled: true }, msg({ body: '  Please check order 123  ' })),
    { kind: 'text', message: 'Please check order 123' },
  );
});

test('audio-only inputs keep ordinary text and captions as text', () => {
  const awaiting: Awaiting = { kind: 'text', blockId: 'b', attachmentsEnabled: false, audioClipsEnabled: true };
  assert.deepEqual(mapReply(awaiting, msg({ body: 'My answer' })), { kind: 'text', message: 'My answer' });
  assert.deepEqual(
    mapReply(awaiting, msg({ type: 'image', body: 'My caption', media: { mimetype: 'image/png', data: 'AAA' } })),
    { kind: 'text', message: 'My caption' },
  );
});

test('a text step without an accepted upload or caption stays pending', () => {
  for (const [attachmentsEnabled, audioClipsEnabled, type, media] of [
    [false, false, 'image', { mimetype: 'image/png', data: 'AAA' }],
    [false, false, 'voice', { mimetype: 'audio/ogg', data: 'AAA' }],
    [false, true, 'image', { mimetype: 'image/png', data: 'AAA' }],
    [true, true, 'voice', undefined],
    [true, false, 'image', { mimetype: 'image/png', data: '' }],
  ] as const) {
    assert.deepEqual(
      mapReply({ kind: 'text', blockId: 'b', attachmentsEnabled, audioClipsEnabled }, msg({ type, media })),
      { kind: 'fallback', text: 'Please type your answer to continue.' },
      `${type} with attachments=${attachmentsEnabled} audio=${audioClipsEnabled}`,
    );
  }
});

test('an older persisted text input keeps its attachment behavior for a voice note', () => {
  assert.deepEqual(
    mapReply({ kind: 'text', blockId: 'b', attachmentsEnabled: true }, msg({ type: 'voice', media: { mimetype: 'audio/ogg', data: 'AAA' } })),
    { kind: 'file', mime: 'audio/ogg', filename: 'voice', data: 'AAA' },
  );
});

test('an audio-only input asks for an omitted voice note again', () => {
  assert.deepEqual(
    mapReply({ kind: 'text', blockId: 'b', attachmentsEnabled: false, audioClipsEnabled: true }, msg({ type: 'voice', media: { mimetype: 'audio/ogg', omitted: true } })),
    { kind: 'fallback', text: 'That attachment did not come through. Please try sending it again, or type to continue.' },
  );
});

test('typed/free-text and rating pass the raw text through', () => {
  const text: Awaiting = { kind: 'text', blockId: 'b', attachmentsEnabled: false };
  assert.deepEqual(mapReply(text, msg({ body: 'me@x.io' })), { kind: 'text', message: 'me@x.io' });
  const rating: Awaiting = { kind: 'rating', blockId: 'b', min: 1, max: 5 };
  assert.deepEqual(mapReply(rating, msg({ body: '4' })), { kind: 'text', message: '4' });
});

test('an optional file step skips only on its skip label, and only when typed', () => {
  const optional: Awaiting = { kind: 'file', blockId: 'b', skipLabel: 'Lewati' };
  assert.deepEqual(mapReply(optional, msg({ body: ' LEWATI ', type: 'text' })), { kind: 'skip' });
  assert.deepEqual(mapReply({ ...optional, skipLabel: '\u0130leri' }, msg({ body: 'ileri' })), { kind: 'skip' });
  assert.deepEqual(mapReply({ ...optional, skipLabel: '\u0130leri' }, msg({ body: 'I\u0307leri' })), { kind: 'skip' });
  const other = mapReply(optional, msg({ body: 'sebentar ya' }));
  assert.equal(other.kind, 'fallback', 'any other text leaves the step where it is');
  assert.match(other.kind === 'fallback' ? other.text : '', /"Lewati"/);
  const photo = mapReply(optional, msg({ body: 'Lewati', media: { mimetype: 'image/png', filename: 'p.png', data: 'AAA' } }));
  assert.equal(photo.kind, 'file', 'a photo captioned with the word is the file');
  assert.equal(mapReply(optional, msg({ body: 'Lewati', type: 'contact' })).kind, 'fallback', 'a card never skips');
});

test('an attachment that did not come through at a file step does not invite typing', () => {
  const omitted = msg({ media: { mimetype: 'image/png', omitted: true } });
  const required = mapReply({ kind: 'file', blockId: 'b' }, omitted);
  assert.equal(required.kind, 'fallback');
  assert.doesNotMatch(required.kind === 'fallback' ? required.text : '', /type/);
  const optional = mapReply({ kind: 'file', blockId: 'b', skipLabel: 'Skip' }, omitted);
  assert.match(optional.kind === 'fallback' ? optional.text : '', /reply "Skip" to skip/);
  const text = mapReply({ kind: 'text', blockId: 'b', attachmentsEnabled: true }, omitted);
  assert.match(text.kind === 'fallback' ? text.text : '', /or type to continue/);
});

test('shared locations and empty-body messages at choice or rating steps prompt instead of advancing', () => {
  const rating: Awaiting = { kind: 'rating', blockId: 'b', min: 1, max: 5 };
  assert.deepEqual(
    mapReply(choice, msg({ type: 'location', body: '/9j/4AAQSkZJRgABAQAAAQABAAD' })),
    { kind: 'fallback', text: 'Please type your answer to continue.' },
  );
  assert.deepEqual(
    mapReply(choice, msg({ type: 'sticker', body: '' })),
    { kind: 'fallback', text: 'Please type your answer to continue.' },
  );
  assert.deepEqual(
    mapReply(rating, msg({ type: 'image', body: '   ' })),
    { kind: 'fallback', text: 'Please type your answer to continue.' },
  );
});
