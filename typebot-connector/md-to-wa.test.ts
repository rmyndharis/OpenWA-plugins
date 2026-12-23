import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mdToWhatsApp } from './md-to-wa.ts';

test('converts bold, italic, strike, links, headings', () => {
  assert.equal(mdToWhatsApp('**bold**'), '*bold*');
  assert.equal(mdToWhatsApp('__bold__'), '*bold*');
  assert.equal(mdToWhatsApp('*italic*'), '_italic_');
  assert.equal(mdToWhatsApp('~~strike~~'), '~strike~');
  assert.equal(mdToWhatsApp('[Docs](https://x.io)'), 'Docs (https://x.io)');
  assert.equal(mdToWhatsApp('# Title', true), 'Title');
  assert.equal(mdToWhatsApp('## Title\nText'), 'Title\nText');
  // Only a model begins a heading with one #. An agent and the author of a flow count with it.
  assert.equal(mdToWhatsApp('Please send:\n# of guests\n# of rooms'), 'Please send:\n# of guests\n# of rooms');
});

test('mixed line and plain text are preserved', () => {
  assert.equal(mdToWhatsApp('**A** and *b* and ~~c~~'), '*A* and _b_ and ~c~');
  assert.equal(mdToWhatsApp('nothing special'), 'nothing special');
});

test('a star or plus bullet stays a bullet and is never read as italic', () => {
  assert.equal(mdToWhatsApp('* item one\n* item two'), '- item one\n- item two');
  assert.equal(mdToWhatsApp('+ item', true), '- item');
  // The same with a plus: WhatsApp would show "- shipping 5" as a bullet, and the sum would be lost.
  assert.equal(mdToWhatsApp('Total 50\n+ shipping 5\n- discount 10'), 'Total 50\n+ shipping 5\n- discount 10');
  assert.equal(mdToWhatsApp('  * nested'), '  - nested');
  assert.equal(mdToWhatsApp('* item with *italic* inside'), '- item with _italic_ inside');
});

test('a format of several lines gets its marks on each line, because WhatsApp reads them within one line only', () => {
  assert.equal(mdToWhatsApp('**Open today\n9 am to 5 pm**'), '*Open today*\n*9 am to 5 pm*');
  assert.equal(mdToWhatsApp('**Total: 45 \\\n\n  Paid**, thanks'), '*Total: 45* \n\n  *Paid*, thanks');
  assert.equal(mdToWhatsApp('__a\nb__, a *b\nc* d, _e\nf_ and ~~g\nh~~'), '*a*\n*b*, a _b_\n_c_ d, _e_\n_f_ and ~g~\n~h~');
  assert.equal(mdToWhatsApp('***both\nlines***'), '*_both_*\n*_lines_*');
  // WhatsApp drops a format that ends outside the one it began in, as in *_Open_\n_9 to 5*_.
  assert.equal(mdToWhatsApp('**_Open today\n9 to 5_** and **~~_a\nb_~~ c**'), '*_Open today_*\n*_9 to 5_* and *~_a_~*\n*~_b_~ c*');
  assert.equal(mdToWhatsApp('_see __here__\nnow_ and *see **here**\nnow*'), '_see *here*_\n_now_ and _see *here*_\n_now_');
  // Italic ends with its paragraph, and these are no marks at all.
  for (const text of ['*Prices without delivery\n\n(from 5 pm on)*', '~~~\ncode\n~~~', '~~5 to\n~~7 km', '_id\n_name']) {
    assert.equal(mdToWhatsApp(text), text);
  }
});

test('a format of several lines is found between brackets, emoji and signs, and leaves the marks of a quote outside', () => {
  assert.equal(mdToWhatsApp('(**Open today\n9 to 5**) \u{1F525}**SALE\nHALF PRICE!**\u{1F525}'), '(*Open today*\n*9 to 5*) \u{1F525}*SALE*\n*HALF PRICE!*\u{1F525}');
  assert.equal(mdToWhatsApp('**\u{1F525} SALE\nends today \u{1F525}** now'), '*\u{1F525} SALE*\n*ends today \u{1F525}* now');
  assert.equal(mdToWhatsApp('(**Open\n_9 to 5_**), **(Open)\n(9 to 5)**, **\u00ABOpen\n9 to 5\u00BB**!'), '(*Open*\n*_9 to 5_*), *(Open)*\n*(9 to 5)*, *\u00ABOpen*\n*9 to 5\u00BB*!');
  assert.equal(mdToWhatsApp('(**\u0939\u093F\u0902\u0926\u0940\n\u0915\u0940**)'), '(*\u0939\u093F\u0902\u0926\u0940*\n*\u0915\u0940*)');
  assert.equal(mdToWhatsApp('\u6CE8\u610F\uFF1A**\u91CD\u8981\n\u901A\u77E5**'), '\u6CE8\u610F\uFF1A*\u91CD\u8981*\n*\u901A\u77E5*');
  assert.equal(mdToWhatsApp('> **Please note:\n>\n> closed on _Sunday_\n>50% off**'), '> *Please note:*\n>\n> *closed on _Sunday_*\n*>50% off*');
});

