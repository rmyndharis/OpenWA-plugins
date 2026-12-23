import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage, PluginNetResponse } from '../types/openwa';
import type { NormalizedResponse, TypebotConfig } from './typebot-types.ts';
import { TypebotClient } from './typebot-client.ts';
import { mapReply } from './reply-map.ts';
import { renderResponse } from './render.ts';

/** An answer of Typebot, as it comes over the wire, and what goes to WhatsApp for it. */
async function turn(raw: unknown) {
  const response = { ok: true, status: 200, headers: {}, body: JSON.stringify(raw) } as PluginNetResponse;
  const resp = await new TypebotClient(async () => response, { apiHost: 'https://typebot.example' } as TypebotConfig).continueChat('S', 'x');
  return { resp, parts: renderResponse(resp) };
}

test('renders text (markdown→WA), media, and a numbered choice list', () => {
  const resp: NormalizedResponse = {
    bubbles: [
      { kind: 'text', markdown: '**Hi**' },
      { kind: 'image', url: 'https://x/i.png' },
    ],
    input: { kind: 'choice', blockId: 'b', multiple: false, items: [
      { id: '1', content: 'Sales' }, { id: '2', content: 'Support' },
    ] },
  };
  assert.deepEqual(renderResponse(resp), [
    { type: 'text', text: '*Hi*' },
    { type: 'image', mediaUrl: 'https://x/i.png' },
    { type: 'text', text: '1. Sales\n2. Support' },
  ]);
});

test('a link bubble and flow-end (no input) render correctly', () => {
  assert.deepEqual(renderResponse({ bubbles: [{ kind: 'link', url: 'https://x/e' }] }), [
    { type: 'text', text: 'https://x/e' },
  ]);
});

test('a rating step asks for the numbers Typebot shows', async () => {
  const asks: Array<[object | undefined, string]> = [
    [undefined, 'from 0 to 10'],
    [{ length: 5 }, 'from 0 to 5'],
    [{ length: 5, startsAt: 1 }, 'from 1 to 5'],
    [{ startsAt: '1' }, 'from 1 to 10'],
    [{ buttonType: 'Icons', length: 5 }, 'from 1 to 5'],
    [{ length: 5, labels: { left: 'bad', right: 'good' } }, 'from 0 (bad) to 5 (good)'],
  ];
  for (const [options, range] of asks) {
    const { parts } = await turn({ input: { id: 'b', type: 'rating input', options } });
    assert.deepEqual(parts, [{ type: 'text', text: `Reply with a number ${range}.` }]);
  }
});

test('the pictures of a choice go out with their numbers, and one without a title can be picked as well', async () => {
  const red = 'https://files.example/red.png';
  const blue = 'https://files.example/blue.png';
  const items = [
    { id: '0', pictureSrc: red, title: '', description: '' },
    { id: '1', pictureSrc: blue, title: 'Blue', description: 'Cool and calm' },
    { id: '2', title: 'None of them' },
  ];
  const { resp, parts } = await turn({
    messages: [{ id: 'q', type: 'text', content: { type: 'markdown', markdown: 'Which colour?' } }],
    input: { id: 'b', type: 'picture choice input', items },
  });
  assert.deepEqual(parts, [
    { type: 'text', text: 'Which colour?' },
    { type: 'image', mediaUrl: red, text: '1.' },
    { type: 'image', mediaUrl: blue, text: '2. Blue' },
    { type: 'text', text: `1. ${red}\n2. Blue\nCool and calm\n3. None of them` },
  ]);
  const answer = (body: string) => mapReply(resp.input!, { type: 'text', body } as IncomingMessage);
  assert.deepEqual(answer('1'), { kind: 'text', message: red });
  assert.deepEqual(answer('2'), { kind: 'text', message: 'Blue' });
});

test('the link of a redirect comes where the flow has it', async () => {
  const say = (id: string, markdown: string) => ({ id, type: 'text', content: { type: 'markdown', markdown } });
  const redirect = (url: string, lastBubbleBlockId?: string) => ({ type: 'redirect', redirect: { url, isNewTab: true }, lastBubbleBlockId });
  const { parts } = await turn({
    messages: [say('pay', 'Please pay here:'), say('paid', 'Then tell me: have you paid?')],
    clientSideActions: [redirect('https://shop.example/terms'), redirect('https://pay.example/7', 'pay'), redirect('https://help.example', 'paid')],
    input: { id: 'b', type: 'choice input', items: [{ id: 'i1', content: 'Yes' }, { id: 'i2', content: 'No' }] },
  });
  assert.deepEqual(parts.map(part => part.text), [
    'https://shop.example/terms', 'Please pay here:', 'https://pay.example/7',
    'Then tell me: have you paid?', 'https://help.example', '1. Yes\n2. No',
  ]);
});

