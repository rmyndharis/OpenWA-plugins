import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from '../types/openwa';
import { inboundText, parseAgentEvent, withReadableId } from './protocol.ts';
import { readConfig, stateKey } from './config.ts';

const message = {
  id: 'wa1',
  chatId: '15550001111@c.us',
  body: 'hello',
  fromMe: false,
  type: 'text',
} as IncomingMessage;
test('accepts direct text and lid ids but rejects groups, media, products, broadcasts and own sends', () => {
  assert.equal(inboundText(message), true);
  assert.equal(inboundText({ ...message, chatId: '123456@lid' }), true);
  for (const override of [
    { fromMe: true },
    { type: 'image' },
    { type: 'contact' },
    { type: 'product' },
    { chatId: '123@g.us' },
    { chatId: '123@newsletter' },
    { isStatusBroadcast: true },
    { body: ' ' },
  ]) {
    assert.equal(inboundText({ ...message, ...override }), false);
  }
});

test('only authentic agent plain text is selected, never notes, files, edits or system messages', () => {
  const valid = { _id: 'm1', agentId: 'a1', msg: 'hello' };
  const messages = [
    valid,
    { ...valid, agentId: undefined },
    { ...valid, private: true },
    { ...valid, internal: true },
    { ...valid, files: [{}] },
    { ...valid, editedAt: 'now' },
    { ...valid, t: 'uj' },
  ];
  assert.deepEqual(
    parseAgentEvent(JSON.stringify({ type: 'Message', _id: 'room', visitor: { token: 'secret' }, messages }))?.messages,
    [{ id: 'm1', text: 'hello' }],
  );
  assert.equal(parseAgentEvent(JSON.stringify({ type: 'LivechatSession' })), null);
});

function received(...messages: Array<string | object>): string[] {
  const body = { type: 'Message', _id: 'room', visitor: { token: 'token' }, messages: messages.map((message, i) => ({
    _id: `m${i}`, agentId: 'agent', ...(typeof message === 'string' ? { msg: message } : message),
  })) };
  return parseAgentEvent(JSON.stringify(body))!.messages.map(({ text }) => text);
}

test('a reply that quotes a message arrives without the link Rocket.Chat writes in front of it', () => {
  const quote = '[ ](https://rocket.example/live/room-2?msg=abc123)';
  assert.deepEqual(
    received(`${quote}\nYes it is`, `${quote}\n${quote}\nBoth are.`, `${quote} Yes, from the phone`, quote),
    ['Yes it is', 'Both are.', 'Yes, from the phone'],
  );
});

test('a message of buttons without a text is not sent as code', () => {
  const blocks = [{ type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: 'Yes' } }] }];
  assert.deepEqual(
    received(
      { msg: JSON.stringify(blocks), blocks },
      { msg: '[]' }, // the list was empty
      { msg: 'Shall I book it?', blocks },
      { msg: '[1, 2] are free' },
    ),
    ['Shall I book it?', '[1, 2] are free'],
  );
});

test('the emoji of the picker arrive as emoji', () => {
  assert.deepEqual(
    received(
      'It arrives tomorrow :blush: ', ':smile::+1:', '*:heart:* _:tm:_', 'Thanks (:wave:)!',
      ':wave_tone3: :man_health_worker_medium_dark_skin_tone: :point_up_tone1: :person_in_bed_tone2:', ':one: :flag_id:',
    ),
    [
      'It arrives tomorrow \u{1f60a} ', '\u{1f604}\u{1f44d}', '*\u2764\ufe0f* _\u2122\ufe0f_', 'Thanks (\u{1f44b})!',
      '\u{1f44b}\u{1f3fd} \u{1f468}\u{1f3fe}\u200d\u2695\ufe0f \u261d\u{1f3fb} \u{1f6cc}\u{1f3fc}',
      '1\ufe0f\u20e3 \u{1f1ee}\u{1f1e9}',
    ],
  );
});

test('names of newer emoji become emoji, and a tone goes to both of a couple', () => {
  assert.deepEqual(
    received(':melting_face: :saluting_face:', ':couple_with_heart_woman_man_tone2: :lady_beetle:'),
    ['\u{1fae0} \u{1fae1}', '\u{1f469}\u{1f3fc}\u200d\u2764\ufe0f\u200d\u{1f468}\u{1f3fc} \u{1f41e}'],
  );
});

test('what only looks like the name of an emoji stays as it was typed', () => {
  const asTyped = [
    'from 10:100:20 to 9:30', 'smile:x:smile', ':our_logo: :smile_tone9:', 'type `:smile:` here', '```\n:smile:\n```',
    ':heart_tone3: :kiss_light_skin_tone:',
    'https://shop.example/a:smile:/b', 'Open: Mon, closed: Sun', ':toString: :constructor:',
  ];
  assert.deepEqual(received(...asTyped), asTyped);
});