test('lines that have one mark each are no format of several lines', () => {
  for (const text of [
    'Order:\nName (*):\nPhone (*):\nMail (**):\nShop (**):\n(*) required',
    'thanks ^_^\nsee you ^_^\n>_<\n-_-',
    'press [*] for the menu\npress [_] to skip or [#] to end\npress [_] or [*] to repeat',
    '[__] yes\n[__] no',
    'delete "*.tmp"\nkeep "*.log"\nand src/*.ts\nin src/*.js',
    'SALE 50%*)\nfree delivery*)\n*) while stocks last',
    '#\u043C\u043E\u044F_\u0433\u0440\u0443\u043F\u043F\u0430\n#\u0639\u0631\u0636_\u062E\u0627\u0635\n#\u092E\u0947\u0930\u0940_\u0915\u093F\u0924\u093E\u092C',
    '#\u043C\u043E\u044F_\u0433\u0440\u0443\u043F\u043F\u0430\n\u0446\u0435\u043D\u0430_',
    '_\u0446\u0435\u043D\u0430\n#\u043C\u043E\u044F_\u0433\u0440\u0443\u043F\u043F\u0430',
    '*while stocks last\npress <*> to go back',
    'Balance:\n*123#\nTop up from 5*\n*without tax',
    '*required\nName*\nPhone*',
    'Coffee 10*\n*no sugar\nTea 5*\n*iced',
    '*no sugar\nTea 5*\n*iced',
    'Coffee 10**\n**no sugar\nTea 5***\n***iced',
    '*Terms apply\n**While stocks last\nCoffee 10*\nTea 5**',
    '__required\nName__\nPhone__',
    '~~5 people\n10~~ people\n12~~ with children',
  ]) assert.equal(mdToWhatsApp(text), text);
  // A star behind a bold text is a footnote mark.
  assert.equal(mdToWhatsApp('\uAC00\uACA9\uC740 **100\uC6D0***\uC785\uB2C8\uB2E4\nTea 5*'), '\uAC00\uACA9\uC740 *100\uC6D0**\uC785\uB2C8\uB2E4\nTea 5*');
});

test('a dial code keeps its stars, also in bold', () => {
  assert.equal(mdToWhatsApp('**Dial *123#**, *123*1# or *#06#'), '*Dial *123#*, *123*1# or *#06#');
  assert.equal(mdToWhatsApp('**\\*123\\*1#**', true), '**123*1#*');
  assert.equal(mdToWhatsApp('Order **123#**'), 'Order *123#*');
});

test('the star of a dial code stays beside other stars on its line', () => {
  for (const escaped of [false, true]) {
    for (const starItalic of [false, true]) assert.equal(mdToWhatsApp('Press *1#*, *2#* or *3#*.', escaped, starItalic), 'Press *1#*, *2#* or *3#*.');
    assert.equal(mdToWhatsApp('*Your code is **ready**: dial *123#*', escaped), '_Your code is *ready*: dial *123#_');
    assert.equal(mdToWhatsApp('Now ***Dial *123#***, tea $5*', escaped), 'Now *_Dial *123#_*, tea $5*');
    assert.equal(mdToWhatsApp('Dial ***123#** for your balance, from $5*', escaped), 'Dial **123#* for your balance, from $5*');
    assert.equal(mdToWhatsApp('*Dial ***123#** for your balance.*', escaped), '_Dial **123#* for your balance._');
  }
});

test('Typebot writes italic as _x_, so other stars are those of its author', () => {
  const typebot = (md: string) => mdToWhatsApp(md, false, false);
  assert.equal(typebot('***Promo** until Dec 31, from $5*'), '**Promo* until Dec 31, from $5*');
  assert.equal(typebot('*Prices without tax\nPizza: $12*'), '*Prices without tax\nPizza: $12*');
  assert.equal(typebot('*tomorrow* or ***today***, _maybe_'), '_tomorrow_ or *_today_*, _maybe_');
  assert.equal(typebot('***Line one\nline two***'), '*_Line one_*\n*_line two_*');
  assert.equal(typebot('*Hello **Ann**, how are you?*'), '_Hello *Ann*, how are you?_');
  assert.equal(typebot('***5 * 3 = 15***'), '*5 * 3 = 15*');
  assert.equal(typebot('***Name *: Ann***'), '*Name *: Ann*');
});

test('a star or underscore of the text takes no mark of a format after it', () => {
  // "Dial *123# for *help*" is shown as "Dial 123# for *help", all of it bold: the format goes, the text stays.
  const cases = [
    ['Dial *123# for **help**, **now**', 'Dial *123# for help, now'],
    ['**Balance:** *123#, **data:** *124#\n**Total:** 5', '*Balance:* *123#, data: *124#\n*Total:* 5'],
    ['*Price without **delivery** and *tax*', '*Price without delivery and _tax_'],
    ['see https://x.io/_next/ and *this*, **now**', 'see https://x.io/_next/ and this, *now*'],
    ['***Note:*** *123# or ***call***', '*_Note:_* *123# or _call_'],
    ['**5 * 3 = 15**, **2 * 3 * 4** cm', '*5 * 3 = 15*, *2 * 3 * 4* cm'],
    ['Fields with (**) are **required**', 'Fields with (**) are required'],
    ['*Terms ** apply **now**', '*Terms ** apply *now*'],
    ['*\uFE0F\u20E3 **Menu**, a 5* **hotel**, 3 * **2**', '*\uFE0F\u20E3 *Menu*, a 5* *hotel*, 3 * *2*'],
  ];
  for (const [markdown, text] of cases) for (const escaped of [true, false]) assert.equal(mdToWhatsApp(markdown, escaped), text);
  assert.equal(mdToWhatsApp('`git add *` adds **everything**\n`_id` is an *integer*\n`*` or `*` is **any**', true),
    '`git add *` adds everything\n`_id` is an integer\n`*` or `*` is *any*');
  // Of three stars in the brackets it shows one, and "all" can be bold. An agent's stay as typed.
  assert.equal(mdToWhatsApp('**Fields with (*)** are *required*, **all**'), 'Fields with (*) are _required_, all');
  assert.equal(mdToWhatsApp('**Fields with (*)** are *required*, **all**', true), 'Fields with (***) are _required_, *all*');
  // Beside a letter WhatsApp formats nothing, and shows the marks. They can take one of the next format all the same.
  assert.equal(mdToWhatsApp('\u4FA1\u683C\u306F**100**\u5186\u3001**\u7A0E\u8FBC**', true), '\u4FA1\u683C\u306F*100*\u5186\u3001*\u7A0E\u8FBC*');
  assert.equal(mdToWhatsApp('**\u4FA1\u683C**\u306F100\u5186 **\u7A0E\u8FBC**', true), '*\u4FA1\u683C*\u306F100\u5186 \u7A0E\u8FBC');
});

