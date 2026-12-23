// Best-effort Markdown → WhatsApp formatting. WhatsApp: *bold*, _italic_, ~strike~, `code`, ```mono```.
// Covers the common inline marks, also inside each other; other Markdown falls through as plain text (acceptable
// for chat bubbles). Upgrade to a real Markdown AST only if flows lean on rich formatting.
// NOTE: intentionally duplicated per plugin (plugins ship as self-contained zips); keep all copies in
// sync. scripts/shared-copies.test.mjs fails the build when they drift.

const anyOf = (...parts: RegExp[]) => parts.map(part => part.source).join('|');
// A letter or a digit of any script: the stars of "Имя*, телефон*" and "长*宽*高" are no more marks than those of "W*D*H".
const WORD = '\\p{L}\\p{M}\\p{N}';
// What must arrive as it was written. Codes and masked values have a limit, or every star in a long text of digits and stars
// would search all the rest for their end.
const VERBATIM = new RegExp(anyOf(
  /```[\s\S]*?```/u, // a fenced block
  /(?<!`)`(?!`)([^`\n]+)`(?!`)/u, // an inline code span
  /\*\uFE0F?\u20E3/u, // the star of a keypad
  // The stars of a masked value: 0812****5678, ***-***-1234, j***@s***.example. Between letters that are not Latin they are
  // marks: **重要****通知** are two bold texts, 请***立即***付款 is one of both kinds.
  /(?<=[A-Za-z\p{Nd}-])\*{4,}(?=[A-Za-z\p{Nd}@-])/u,
  /(?<=(?<![\p{L}\p{M}\p{N}*])(?:\*\*)?)\*{2,4}(?:(?:[-/.,:]\*{2,4}){1,7}(?=[-/.][\p{L}\p{M}\p{N}_])|(?:[-/.,:]\*{2,4}){2,7}(?![\p{L}\p{M}\p{N}*]))/u,
  /(?<![\p{L}\p{M}\p{N}*])[A-Za-z\d][\w.@-]{0,60}(?:\*{3,}[\w.@-]{1,60}){1,4}(?<=[A-Za-z\d])(?![\p{L}\p{M}\p{N}*])/u,
  /(?<=[\p{L}\p{M}\p{N}*][-./])\*{2,}(?=[-./][\p{L}\p{M}\p{N}*])/u, // 0812-***-7890
  /(?<=\()\*{2,}(?=\))|(?<=\(\*{2,9}\) ?)\*{2,}(?=-)/u, // (***) ***-1234
  /(?<=[\p{Nd}*][-/]|\*[.,:])\*{3,4}(?=[\s,;:!?)\]"'”’»]|\.(?!\p{Nd})|$)/u, // 0812-***-***, Rp ***.***
  /(?<![\p{L}\p{M}\p{N}*])\*{3,4}[-./]\p{Nd}[\p{Nd}./-]{0,20}(?<=[-./])\*{2,5}(?![\p{L}\p{M}\p{N}*])/u, // ***.456.789-**
  /(?<![\p{L}\p{M}\p{N}*])\*{3,}(?=@[\w-]+(?:\.[\w-]+)+(?![\p{L}\p{M}\p{N}*]))/u, // ***@shop.example
  /(?<![\p{L}\p{M}\p{N}*])\*{4}(?=\p{Nd}{3,6}(?![\p{L}\p{M}\p{N}*#])(?![^*\n]*[^*\s]\*{4}(?![\p{L}\p{M}\p{N}])))/u, // Card ****4417, not ****2026 SALE****
  // An address. It ends before a mark or a stop that follows it, so **https://example.com** is still bold, and before the
  // brackets of the Markdown link it stands in, on either side: [https://example.com](https://example.com). A backslash
  // belongs to it only with the character it escapes, not when it ends the line.
  /https?:\/\/(?:\\[^\s<>]|\([^\s<>()]*\)|\](?!\()|[^\s<>()\]\\])*(?:\\[^\s<>]|[^\s<>\\*_~`.,;:!?()[\]])/u,
), 'gu');
// The same, and a mark behind a backslash.
const ESCAPED = new RegExp(anyOf(VERBATIM, /\\[\\`*_~#+\-.!|()[\]]/u), 'gu');
// A dial code, *123#, also in bold: ***123#**.
const DIAL = /(?<!\*)\*#?\p{Nd}[\p{Nd}*]{0,60}#|(?<=(?<!\*)\*\*)\*#?\p{Nd}[\p{Nd}*]{0,60}#(?=[^*\n]*\*\*(?!\*))/gu;
// A model escapes a star it means, so the first one of "***5#** to confirm*" is a mark: its italic text ends later on the line.
// The star of a dial code it seldom escapes, and 123# is none without it: "***123#** for your balance, from $5*".
const NO_MARK = `(?<=[\\s(])\\*(?=[\\s)])|(?<=[${WORD}_])\\*(?=[${WORD}_])`; // the star in 5 * 3, 5*3 and (*)
const BOLD_FIRST = new RegExp(`(?<![^\\s([>"'“‘«])\\*(?!\\*\\*(?:#|\\p{Nd}\\*?)\\p{Nd}[\\p{Nd}*]{0,60}#)(\\*\\*(?![\\s)\\]*])(?:[^*\\n]|${NO_MARK})*?[^*\\s]\\*\\*(?!\\*)` +
  `(?:[^*\\n]|\\*\\*(?!\\*)|${NO_MARK})*?[^*\\s([<](?:\\*\\*)?)\\*(?![${WORD}_*#])`, 'gu');
// The name of the language of a fenced block.
const LANGUAGE = /^```[\w+#.-]+(?=[ \t]*\n[\s\S]*\n[ \t]*```$)/;
// Something kept that no letter or digit touches.
const APART = new RegExp(`(?<![${WORD}\\uE001])\\uE000\\d+\\uE001(?![${WORD}\\uE000])`, 'gu');
// The marks for WhatsApp, *, _ and ~, are private characters until the text is converted: \uE002 to \uE004 where a format
// begins, \uE005 to \uE007 where it ends. \uE008 and \uE009 are * and _ of code or of an address, which stay whatever is beside them.
const MARKS = '[*_~\\uE002-\\uE007]{0,3}';
const LINE_BREAK = '\\n(?![ \\t]*\\n)'; // within a paragraph
// A format: two marks and the text they hug, of which `char` is one character, `last` the last one and `across` one of
// several lines. A pair over a line break has to begin and end at the edge of a word, and no mark of its kind may be left
// over: lines with "Name (*)", "^_^", "*.log" or #two_words have marks of their own, and so has a form with "*required"
// above "Name*" and "Phone*".
const format = (as: string, mark: string, char: string, last: string, before: string, after: string, across = `${char}|${LINE_BREAK}`) => {
  const begins = `(?<![${WORD}\\uE005-\\uE007]\\**${mark})(?:(?<=(?:^|\\s)${mark})|(?=${MARKS}[${WORD}]))`;
  const ends = `(?=${mark}(?!\\**[${WORD}]))(?:(?=${mark}(?:$|\\s))|(?<=[${WORD}\\p{Pe}\\p{Pf}\\p{Po}]${MARKS}))`;
  const [open, close] = [`${before}${mark}(?![\\s)\\]${mark.at(-1)}])`, `${mark}${after}`];
  const all = new RegExp(`${open}(${char}*?${last}|${begins}(?:${across})*?${last}${ends})${close}`, 'gu');
  const oneLine = new RegExp(`${open}(${char}*?${last})${close}`, 'gu');
  const left = new RegExp(`${open}${begins}|${last}${ends}${close}`, 'u');
  return (s: string) => {
    const done = s.replace(all, as);
    return left.test(done) ? s.replace(oneLine, as) : done;
  };
};
const [AS_BOLD, AS_ITALIC, AS_STRIKE] = ['\uE002$1\uE005', '\uE003$1\uE006', '\uE004$1\uE007'];
// A bold text with a masked value in it. Between two bold texts stars are marks: "**Price*** and ***required**".
const STARS = anyOf(
  /(?<=[\p{L}\p{M}\p{N}\s-])\*{3,}(?=[_@-])/u, // j***@shop.example
  /(?<=[\s-])\*{3,}(?=[\p{L}\p{M}\p{N}])/u, // Card ****1234
  /(?<=[\p{L}\p{M}\p{N}])\*{3}(?=[\p{L}\p{M}\p{N}])/u, // J***n, but **步骤一****打开设置** are two bold texts
  /(?<=[\p{L}\p{M}\p{N}@])\*{3,}(?=\.)/u, // s***.example
  /(?<=(?<![\p{L}\p{M}\p{N}_])\p{L})\*{3,}(?=\s)/u, // A*** L***
  /(?<=[\p{Nd}-])\*{4,}(?=\s)/u, // 1234**** is valid
  /(?<=\s)\*{4,}(?=\s+[\p{Nd}*])/u, // 0812 **** 5678
);
const LAST = anyOf(/[^\s*]/u, /(?<=(?<![\p{L}\p{M}\p{N}_])\p{L})\*{3,}(?=\*\*(?![^*\n]*[^\s*]\*\*))/u);
const MASKED = new RegExp(
  `(?<![${WORD}*])\\*\\*(?![\\s.,:;!?)\\]])((?:\\*{4,}(?!\\*))?(?:[^*\\n]|${STARS}){0,300}?(?:${LAST}))\\*\\*(?![${WORD}*])`, 'gu');
// A bold text may begin or end with stars of its own beside a space or a bracket: "*** required**", "***)**", "**Hotel *****".
const EDGES = new RegExp(`(?<![${WORD}*])\\*\\*(?![\\s)\\]])((?<=(?<![^\\s([“‘«])\\*\\*)\\*(?= )|\\*+(?=\\)))?(\\*?(?:[^*\\n]|(?<!\\*)\\*(?!\\*))*?)(?:(?<= )(\\*+)\\*\\*(?![${WORD}*]|[-./]\\p{Nd})|(?<=[^*\\s])\\*\\*)`, 'gu');
// The mark of a note begins no format: "50%*, free shipping*", "Budi S***, Ani W***". Before a slash it is one only behind a
// word, a sign that ends something or a bold text: 0%*/month, **$5***/month, but not "**/menu**".
const STOPS = '.,:;!?\\u060C\\u061B\\u061F\\u0964', WIDE = '\\uFF0C\\u3001\\u3002\\uFF1A\\uFF1B\\uFF01\\uFF1F'; // the wide ones have no space behind them
const CLOSING = '\\p{Pe}\\p{Pf}', ENDING = `.!?%\\p{Sc}\\uE005-\\uE007${CLOSING}`;
const note = (mark: string) => `(?!(?<=[^\\s*_~\\uE002-\\uE004]${mark}{0,9})${mark}+["'${CLOSING}]*(?:[${STOPS}]?\\s|[${WIDE}])|` +
  `(?<=(?:[${ENDING}${WORD}]|,-)${mark}{0,9})${mark}+/)`;
const NOTE = note('\\*');
// Beside a mark of italic there may be one of bold: ***both***, ***one* two**, **one *two***. The stars in "_4 *_ to _*.jpg_",
// in "_**$10***_, tea $5*" and in "***Required** fields have a (*)" are no pair. One right behind a dial code only ends
// a format: in "*1#*, *2#*" none begins between the numbers.
const italic = format(AS_ITALIC, '\\*', `(?!(?<=\\*)(?:_|~~)(?![${WORD}_*\\uE000-\\uE004]))[^*\\n]`, '[^*\\s([<]', `${NOTE}(?<=(?<![${WORD}_*\\uE001])(?:\\*\\*|__)?)`, `(?=(?:\\*\\*\\*?|__)?(?![${WORD}_*]))`);
// Typebot writes italic as _x_ and bold italic as ***x***. Any other star is one of its author's text, but for *x* on one line.
const STARS_OF_TYPEBOT = new RegExp(`${NOTE}(?<![${WORD}_*\\uE001])(?:\\*(?=[^\\s*])(?:[^*\\n]|(?<!\\*)\\*\\*(?!\\*))*[^\\s*]\\*|` +
  `\\*{3,}(?=[^\\s*])(?:[^*\\n]|${LINE_BREAK})+\\*{3,})(?![${WORD}_*])`, 'gu');
// Signs alone between them make blanks to fill in: "Date: __/__/____".
const BLANKS = note('_') + '(?!_+(?:(?!_)[\\s\\p{P}\\p{Sm}\\p{Sc}\\p{Sk}])+_)';
const italicAsInWhatsApp = format(AS_ITALIC, '_', '[^_\\n]', '[^_\\s([<]', `(?<=(?<![${WORD}_])(?:__)?)${BLANKS}`, `(?=(?:__)?(?![${WORD}_]))`);
const strike = format(AS_STRIKE, '~~', '(?:[^~\\n]|~(?!~))', '\\S', '', '');
// A star inside is one of the text: **5 * 3 = 15**, **Fields with (*)**. Over several lines only one in a sum is.
const boldWhere = (before: string, after: string) =>
  format(AS_BOLD, '\\*\\*', '(?:[^*\\n]|(?<!\\*)\\*(?!\\*))', '[^*\\s]', NOTE + before, after, `[^*]|(?<=[${WORD}_])\\*(?=[${WORD}_])`);
const bold = boldWhere('', '');
// WhatsApp formats nothing beside a letter or a digit. There an agent's stars stay as typed, and one on each side is left of
// those of a model or a flow. Stars that hold signs alone an agent has typed for digits: "(021) **-**".
const boldApart = boldWhere(`(?!\\*{2,9}[-./:,]{1,9}\\*)(?<![${WORD}]\\*{0,9})`, `(?![${WORD}])`);
const boldUnderscores = format(AS_BOLD, '__', '[^_\\n]', '[^_\\s([<]', `(?<=(?<![${WORD}_])_?)${BLANKS}`, `(?=_?(?![${WORD}_]))`, '[^_]');
const LETTER = new RegExp(`[${WORD}]`, 'u');
const endOf = (begin: string) => String.fromCharCode(begin.charCodeAt(0) + 3);
// WhatsApp reads a mark only when the other one is on the same line and no format ends between them, and a quote only from
// the ">" that begins it: at the end of a line what is open is closed, the inner format first, and opened again after it.
const byLine = (s: string): string => {
  let open = '';
  return s.replace(/([\uE002-\uE004])|([\uE005-\uE007])|(?<!\s)[^\S\n]*(?:\n(?:[ \t]*>(?![^\s>]))*[^\S\n]*)+/g, (found: string, begin?: string, end?: string) => {
    const marks = [...new Set(open)], mark = begin ?? String.fromCharCode(found.charCodeAt(0) - 3);
    if (begin) open += mark;
    else if (end) open = open.replace(mark, '');
    else return marks.map(endOf).reverse().join('') + found + marks.join('');
    return (begin ? marks : [...open]).includes(mark) ? '' : found; // bold within bold has one pair of marks
  });
};
// Of the stars of two masked values or notes it would make a format, too: "0812-****-7890 or 0813-****-1234", "50%*, tax*". So
// many of a run it leaves alone: two between a word and a space or the edge of the line, one beside a word elsewhere and
// between a sign and a space, three in any other place, of which it shows one.
const fewer = (line: string, runs: RegExp) =>
  line.replace(runs, (stars: string, left = '', right = '') => {
    if (LETTER.test(left + right)) return stars.slice(0, left.trim() && right.trim() ? 1 : 2);
    return right.trim() ? '***' : stars.slice(0, left.trim() ? 1 : 3);
  });
const RUNS = /(?<=([^*\uE003\uE004]|^))\*{2,}(?=([^*\uE002-\uE007]|$))/gu;
const NOTES = /(?<=[^*]([\uE005-\uE007]))\*+(?=([^*\uE002-\uE007]|$))/gu; // behind a bold word: **Tea***, **coffee***
const LONE = new RegExp(`(?<=[^\\s*${WORD}\\uE002-\\uE009])\\*(?=[${STOPS}${WIDE}"'${CLOSING}/-])`, 'gu'); // 50%*, and (*)
const NAME = new RegExp(`(?<=[${WORD}])\\*{3,}(?=\\s)`, 'gu'); // Budi S*** and Ani W***
// What costs the reader nothing is enough for many lines, and saves the bold word in "Budi S*** has **paid**", too.
const easierStars = (line: string, masks: boolean) => fewer(masks ? line.replace(NAME, '**').replace(LONE, '***') : line, NOTES);
// Of three underscores it shows one. With any other number it would show the text between two blanks in italic:
// "Name: ____, city: ____". The first one behind a word begins nothing, "Rp____", and before a letter any number does: "____kg".
const BLANK = new RegExp(`(?:(?<=[${WORD}]_)_+|(?<![${WORD}_])_{2,})(?![${WORD}_])`, 'gu');
const STUCK = new RegExp(`(?<!_)(?:_{3,}(?=[${WORD}])|__(?=\\p{Lo}))`, 'gu'); // also "__月", but not "__name"
const easierBlanks = (line: string, masks: boolean) =>
  masks ? line.replace(STUCK, '$& ').replace(BLANK, blank => blank.padEnd(Math.ceil(blank.length / 3) * 3, '_')) : line;
// It pairs the first mark on a line that can begin a format with the next one that can end it, whoever wrote them. A format
// that it would not read as meant gets no marks: "*123# for **help**" would lose the star of the code, and "`*` for **all**
// rows" would show the stars of the format. One beside a letter, where WhatsApp formats nothing, keeps them as text.
const readable = (begin: string, char: string, easier: (line: string, masks: boolean) => string) => {
  const end = endOf(begin), mark = `[${char}]`, marks = new RegExp(`[${begin}${end}]`, 'g');
  const beside = new RegExp(`(?<=[${WORD}])${begin}([^${end}]*)${end}|${begin}([^${end}]*)${end}(?=[${WORD}])`, 'gu');
  const [canBegin, canEnd] = [`(?<![${WORD}])${mark}(?!\\uFE0F?\\u20E3)(?=\\S)`, `(?<=[^\\s${begin}])${mark}(?![${WORD}])`];
  const tokens = new RegExp(
    `${begin}(?:[^${end}${char}]|(?!${canEnd})${mark})*${end}|[${begin}${end}]|(?=(${canBegin})?)(?=(${canEnd})?)${mark}`, 'gu');
  // Of marks in a row it takes the first one that can begin or end a format: "**.jpg*" and "*Hotel ****" show their own stars.
  // Those of "***3 * 4***" are of a format that has not become one.
  const before = new RegExp(`(?<![${WORD}${char}])(${mark}+)${begin}(?=[^${end}]*${end}(?!${mark}))`, 'gu');
  const behind = new RegExp(`(\\s${mark}|[^\\s${begin}${char}])(${mark}+)${end}`, 'g');
  let taken = 0; // how many formats it would make of marks of the text, with more than marks in them
  const read = (line: string) => {
    let own = -1; // where a mark of the text begins a format
    taken = 0;
    return line.replace(tokens, (found: string, begins: string | undefined, ends: string | undefined, at: number) => {
      if (found.length > 1) return own < 0 ? found : found.slice(1, -1);
      if (found === begin || found === end) return '';
      if (own >= 0 && at > own + 1 && ends) [own, taken] = [-1, taken + (/[^*_\uE002-\uE009]/.test(line.slice(own, at)) ? 1 : 0)];
      else if (own < 0 && begins) own = at;
      return found;
    });
  };
  const formats = (line: string) => line.split(begin).length;
  // The line as it is sent, and how many of them are left in it.
  const sent = (line: string): [string, number] => {
    const marked = read(read(line)), withMarks = taken; // twice: without a mark the star beside it has another neighbour
    const plain = read(line.replace(marks, ''));
    return withMarks > taken ? [plain, taken] : [marked, withMarks];
  };
  return (s: string, masks = false) =>
    s.replace(beside, (_, left = '', right = '') => char[0] + left + right + char[0])
      .replace(before, `${begin}$1`).replace(behind, `$1${end}$2`)
      .replace(/[^\n]+/g, line => {
        const [text, misread] = sent(line);
        const milder = easier(line, masks), [named, left] = sent(milder);
        if (!left && (misread || formats(named) > formats(text))) return named;
        const [short, still] = masks && misread ? sent(fewer(milder, RUNS)) : [text, 0];
        return !still ? short : formats(named) > formats(text) ? named : text;
      });
};
const [readableBold, readableItalic] = [readable('\uE002', '*\uE008', easierStars), readable('\uE003', '_\uE009', easierBlanks)];

/** `escaped`: the writer puts a backslash before a mark it means as such, as a model does. Typebot and Chatwoot do not.
 *  `starItalic`: it writes italic as *x*, which Typebot does not. */
export function mdToWhatsApp(md: string, escaped = false, starItalic = true): string {
  const kept: string[] = [];
  const code = new Set<string>();
  const keep = (text = '') => text && `\uE000${kept.push(text) - 1}\uE001`;
  const restore = (text: string) => text.replace(/\uE000(\d+)\uE001/g, (_, i: string) => kept[Number(i)]);
  const agent = !escaped && starItalic; // whose text arrives as typed where it holds no format
  // A link target may be written with escapes, as in [map](https://x.io/a_\(b\)).
  let s = md.replace(/[\uE000-\uE009]/g, '').replace(escaped ? ESCAPED : VERBATIM, (all: string, span?: string) => {
    const text = all.startsWith('http') ? all.replace(/\\([\\`*_~[\]()])/g, '$1')
      : escaped ? (span ?? all.replace(LANGUAGE, '```').replace(/^\\/, '')) : all;
    const place = keep(/^(?:`|http)/.test(all) ? text.replaceAll('*', '\uE008').replaceAll('_', '\uE009') : text);
    if (escaped && span && span === span.trim()) code.add(place);
    return place;
  });
  if (escaped) s = s.replace(BOLD_FIRST, AS_ITALIC);
  s = s.replace(DIAL, number => keep(number));
  s = s.replace(MASKED, (_, text: string) => `**${text.replace(/\*{3,}/g, stars => keep(stars))}**`);
  s = s.replace(EDGES, (all, first: string | undefined, text: string, last: string | undefined) => (agent && last && (first ?? text).startsWith('*') ? all : `**${keep(first)}${text}${keep(last)}**`));
  // <https://x.io> → https://x.io
  s = s.replace(/<(\uE000(\d+)\uE001[^\s<>]*)>/g, (all, address: string, i: string) => (kept[Number(i)].startsWith('http') ? address : all));
  s = s.replace(/\\\n/g, '\n');                                // a hard line break → a line break
  s = s.replace(/^\\(?=(?:-+|=+)[ \t]*$)/gm, '');             // \-- is escaped, or it would make a heading of the line above
  s = s.replace(/<\/?u>/gi, '');                                // underline has no WhatsApp form
  // links → text (url), and the url alone where it is the text. The text may hold brackets in pairs, and neither half
  // runs on into the next link: with 65,536 times "[" from a contact in the bubble, every "[" would search all the rest.
  s = s.replace(/\[((?:[^[\]]|\[[^[\]]*\])+)\]\(((?:[^)\]]|\](?!\())+)\)/g, (_, text: string, url: string) =>
    restore(text) === restore(url).replace(/^mailto:/, '') ? text : `${text} (${url})`,
  );
  // * item → - item (a bullet, not italic). A plus is one of a model's lists only, and one # is no heading of anybody else:
  // an agent and the author of a flow write "+ shipping 5" and "# of guests".
  s = s.replace(escaped ? /^([ \t]*)[*+][ \t]+/gm : /^([ \t]*)\*[ \t]+/gm, '$1- ');
  // *italic* → _italic_: single stars that hug the text and touch no word outside, so that
  // "10*20*30" and "2 * 3 * 4" stay sums. WhatsApp formats at the edge of a word only. Twice, because the bold
  // inside an italic passage has to be out of the way.
  const boldOf = agent ? boldApart : bold;                     // **bold** → *bold* (collapse the doubled marker)
  const stars = (text: string) => italic(boldOf(italic(text)));
  s = starItalic ? stars(s) : bold(s.replace(STARS_OF_TYPEBOT, stars));
  s = italicAsInWhatsApp(boldUnderscores(italicAsInWhatsApp(s))); // __bold__ → *bold*
  // ~~strike~~ → ~strike~. With no letter before them WhatsApp strikes between doubled tildes, too, so these lose one as well:
  // "Hi 😊~~ see you~~", "~~ news ~~".
  s = strike(s).replace(/(?<![\p{L}\p{M}\p{N}])~~(.+?)~~/gu, AS_STRIKE);
  s = s.replace(escaped ? /^#{1,6}\s+/gm : /^#{2,6}\s+/gm, ''); // headings → strip leading #
  // WhatsApp does not read the marks of `code` beside a letter, where a model writes them in Japanese for example.
  s = restore(byLine(s).replace(APART, place => (code.has(place) ? `\`${place}\`` : place)));
  return readableItalic(readableBold(s, !agent), !agent).replace(/[\uE002-\uE009]/g, found => '*_~'[(found.charCodeAt(0) - 0xe002) % 3]);
}