test('a link with a title arrives as the title and the address', () => {
  assert.deepEqual(
    received(
      'Please [track my parcel](https://shop.example/t/1) there.', '[](https://shop.example)',
      '[https://shop.example](https://shop.example)', '[:truck: your [2nd] parcel](shop.example/t/2)',
      '![map](https://shop.example/map.png)', '[1] see [the terms](https://shop.example/:x:)',
      '`[a](b)` and [x] (y), [z]()', '[router](http://[fe80::1]/x) and [a](b[c](d)',
    ),
    [
      'Please track my parcel (https://shop.example/t/1) there.', 'https://shop.example',
      'https://shop.example', '\u{1f69a} your [2nd] parcel (shop.example/t/2)',
      'map (https://shop.example/map.png)', '[1] see the terms (https://shop.example/:x:)',
      '`[a](b)` and [x] (y), [z]()', 'router (http://[fe80::1]/x) and [a](bc (d)',
    ],
  );
});

test('a very long reply of unfinished links does not keep the plugin busy', () => {
  for (const mark of ['[a](', '?msg=']) {
    const start = performance.now();
    received('[ ](' + mark.repeat(200_000 / mark.length));
    assert.ok(performance.now() - start < 1000, `${mark} takes seconds`);
  }
});

test('invalid webhook shapes fail explicitly', () => {
  for (const body of ['not json', '[]', 'null', '{"type":"Message"}']) assert.throws(() => parseAgentEvent(body));
});

test('configuration validates origin and required session and never permits arbitrary HTTP', () => {
  assert.equal(
    readConfig({ baseUrl: 'https://rocket.example', sessionId: 'session' }).baseUrl,
    'https://rocket.example',
  );
  for (const baseUrl of [
    'http://localhost:3000',
    'http://rocketchat:3000',
    'https://user:secret@rocket.example',
    'https://rocket.example/admin',
    'https://rocket.example?secret=x',
    'ftp://rocket.example',
    'https://*.example',
  ]) {
    assert.throws(() => readConfig({ baseUrl, sessionId: 'session' }));
  }
  assert.throws(() => readConfig({ baseUrl: 'https://rocket.example', sessionId: '' }));
});

test('state namespaces isolate origin, session and department, and normalize origin slashes', () => {
  const a = readConfig({ baseUrl: 'https://rocket.example', sessionId: 's1' });
  assert.equal(stateKey(a), stateKey(readConfig({ baseUrl: 'https://rocket.example/', sessionId: 's1' })));
  for (const override of [{ baseUrl: 'https://other.example' }, { sessionId: 's2' }, { department: 'support' }]) {
    assert.notEqual(stateKey(a), stateKey({ ...a, ...override }));
  }
});

test('empty attachment arrays on plain text do not hide an agent reply', () => {
  const body = JSON.stringify({
    type: 'Message',
    _id: 'room',
    visitor: { token: 'token' },
    messages: [{ _id: 'reply', agentId: 'agent', msg: 'text', files: [], attachments: [] }],
  });
  assert.deepEqual(parseAgentEvent(body)?.messages, [{ id: 'reply', text: 'text' }]);
});

test('maintenance requires a fresh syntactically valid action id', () => {
  const base = { baseUrl: 'https://rocket.example', sessionId: 's1' };
  assert.throws(() => readConfig({ ...base, deadLetterAction: 'clear' }));
  assert.throws(() => readConfig({ ...base, deadLetterAction: 'other' }));
  assert.doesNotThrow(() => readConfig({ ...base, deadLetterAction: 'replay', deadLetterActionId: 'retry-1' }));
});

// An engine that cannot read a message id reports the empty sentinel. The relay keys its queue, de-duplication
// and Rocket.Chat message id on the id, so such a message gets a stable one derived from what identifies it.
test('a message with no readable id gets a stable id from its chat, send time and text', () => {
  const idless = { ...message, id: '', timestamp: 1700000000 } as IncomingMessage;
  const named = withReadableId(idless);
  assert.match(named.id, /^noid:[0-9a-f]{32}$/);
  assert.equal(withReadableId({ ...idless }).id, named.id, 'a redelivery maps to the same id');
  assert.notEqual(withReadableId({ ...idless, body: 'something else' } as IncomingMessage).id, named.id);
  assert.notEqual(withReadableId({ ...idless, chatId: '15550002222@c.us' } as IncomingMessage).id, named.id);
  assert.equal(inboundText(named), true);
});

test('a message that has an id is left exactly as it is', () => {
  assert.equal(withReadableId(message), message);
});