test('the stars between two bold texts are marks and footnotes, not those of a masked value', () => {
  const cases = [
    ['**Price*** and ***required**', '*Price** and **required*'],
    ['**5*** and ***required**', '*5** and **required*'],
    ['**5 * 3**, ***required**', '*5 * 3*, **required*'],
    ['**Name:** ***Ann***', '*Name:* *_Ann_*'],
    ['**Vitamin C*** and more', '*Vitamin C** and more'],
    ['Pay _**$10***_, or $5*', 'Pay _$10*_, or $5*'],
    ['Pay ~~**$10***~~, now $5*', 'Pay ~$10*~, now $5*'],
  ];
  for (const [md, text] of cases) assert.equal(mdToWhatsApp(md), text, md);
  assert.equal(mdToWhatsApp('**now***or never*, *one***two**', true), '*now*_or never_, _one_*two*');
});

test('a bold text that begins or ends with a star of its own keeps both', () => {
  // WhatsApp takes the first star that can begin or end a format, so of stars in a row the reader sees as many either way.
  const cases = [
    ['Dial ***123#** now', 'Dial **123#* now'],
    ['Balance: ***123#**\nData 1 GB: $5*', 'Balance: **123#*\nData 1 GB: $5*'],
    ['***required** and *** required**, ***.jpg** and ***)** terms', '**required* and ** required*, **.jpg* and **)* terms'],
    ['**Price*** and *** optional**', '*Price** and ** optional*'],
    ['****) net**, tax included', '**) net, tax included'], // of three in a row before a bracket it would take two
    ['**Hotel *****\n**Hotel ***', '*Hotel ****\n*Hotel **'],
    ['_4 *_ to _*.jpg_', '_4 *_ to _*.jpg_'],
    ['***Required** fields have a (*)\n**_ people**', '**Required* fields have a (*)\n*_ people*'],
  ];
  for (const [markdown, text] of cases) assert.equal(mdToWhatsApp(markdown), text);
  assert.equal(mdToWhatsApp('Only **$10\\*** today, **Hotel \\*\\*\\***', true), 'Only *$10** today, *Hotel ****');
  // Of *Ann L**** it shows one star, which is enough of a masked name.
  assert.equal(mdToWhatsApp('**Ann L***** and **Bo K*****'), '*Ann L**** and *Bo K****');
  assert.equal(mdToWhatsApp('**Price\\*\\*\\*** incl. VAT', true), '*Price**** incl. VAT');
  // *** required* has no place for the bold behind the ** of the text.
  assert.equal(mdToWhatsApp('Rates ** and *** required**'), 'Rates ** and * required');
  // Stars around a title are an agent's own. From a model or a flow the title is bold, as those between hyphens are from anybody.
  for (const [escaped, title, value] of [[false, '*** SALE ***', '**2026 SALE**'], [true, '** SALE **', '**2026 SALE**']] as const) {
    assert.equal(mdToWhatsApp('*** SALE ***\n** no * bold **', escaped), `${title}\n** no * bold **`);
    assert.equal(mdToWhatsApp('**-2026-** ****2026 SALE****', escaped), `*-2026-* ${value}`);
  }
  assert.equal(mdToWhatsApp('*** SALE ***\n**-2026-**\n****2026 SALE****', false, false), '** SALE **\n*-2026-*\n*2026 SALE*');
  // These are bold and italic: the third star is a mark.
  assert.equal(mdToWhatsApp('***123#***\n***3 * 25 = 75***\n**from *$10**** a day'), '*_123#_*\n*3 * 25 = 75*\n*from _$10_** a day');
});