test('a Wait block holds back what the flow has after it, ten seconds at most', async () => {
  const say = (id: string) => ({ id, type: 'text', content: { type: 'markdown', markdown: id } });
  const wait = (secondsToWaitFor: unknown, lastBubbleBlockId?: string, more = {}) => ({ type: 'wait', wait: { secondsToWaitFor }, lastBubbleBlockId, ...more });
  const { parts } = await turn({
    messages: [say('one'), say('two'), say('three')],
    clientSideActions: [
      wait(1), wait(2, 'one'), { type: 'redirect', redirect: { url: 'https://shop.example' }, lastBubbleBlockId: 'one' },
      wait(3600, 'one'), wait(1.5, 'one'), wait('soon', 'two'), wait(3, 'three'), wait(4, 'three', { expectsDedicatedReply: true }),
    ],
    input: { id: 'b', type: 'choice input', items: [{ id: 'i1', content: 'Yes' }] },
  });
  assert.deepEqual(parts, [
    { type: 'text', text: 'one', afterMs: 1000 }, { type: 'text', text: 'https://shop.example', afterMs: 2000 },
    { type: 'text', text: 'two', afterMs: 11_500 }, { type: 'text', text: 'three' }, { type: 'text', text: '1. Yes', afterMs: 3000 },
  ]);
});

test('a character next to bold or italic text arrives as itself, not as the code Typebot writes for it', () => {
  // Left: what Typebot 3.19 answers for "価格：100円" with a bold label, for a bold greeting before an emoji, and so on.
  const cases = [
    ['**価格：**&#x31;00円', '*価格：*100円'],
    ['お名前&#x306F;**「山田」**&#x3067;すか？', 'お名前は*「山田」*ですか？'],
    ['**Hello!**&#xD83D;\udc4b', '*Hello!*\ud83d\udc4b'],
    ['u&#x6E;_&#x62;elie&#x76;_&#x61;ble', 'un_believ_able'],
    ['**_Note:&#x20;_**&#x31;0', '*_Note:_* 10'],
    ['a**_&#x20;b_** c**_&#x20;_**d', 'a *_b_* c d'],
    ['_**Note:&#x20;**_**two weeks**', '_*Note:*_ *two weeks*'],
    ['**one**_&#x20;two**six**_', '*one* _two*six*_'],
    ['_**Note: &#x20;**_&#x73;ix', '_*Note:*_  six'], // two spaces, and only the outer one is a code
    ['**価格&#x3000;**&#x31;00円', '*価格*\u3000100円'],
    ['**Prix&#x202F;**: 10', '*Prix*\u202F: 10'],
    ['**Your order\n2 pizzas&#xA;**_Thanks_', '*Your order*\n*2 pizzas*\n_Thanks_'], // the value of a variable
    ['one &#xNAN;_&#x73;ix_', 'one _six_'], // a space alone in bold
    ['Hello &#x0;&#x1F600;!', 'Hello &#x0;&#x1F600;!'], // typed by a contact: Typebot writes no such code
  ];
  for (const [markdown, text] of cases) assert.deepEqual(renderResponse({ bubbles: [{ kind: 'text', markdown }] }), [{ type: 'text', text }]);
});

test('a formatted text with variables is one text again', () => {
  // Left: what Typebot 3.11 answers for a bold "Rp{{price}}", "({{name}})", "{{first}} {{last}}" and so on.
  const cases = [
    ['Pay **Rp****50.000** now', 'Pay *Rp50.000* now'],
    ['Hi **(****Ann****)**', 'Hi *(Ann)*'],
    ['Hi **Ann****** **Lee**!', 'Hi *Ann* *Lee*!'],
    ['Hi**** **Ann**!', 'Hi *Ann*!'],
    ['Dial ***123*****10234****#**', 'Dial **123*10234#*'],
    ['Hi ***(******Ann******)***', 'Hi *_(Ann)_*'],
    ['Hi ***Ann********* ***Lee***', 'Hi *_Ann_* *_Lee_*'],
    ['Hi _Ann___ _Lee_', 'Hi _Ann_ _Lee_'],
    ['Hi _(__Ann__)_', 'Hi _(*Ann*)_'],
    // A masked value, as a variable or as Typebot 3.16 and later write it.
    ['To **+62-****0812****5678**', 'To +62-0812****5678'],
    ['To **0812****5678**', 'To 0812****5678'],
    ['To **XXXX-****-1234**', 'To XXXX-****-1234'],
    ['To **jo****@shop.example**', 'To jo****@shop.example'],
    ['ID-**** **is valid**', 'ID-**** *is valid*'],
    // The same in any script, and with a number in other digits.
    ['Hi **Анна****** **Ли****!**', 'Hi *Анна* *Ли!*'],
    ['Hi _Анна___ _Ли_', 'Hi _Анна_ _Ли_'],
    ['поле_Анна___ _Ли_', 'поле_Анна____ _Ли_'],
    ['имя_&#x20;поле_', 'имя_ поле_'],
    ['٥٠٠**** **Ли**', '٥٠٠**** *Ли*'],
    ['***Promo** until Dec 31, from $5*', '**Promo* until Dec 31, from $5*'], // the author's own stars
    ['To **٠٨١٢****٥٦٧٨**', 'To ٠٨١٢****٥٦٧٨'],
    ['To **имя****@почта.рф**', 'To имя****@почта.рф'],
    ['Name: ____ Age: ____ _now_', 'Name: ____ Age: ____ _now_'],
    ['~~**Hai**~~ ~~**Rina**~~~~**, apa kabar?**~~', '~*Hai*~ ~*Rina*~~*, apa kabar?*~'],
  ];
  for (const [markdown, text] of cases) assert.deepEqual(renderResponse({ bubbles: [{ kind: 'text', markdown }] }), [{ type: 'text', text }]);
});