test('the stars of a masked value stay', () => {
  const plain = ['Card 4111 **** **** 1234', '***PIN 12', 'Hotel *** is full', 'call ***-***-1234', '_***-**-1234_', 'jo****@shop.example or an****@shop.example', 'J*** won', '0812-***-***',
    '555-***-1234 or 555-***-5678', '(***) ***-1234, (***) ***-5678', '(***) ***-1234 (Ann L**)', '***@shop.example, ***@mail.example', 'CPF ***.456.789-** ok', '(021) ***-1234 or (022) ***-5678', 'call +62 ***-***-***',
    '0812-3456-***90\n0813-3456-***90', 'A:***1234\nB:***5678', 'Balance: Rp ***.*** now', '$***,***/year', 'IP ***.***.***.***', 'born ***/05/1990 or ***/15/1990', 'Left: $***,***.**', 'Card ****4417, holder J*** S***'];
  for (const text of plain) for (const [escaped, starItalic] of [[false, true], [true, true], [false, false]]) assert.equal(mdToWhatsApp(text, escaped, starItalic), text);
  // WhatsApp cannot show these in bold: of *0812****5678* it formats 0812 and leaves the rest without two of its stars.
  const values = [
    '0812****5678', 'AB****9', 'j***@shop.example', 'a****n@shop.example', 'Card ****1234', '**** **** **** 1234', '0812 **** 5678', '1234**** is valid', 'ID-**** is valid', 's***.example', '***-***-1234',
    'Name: J***n', 'ID 0812***-5678', 'user***_id',
  ];
  for (const escaped of [true, false]) {
    for (const text of values) assert.equal(mdToWhatsApp(`Sent to **${text}** today`, escaped), `Sent to ${text} today`, text);
    assert.equal(mdToWhatsApp('_**j***@shop.example**_', escaped), '_j***@shop.example_');
    assert.equal(mdToWhatsApp('*Card 0812****5678*', escaped), '_Card 0812****5678_');
    assert.equal(mdToWhatsApp('Card 0812****5678 (**active**)', escaped), 'Card 0812****5678 (active)');
    assert.equal(mdToWhatsApp('Your number **0812-3456-***** is active', escaped), 'Your number *0812-3456-**** is active');
  }
});

test('where WhatsApp would make a format of the stars of two masked values, those of a model or a flow become fewer', () => {
  const cases = [
    ['from 4111****1234 to 4222****5678', 'from 4111*1234 to 4222*5678'],
    ['0812-****-7890 or 0813-****-1234', '0812-***-7890 or 0813-***-1234'],
    ['Winners: J*** (London), M*** (Leeds)', 'Winners: J** (London), M** (Leeds)'],
    ['J***, K***, L***', 'J*, K*, L**'],
    ['Ann S***/Bo W***', 'Ann S*/Bo W**'],
    ['Save 50%** and get 30%** back', 'Save 50%* and get 30%* back'],
    ['Free delivery**, call 0812****5678', 'Free delivery*, call 0812*5678'],
    ['`**kwargs`: 0812****7890, 0813****1234', '`**kwargs`: 0812*7890, 0813*1234'],
    ['https://x.io/a**b: 0812****7890, 0813****1234', 'https://x.io/a**b: 0812*7890, 0813*1234'],
    ['to j***@s***.example', 'to j*@s*.example'],
    ['to j***n@shop.example or k***l@shop.example', 'to j*n@shop.example or k*l@shop.example'],
    ['Winners: J***n and K***l', 'Winners: J*n and K*l'],
    ['0812-3456-***90 or 0813-3456-***90', '0812-3456-*90 or 0813-3456-*90'],
    ['0812-**-7890 or 0813-**-1234', '0812-***-7890 or 0813-***-1234'],
    // Of three stars between two signs WhatsApp shows one.
    ['Save 50%*, free delivery*', 'Save 50%***, free delivery*'],
    ['Save (50%*) or (30%*)', 'Save (50%***) or (30%***)'],
    ['\u201CSave 50%*\u201D, \u201Cfree delivery*\u201D', '\u201CSave 50%***\u201D, \u201Cfree delivery*\u201D'],
    ['Save 50%*/month, pay 0%*/month', 'Save 50%***/month, pay 0%***/month'],
    ['Rp50.000,-*/pcs, Rp45.000,-*/pcs', 'Rp50.000,-***/pcs, Rp45.000,-***/pcs'],
    ['"Save 50%*" and "free delivery*"', '"Save 50%***" and "free delivery*"'],
    ['\u6EE1\u51CF50%*\uFF0C\u5305\u90AE*', '\u6EE1\u51CF50%***\uFF0C\u5305\u90AE*'],
    ['\u300C50%*\u300D\u3001\u300C\u5305\u90AE*\u300D', '\u300C50%***\u300D\u3001\u300C\u5305\u90AE*\u300D'],
    ['\u062E\u0635\u0645 50%*\u060C \u062A\u0648\u0635\u064A\u0644 0%*', '\u062E\u0635\u0645 50%***\u060C \u062A\u0648\u0635\u064A\u0644 0%*'],
  ];
  const others = [[true, true], [false, false]] as const;
  for (const [text, short] of cases) {
    assert.equal(mdToWhatsApp(text), text);
    for (const [escaped, starItalic] of others) assert.equal(mdToWhatsApp(text, escaped, starItalic), short);
  }
  for (const [value, short] of [['A*** L****** (paid)', 'A** L** (paid)'], ['jo***n@s****.co.id', 'jo*n@s*.co.id'], ['A*** L***', 'A** L*']]) {
    assert.equal(mdToWhatsApp(`Sent to **${value}** today`), `Sent to ${value} today`);
    for (const [escaped, starItalic] of others) assert.equal(mdToWhatsApp(`Sent to **${value}** today`, escaped, starItalic), `Sent to ${short} today`);
  }
  for (const [escaped, starItalic] of [[false, true], ...others]) assert.equal(mdToWhatsApp('12/05/***90 or 22/05/***90', escaped, starItalic), '12/05/*90 or 22/05/*90');
  // One of the stars left is enough in bold, too. The second pair would make a format when the first one is none any more.
  for (const [escaped, starItalic] of others) {
    assert.equal(mdToWhatsApp('******1234** or ******5678**', escaped, starItalic), '**1234* or **5678*');
    assert.equal(mdToWhatsApp('Card ****** of S***** is **active**', escaped, starItalic), 'Card **** of S* is *active*');
  }
  // A star less saves the bold word behind a name. Behind a number it would take all but one, so there the word is plain.
  for (const [escaped, starItalic] of others) assert.equal(mdToWhatsApp('Ann L*** has **paid**\n0812****7890 has **paid**', escaped, starItalic), 'Ann L** has *paid*\n0812****7890 has paid');
  assert.equal(mdToWhatsApp('Ann L*** has **paid**'), 'Ann L*** has paid');
  // No number of stars keeps the text between these two values plain, but the word is still bold with one less.
  for (const [escaped, starItalic] of others) assert.equal(mdToWhatsApp('Card ****4417 of Ann L*** is **active**', escaped, starItalic), 'Card ****4417 of Ann L** is *active*');
});

test('the mark of a note behind a bold text or a sign begins no format', () => {
  const cases = [
    ['**Save 50%***, **free delivery***', '*Save 50%****, *free delivery**'],
    ['**Save 50%****, **free delivery****', '*Save 50%****, *free delivery**'],
    ['(**Save 50%***), (**free delivery***)', '(*Save 50%****), (*free delivery****)'],
    ['**Rp50.000***, **free**\n**Name***: **Ann**', '*Rp50.000****, *free*\n*Name****: *Ann*'],
    ['**Hotel ***** and **more**', '*Hotel **** and more'], // these are of the text
    ['A: **$5***/month, B: **$9***/month', 'A: *$5****/month, B: *$9****/month'],
    ['type "**/menu**" or (**/help**)', 'type "*/menu*" or (*/help*)'], // no notes
    ['\u53D1\u9001"**/start**"', '\u53D1\u9001"*/start*"'],
    // of a text without a format of its own nothing changes
    ['from 19,99 \u20AC*** to 29,99 \u20AC***', 'from 19,99 \u20AC*** to 29,99 \u20AC***'],
    ['"Prime"*** and "Plus"***', '"Prime"*** and "Plus"***'],
    ['dial (*#06#*) now', 'dial (*#06#*) now'],
  ];
  for (const [md, text] of cases) assert.equal(mdToWhatsApp(md), text, md);
  for (const [md, text] of cases.slice(0, 8)) for (const [escaped, starItalic] of [[true, true], [false, false]]) assert.equal(mdToWhatsApp(md, escaped, starItalic), text, md);
});

test('blanks to fill in stay blanks, and the text between two of them is not italic', () => {
  // WhatsApp shows one of three underscores. With four, all from the first blank to the last one would be italic.
  const cases = [
    ['Name: ____, city: ____', 'Name: ______, city: ______'],
    ['Name: __, city: _____', 'Name: ___, city: ______'],
    ['Date: __/__/____ at __:__', 'Date: ___/___/______ at ___:___'],
    ['Time ___:___', 'Time ___:___'],
    ['Rp___, Rp__', 'Rp____, Rp____'], // the first one behind a word begins nothing
    ['Name:__, city:__', 'Name:___, city:___'],
    ['Weight: ____kg, height: ____cm', 'Weight: ______ kg, height: ______ cm'], // before a letter any number begins a format
    ['Name: ____, city: ____, file: __index', 'Name: ______, city: ______, file: __index'],
    ['Taste (___/10), service (___/10)', 'Taste (___/10), service (___/10)'],
    ['\u65E5\u671F\uFF1A____\u5E74__\u6708__\u65E5', '\u65E5\u671F\uFF1A______ \u5E74____ \u6708____ \u65E5'],
    ['`from ____ to`: ____, ____', '`from ____ to`: ______, ______'],
    ['my__name, name__ or __name', 'my__name, name__ or __name'],
    ['(_. menu_', '(_. menu_'],
    ['Name: ____', 'Name: ____'],
  ];
  for (const [text, sent] of cases) {
    assert.equal(mdToWhatsApp(text), text);
    for (const [escaped, starItalic] of [[true, true], [false, false]]) assert.equal(mdToWhatsApp(text, escaped, starItalic), sent);
  }
  assert.equal(mdToWhatsApp('**Name:** ____, **city:** ____', true), '*Name:* ______, *city:* ______');
  assert.equal(mdToWhatsApp('Name: \\_\\_\\_\\_, city: \\_\\_\\_\\_', true), 'Name: ______, city: ______');
});

test('inline code keeps its marks where WhatsApp reads them', () => {
  for (const text of ['`npm test`', 'run `npm test` now', '(`a`/`b`), \u{1F525}`x`: `y`.', 'call `__init__`, `a*b*c` or `*123#`']) {
    for (const escaped of [true, false]) assert.equal(mdToWhatsApp(text, escaped), text);
  }
  assert.equal(mdToWhatsApp('**use `a*b`**, *`x`* and [`docs`](https://x.io)'), '*use `a*b`*, _`x`_ and `docs` (https://x.io)');
  // Beside a letter or around a space it would show them. A model means code there, the others typed what they mean.
  assert.equal(mdToWhatsApp('\u3053\u308C\u306F`npm i`\u3067\u3059, `id`s, 5`6` and ` a `', true), '\u3053\u308C\u306Fnpm i\u3067\u3059, ids, 56 and  a ');
  for (const text of ['it`s 5 o`clock', 'from 5` to 6` high', '\u3053\u308C\u306F`npm i`\u3067\u3059']) assert.equal(mdToWhatsApp(text), text);
});