test('the bubbles of a Typebot before 2.26 keep their links, lists and variables', async () => {
  const t = (text: string) => ({ text });
  const p = (...children: unknown[]) => ({ type: 'p', children });
  const list = (type: string, ...lines: string[]) => ({ type, children: lines.map(line => ({ type: 'li', children: [{ type: 'lic', children: [t(line)] }] })) });
  const link = (url: string, text: string) => ({ type: 'a', url, children: [t(text)] });
  const said = async (...richText: unknown[]) => {
    const { parts } = await turn({ messages: [{ id: 'q', type: 'text', content: { richText } }] });
    return parts.map(part => part.text);
  };
  assert.deepEqual(await said(p(t('Hello '), { text: 'there', bold: true }), p(t('')), p(t('How are you?'))), ['Hello there\n\nHow are you?']);
  assert.deepEqual(await said(p(t('Track it here: '), link('https://shop.example/t/1', 'my parcel'), t('.'))), ['Track it here: my parcel (https://shop.example/t/1).']);
  assert.deepEqual(await said(p(link('https://shop.example', 'https://shop.example'))), ['https://shop.example']);
  assert.deepEqual(await said(p(t('Open:')), list('ul', 'Mon to Fri', 'Sat')), ['Open:\n- Mon to Fri\n- Sat']);
  assert.deepEqual(await said(list('ol', 'Unplug it', 'Wait')), ['1. Unplug it\n2. Wait']);
  assert.deepEqual(await said(p(t('Thanks '), { type: 'inline-variable', children: [p(t('Budi'))] }, t(', see you.'))), ['Thanks Budi, see you.']);
});

test('a file step asks for a file and does not invite a typed answer', () => {
  // Typebot answers typed text at a file input with "Invalid message", so the prompt must not offer it.
  assert.deepEqual(renderResponse({ bubbles: [], input: { kind: 'file', blockId: 'b' } }), [
    { type: 'text', text: 'Send a file or photo to continue.' },
  ]);
});

test('multi-choice appends a hint; unsupported input has a fallback line', () => {
  const multi = renderResponse({ bubbles: [], input: { kind: 'choice', blockId: 'b', multiple: true, items: [{ id: '1', content: 'A' }] } });
  assert.match(multi[0].type === 'text' ? multi[0].text : '', /pick more than one/);
  const unsupported = renderResponse({ bubbles: [], input: { kind: 'unsupported', blockId: 'b', typeLabel: 'payment input' } });
  assert.match(unsupported[0].type === 'text' ? unsupported[0].text : '', /can't be shown on WhatsApp/);
});

test("a file step prompts with the author's placeholder and names the skip word when optional", () => {
  assert.deepEqual(renderResponse({ bubbles: [], input: { kind: 'file', blockId: 'b', placeholder: 'Kirim satu foto sebagai bukti.' } }), [
    { type: 'text', text: 'Kirim satu foto sebagai bukti.' },
  ]);
  assert.deepEqual(renderResponse({ bubbles: [], input: { kind: 'file', blockId: 'b', skipLabel: 'Skip' } }), [
    { type: 'text', text: 'Send a file or photo to continue.\n\n(Or reply "Skip" to skip this step.)' },
  ]);
});

test('empty or whitespace-only text bubbles are omitted', () => {
  assert.deepEqual(
    renderResponse({ bubbles: [{ kind: 'text', markdown: '   \n\t ' }, { kind: 'text', markdown: 'Hello' }] }),
    [{ type: 'text', text: 'Hello' }],
  );
});