test('a code block loses the name of its language, which WhatsApp would show as its first line', () => {
  assert.equal(mdToWhatsApp('Try:\n```bash\nnpm i\n```\nor\n```c++\nint a;\n```', true), 'Try:\n```\nnpm i\n```\nor\n```\nint a;\n```');
  for (const text of ['```\nconst a = 1;\n```', '```one\ntwo```', '```x```', '```two words\nhere\n```']) assert.equal(mdToWhatsApp(text, true), text);
  assert.equal(mdToWhatsApp('```hello\nworld\n```'), '```hello\nworld\n```'); // typed so
});

test('a link arrives as it was written', () => {
  for (const url of [
    'https://example.com/a__b__c',
    'https://shop.example/?q=a*b*c',
    'https://example.com/_next/~~x~~/#heading',
    'https://en.wikipedia.org/wiki/Foo_(bar)_baz',
  ]) {
    assert.equal(mdToWhatsApp(`see ${url}`), `see ${url}`);
    assert.equal(mdToWhatsApp(`[Docs](${url})`), `Docs (${url})`);
  }
  assert.equal(mdToWhatsApp('**https://example.com/a_b**'), '*https://example.com/a_b*');
  assert.equal(mdToWhatsApp('*https://example.com*.'), '_https://example.com_.');
});

test('an address that links to itself is written once, and links side by side stay apart', () => {
  assert.equal(mdToWhatsApp('See [https://shop.example/sale](https://shop.example/sale).'), 'See https://shop.example/sale.');
  assert.equal(mdToWhatsApp('[https://shop.example](https://shop.example/?ref=1)'), 'https://shop.example (https://shop.example/?ref=1)');
  assert.equal(mdToWhatsApp('[one](https://a.example/x_y_z)[two](https://b.example/x_y_z)'), 'one (https://a.example/x_y_z)two (https://b.example/x_y_z)');
  assert.equal(mdToWhatsApp('https://shop.example/?a[]=1&b=x_y_z'), 'https://shop.example/?a[]=1&b=x_y_z');
  assert.equal(mdToWhatsApp('(more: https://shop.example/a_b_c)'), '(more: https://shop.example/a_b_c)');
  assert.equal(mdToWhatsApp('[shop@shop.example](mailto:shop@shop.example)'), 'shop@shop.example');
});

test('a link whose title has brackets of its own is still a link', () => {
  assert.equal(mdToWhatsApp('[Menu [PDF]](https://shop.example/menu.pdf)'), 'Menu [PDF] (https://shop.example/menu.pdf)');
  assert.equal(mdToWhatsApp('As seen in [[1]](https://a.example) and [[2]](https://b.example).'), 'As seen in [1] (https://a.example) and [2] (https://b.example).');
  assert.equal(mdToWhatsApp('[Order](mailto:shop@shop.example?subject=[Order])'), 'Order (mailto:shop@shop.example?subject=[Order])');
  assert.equal(mdToWhatsApp('[ ] milk, [x] bread, [our shop](https://shop.example)'), '[ ] milk, [x] bread, our shop (https://shop.example)');
});

test('a contact cannot stop the bot with a long text of brackets that the flow repeats', () => {
  for (const mark of ['[', '[a](', '*', '1*', '**a', '**a*b', '1***@', '***-', ' ******1', '\\*', '_', '~~', ' ', '\n>']) {
    for (const escaped of [false, true]) {
      const start = process.cpuUsage();
      mdToWhatsApp(mark.repeat(131_072 / mark.length), escaped);
      assert.ok(process.cpuUsage(start).user < 1_000_000, `${mark} takes seconds`);
    }
  }
});

test('code arrives as it was written', () => {
  const fenced = '```\ndef __init__(self):\n  return a * b * c  # **not bold**\n```';
  assert.equal(mdToWhatsApp(`Try:\n${fenced}\n**ok**`), `Try:\n${fenced}\n*ok*`);
});

test('stars and underscores that are no Markdown stay', () => {
  for (const text of [
    '2 * 3 * 4 = 24',
    'Size: 10*20*30 cm',
    'Fields with * are required, those with * are not checked',
    '2 ** 3 ** 2',
    'my__file__name.txt',
    'a_b_c',
  ]) {
    assert.equal(mdToWhatsApp(text), text);
  }
  assert.equal(mdToWhatsApp('**10*20*30** cm'), '*10*20*30* cm');
});

test('a mark the writer has escaped is no mark, and loses its backslash', () => {
  const cases = [
    ['\\*Prices without delivery', '*Prices without delivery'],
    ['5 \\* 3 \\* 2 = 30', '5 * 3 * 2 = 30'],
    ['\\*not italic\\*, *italic*', '*not italic*, _italic_'],
    ['1\\. Januar, my\\_file\\_name.txt, \\#1', '1. Januar, my_file_name.txt, #1'],
    ['**Total \\(net\\):** 5', '*Total (net):* 5'],
    ['[Menu \\[PDF\\]](https://shop.example/a)', 'Menu [PDF] (https://shop.example/a)'],
    ['`\\*` and ```\\*```', '`\\*` and ```\\*```'],
    ['one\\\ntwo', 'one\ntwo'],
  ];
  for (const [markdown, text] of cases) assert.equal(mdToWhatsApp(markdown, true), text);
  // The other writers put none, so theirs is a typed one.
  assert.equal(mdToWhatsApp('\u00af\\_(\u30c4)_/\u00af'), '\u00af\\_(\u30c4)_/\u00af');
});

test('two italic texts that begin with stars of their own keep them', () => {
  assert.equal(mdToWhatsApp('*\\*\\*kwargs* or *\\*\\*kwargs*', true), '_**kwargs_ or _**kwargs_');
});

test('marks at the edge of other scripts and of punctuation still convert', () => {
  assert.equal(mdToWhatsApp('(*note*), "**Total:** 5"'), '(_note_), "*Total:* 5"');
  assert.equal(mdToWhatsApp('*a*'), '_a_');
});

test('a mark beside a letter or a digit is one of the text in every script', () => {
  const texts = [
    'Имя*, телефон*, email*', 'السعر*، التوصيل*', '名前*（必須）、電話*', 'Prénom*, société*, e-mail*', // fields and footnotes
    '长*宽*高', 'Ш*Г*В', '١٠*٢٠*٣٠', 'これは*重要*です', '*今天*付款', 'отчёт_2026_финал.pdf', 'отчёт__2026__финал.pdf',
    '王*明、李*华', 'Иванов И*, Петров П*', 'И***в', '٠٨١٢****٥٦٧٨', 'اتصل على *١٢٣# الآن', 'j***@почта.рф',
  ];
  for (const text of texts) for (const escaped of [false, true]) assert.equal(mdToWhatsApp(text, escaped), text);
});

test('a text in another script is converted like the same text in Latin letters', () => {
  const other = (text: string) => text.replace(/[a-z]/gi, c => String.fromCodePoint(0x430 + (c.toLowerCase().charCodeAt(0) - 97)))
    .replace(/\d/g, d => String.fromCodePoint(0x660 + Number(d)));
  const texts = [
    'Call 0812****5678 or 0813****9999, **now**', 'Call ***-***-1234 or ***-***-5678, **now**',
    'Dial *123# or **help**', 'Press ***123#** or ***5#** now', '*123#*', '***123#** here*', '**Card ****1234**', '**To j***@shop.example**', '**mail s***.example**', '**A*** Lee**', '**Name: J***n**',
    '**1234**** is valid**', '**0812 **** 5678**', '**A*** L*****', '**5*3\n2*4** left', '*x_* or *x_*', '_**_x**_', 'a_b_c, d__e__f, _g __h___, __i _j___, _k_l_ m, __n__o__', '**one**two, *three*four',
  ];
  for (const text of texts) for (const [escaped, starItalic] of [[false, true], [true, true], [false, false]]) {
    assert.equal(mdToWhatsApp(other(text), escaped, starItalic), other(mdToWhatsApp(text, escaped, starItalic)), text);
  }
});

test('beside a letter the stars of an agent stay as typed, and one on each side is left of those of a model or a flow', () => {
  const cases = [
    ['Rp**50.000** per item', 'Rp*50.000* per item'], ['\u53D1\u9001**/start**\u5F00\u59CB', '\u53D1\u9001*/start*\u5F00\u59CB'], ['请在**今天**内付款', '请在*今天*内付款'], ['**価格**は100円', '*価格*は100円'],
    ['请***立即***付款', '请**立即**付款'], ['B**i, R**a', 'B*i, R*a'], ['price**, tax**', 'price*, tax**'], ['*请**立即**付款*', '_请*立即*付款_'],
  ];
  for (const [text, one] of cases) {
    assert.equal(mdToWhatsApp(text), text);
    for (const [escaped, starItalic] of [[true, true], [false, false]]) assert.equal(mdToWhatsApp(text, escaped, starItalic), one);
  }
  assert.equal(mdToWhatsApp('**Price:** $**50.00** or Rp**50.000**'), '*Price:* $*50.00* or Rp**50.000**');
  for (const text of ['(021) **-**', 'at **:**', '***,** EUR']) assert.equal(mdToWhatsApp(text), text); // no bold sign, but stars typed for digits
  for (const [escaped, starItalic] of [[true, true], [false, false]]) assert.equal(mdToWhatsApp('**Ann** **-** **Oslo**', escaped, starItalic), '*Ann* *-* *Oslo*');
  assert.equal(mdToWhatsApp('**步骤一****打开设置**，**完成**', true), '*步骤一**打开设置*，*完成*'); // no masked value
});

test('WhatsApp strikes nothing between doubled tildes that are no strike', () => {
  // As typed it would strike "! How can I help", the valid price and "~ see you".
  const cases = [
    ['Hello~~! How can I help~~?', 'Hello~! How can I help~?'], ['네~~감사합니다~~', '네~감사합니다~'], ['苹果~~10元~~8元、香蕉~~5元~~4元', '苹果~10元~8元、香蕉~5元~4元'],
    ['\u{1F60A}~~ see you~~ \u{1F60A}~~ bye~~', '\u{1F60A}~ see you~ \u{1F60A}~ bye~'], ['~~ news ~~', '~ news ~'], ['ok~~~ bye~~~', 'ok~~ bye~~'], ['from ~~5 to ~~7 km', 'from ~5 to ~7 km'],
    ['ok~~ see you~~', 'ok~~ see you~~'], ['~~Rp100~~ Rp80', '~Rp100~ Rp80'], ['**~~~5 km~~** or **~~~7 km~~**', '*~~5 km~* or *~~7 km~*'],
    ['~~5~10 km~~/~~7~12 km~~', '~5~10 km~/~7~12 km~'],
  ];
  for (const [text, sent] of cases) {
    for (const [escaped, starItalic] of [[false, true], [true, true], [false, false]]) assert.equal(mdToWhatsApp(text, escaped, starItalic), sent);
  }
});

test('the private characters the conversion works with are taken out of the text', () => {
  assert.equal(mdToWhatsApp('\uE0000\uE001 and `code`, \uE002x'), '0 and `code`, x');
});

test('underline tags are dropped', () => {
  assert.equal(mdToWhatsApp('<u>Important</u> note'), 'Important note');
});

test('a hard line break leaves no backslash behind', () => {
  assert.equal(mdToWhatsApp('Hello Rina, \\\nyour order is ready.\\\nTotal: 45'), 'Hello Rina, \nyour order is ready.\nTotal: 45');
  assert.equal(mdToWhatsApp('one\n\n\\\ntwo'), 'one\n\n\ntwo');
  assert.equal(mdToWhatsApp('see https://example.com/a\\\nthen'), 'see https://example.com/a\nthen');
  assert.equal(mdToWhatsApp('Total\\\n\\---\n45'), 'Total\n---\n45');
  assert.equal(mdToWhatsApp('```\ndocker run \\\n  -d\n```'), '```\ndocker run \\\n  -d\n```');
});

test('a backslash that breaks no line stays', () => {
  for (const text of ['C:\\Users\\rina', 'yes \\ no', 'ends with \\']) assert.equal(mdToWhatsApp(text), text);
});

test('a link in angle brackets loses them, and escapes in a link target are undone', () => {
  assert.equal(mdToWhatsApp('see <https://example.com/a_b_c>.'), 'see https://example.com/a_b_c.');
  assert.equal(mdToWhatsApp('[Map](https://example.com/a\\_b\\(c\\))'), 'Map (https://example.com/a_b(c))');
  assert.equal(mdToWhatsApp('1 < 2 > 0, <b>'), '1 < 2 > 0, <b>');
  assert.equal(mdToWhatsApp('dial <*123#> or type <`name`>'), 'dial <*123#> or type <`name`>');
});

test('an italic text of a model may begin with a bold code or a bold sum', () => {
  for (const [md, sent] of [
    ['Press ***5#** to confirm*', 'Press _*5#* to confirm_'],
    ['***2#** and **3#***, or press **4#**', '_*2#* and *3#*_, or press *4#*'],
    ['***5 * 3** = 15, **5*4** = 20*', '_*5 * 3* = 15, *5*4* = 20_'],
    ['***(*)** is required*', '_(*) is required_'],
    ['"***5#** for 0812****5678*"', '"_*5#* for 0812****5678_"'],
    // no such text: the star is one of the code or a footnote mark
    ['Dial ***123#** or ***456#**, *today* only', 'Dial **123#* or **456#*, _today_ only'],
    ['***123#** or `*#06#`, $5\\*', '**123#* or `*#06#`, $5*'],
    ['"***#06#**" or "***#06#**"', '"**#06#*" or "**#06#*"'],
    ['_***123#**_, tea $5*', '_**123#*_, tea $5*'],
    ['~~**100%***~~ or ~~**100%***~~', '~*100%**~ or ~100%*~'],
    ['***5#* here**, tea $5*', '*_5#_ here*, tea $5*'],
    ['***123#** (*)', '**123#* (*)'],
  ]) assert.equal(mdToWhatsApp(md, true), sent);
  for (const escaped of [false, true]) assert.equal(mdToWhatsApp('*Dial *123# now*', escaped), '_Dial *123# now_');
  // Typebot and Chatwoot escape nothing, so theirs is a code with a star.
  assert.equal(mdToWhatsApp('Dial ***123#** for tea $5*'), 'Dial **123#* for tea $5*');
});

test('bold and italic inside each other keep both', () => {
  assert.equal(mdToWhatsApp('***both***'), '*_both_*');
  assert.equal(mdToWhatsApp('**bold *and italic* text**'), '*bold _and italic_ text*');
  assert.equal(mdToWhatsApp('*italic **and bold** text*'), '_italic *and bold* text_');
  assert.equal(mdToWhatsApp('*one***two**', true), '_one_*two*');
  assert.equal(mdToWhatsApp('***one* two** and **one *two***, ***one** two* and *one **two***'), '*_one_ two* and *one _two_*, _*one* two_ and _one *two*_');
  assert.equal(mdToWhatsApp('___both___, __one _two_ six__, ___one__ two_, _one __two___ and __*both*__'), '*_both_*, *one _two_ six*, _*one* two_, _one *two*_ and *_both_*');
  assert.equal(mdToWhatsApp('*_one_*, **__two__**'), '_one_, *two*');
  assert.equal(mdToWhatsApp('*~~**one**~~* and *~~two~~*'), '_~*one*~_ and _~two~_');
});
