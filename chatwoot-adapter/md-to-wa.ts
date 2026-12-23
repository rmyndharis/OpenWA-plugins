// Best-effort Markdown → WhatsApp formatting. WhatsApp: *bold*, _italic_, ~strike~, `code`, ```mono```.
// Covers the common inline marks, also inside each other; other Markdown falls through as plain text (acceptable
// for chat bubbles). Upgrade to a real Markdown AST only if flows lean on rich formatting.
// NOTE: intentionally duplicated per plugin (plugins ship as self-contained zips); keep all copies in
// sync. scripts/shared-copies.test.mjs fails the build when they drift.

const anyOf = (...parts: RegExp[]) => parts.map(part => part.source).join('|');
// What must arrive as it was written. Codes and masked values have a limit, or every star in a long text of digits and stars
// would search all the rest for their end.
const VERBATIM = new RegExp(anyOf(
  /```[\s\S]*?```/, // a fenced block
  /(?<!`)`(?!`)([^`\n]+)`(?!`)/, // an inline code span
  /\*\uFE0F?\u20E3/, // the star of a keypad
  // the stars of a masked value: 0812****5678, ***-***-1234, j***@s***.example
  /(?<=[A-Za-z\d-])\*{4,}(?=[A-Za-z\d@-])/,
  /(?<=(?<![A-Za-z\d*])(?:\*\*)?)\*{2,4}(?:[-/.]\*{2,4}){1,7}(?=[-/.]\w)/,
  /(?<![A-Za-z\d*])[A-Za-z\d][\w.@-]{0,60}(?:\*{3,}[\w.@-]{1,60}){2,4}(?<=[A-Za-z\d])(?![A-Za-z\d*])/,
  // An address. It ends before a mark or a stop that follows it, so **https://example.com** is still bold, and before the
  // brackets of the Markdown link it stands in, on either side: [https://example.com](https://example.com). A backslash
  // belongs to it only with the character it escapes, not when it ends the line.
  /https?:\/\/(?:\\[^\s<>]|\([^\s<>()]*\)|\](?!\()|[^\s<>()\]\\])*(?:\\[^\s<>]|[^\s<>\\*_~`.,;:!?()[\]])/,
), 'g');
// The same, and a mark behind a backslash.
const ESCAPED = new RegExp(anyOf(VERBATIM, /\\[\\`*_~#+\-.!|()[\]]/), 'g');
// A dial code, *123#, also in bold: ***123#**.
const DIAL = /(?<!\*)\*#?\d[\d*]{0,60}#|(?<=(?<!\*)\*\*)\*#?\d[\d*]{0,60}#(?=[^*\n]*\*\*(?!\*))/g;
// A model escapes a star it means, so the first one of "***5#** to confirm*" is a mark: its italic text ends later on the line.
const NO_MARK = '(?<=[\\s(])\\*(?=[\\s)])|(?<=\\w)\\*(?=\\w)'; // the star in 5 * 3, 5*3 and (*)
const BOLD_FIRST = new RegExp(`(?<![^\\s([>"'“‘«])\\*(\\*\\*(?![\\s)\\]*])(?:[^*\\n]|${NO_MARK})*?[^*\\s]\\*\\*(?!\\*)` +
  `(?:[^*\\n]|\\*\\*(?!\\*)|${NO_MARK})*?[^*\\s([<](?:\\*\\*)?)\\*(?![\\w*#])`, 'g');
const WORD = '\\p{L}\\p{M}\\p{N}';
// The name of the language of a fenced block.
const LANGUAGE = /^```[\w+#.-]+(?=[ \t]*\n[\s\S]*\n[ \t]*```$)/;
// Something kept that no letter or digit touches.
const APART = new RegExp(`(?<![${WORD}\\uE001])\\uE000\\d+\\uE001(?![${WORD}\\uE000])`, 'gu');
// The marks for WhatsApp, *, _ and ~, are private characters until the text is converted: \uE002 to \uE004 where a format
// begins, \uE005 to \uE007 where it ends.
const MARKS = '[*_~\\uE002-\\uE007]{0,3}';
const LINE_BREAK = '\\n(?![ \\t]*\\n)'; // within a paragraph
// A format: two marks and the text they hug, of which `char` is one character, `last` the last one and `across` one of
// several lines. A pair over a line break has to begin and end at the edge of a word, and no mark of its kind may be left
// over: lines with "Name (*)", "^_^", "*.log" or #two_words have marks of their own, and so has a form with "*required"
// above "Name*" and "Phone*".
const format = (as: string, mark: string, char: string, last: string, before: string, after: string, across = `${char}|${LINE_BREAK}`) => {
  const begins = `(?<![${WORD}\\uE005-\\uE007]\\**${mark})(?:(?<=(?:^|\\s)${mark})|(?=${MARKS}[${WORD}]))`;
  const ends = `(?=${mark}(?![${WORD}]))(?:(?=${mark}(?:$|\\s))|(?<=[${WORD}\\p{Pe}\\p{Pf}\\p{Po}]${MARKS}))`;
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
  /(?<=[A-Za-z\d\s-])\*{3,}(?=[\w@-])/, // j***@shop.example, Card ****1234
  /(?<=[A-Za-z\d@])\*{3,}(?=\.)/, // s***.example
  /(?<=\b[A-Za-z])\*{3,}(?=\s)/, // A*** L***
  /(?<=[\d-])\*{4,}(?=\s)/, // 1234**** is valid
  /(?<=\s)\*{4,}(?=\s+[\d*])/, // 0812 **** 5678
);
const LAST = anyOf(/[^\s*]/, /(?<=\b[A-Za-z])\*{3,}(?=\*\*(?![^*\n]*[^\s*]\*\*))/);
const MASKED = new RegExp(
  `(?<![A-Za-z\\d*])\\*\\*(?![\\s.,:;!?)\\]])((?:\\*{4,}(?!\\*))?(?:[^*\\n]|${STARS}){0,300}?(?:${LAST}))\\*\\*(?![A-Za-z\\d*])`, 'g');
// A bold text may begin or end with stars of its own beside a space or a bracket: "*** required**", "***)**", "**Hotel *****".
const EDGES = new RegExp(`(?<![${WORD}*])\\*\\*(?![\\s)\\]])(\\*(?= )|\\*+(?=\\)))?(\\*?(?:[^*\\n]|(?<!\\*)\\*(?!\\*))*?)(?:(?<= )(\\*+)\\*\\*(?![${WORD}*])|(?<=[^*\\s])\\*\\*)`, 'gu');
// Beside a mark of italic there may be one of bold: ***both***, ***one* two**, **one *two***. The stars in "_4 *_ to _*.jpg_",
// in "_**$10***_, tea $5*" and in "***Required** fields have a (*)" are no pair.
const italic = format(AS_ITALIC, '\\*', `(?!(?<=\\*)(?:_|~~)(?![${WORD}_*\\uE000-\\uE004]))[^*\\n]`, '[^*\\s([<]', '(?<=(?<![\\w*])(?:\\*\\*|__)?)', '(?=(?:\\*\\*\\*?|__)?(?![\\w*]))');
const italicAsInWhatsApp = format(AS_ITALIC, '_', '[^_\\n]', '[^_\\s]', '(?<=(?<!\\w)(?:__)?)', '(?=(?:__)?(?!\\w))');
const strike = format(AS_STRIKE, '~~', '(?:[^~\\n]|~(?!~))', '\\S', '(?<!~)', '(?!~)');
// A star inside is one of the text: **5 * 3 = 15**, **Fields with (*)**. Over several lines only one in a sum is.
const bold = format(AS_BOLD, '\\*\\*', '(?:[^*\\n]|(?<!\\*)\\*(?!\\*))', '[^*\\s]', '', '', '[^*]|(?<=\\w)\\*(?=\\w)');
const boldUnderscores = format(AS_BOLD, '__', '[^_\\n]', '[^_\\s]', '(?<=(?<!\\w)_?)', '(?=_?(?!\\w))', '[^_]');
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
// It pairs the first mark on a line that can begin a format with the next one that can end it, whoever wrote them. A format
// that it would not read as meant gets no marks: "*123# for **help**" would lose the star of the code, and "`*` for **all**
// rows" would show the stars of the format. One beside a letter, where WhatsApp formats nothing, keeps them as text.
const readable = (begin: string, char: string) => {
  const end = endOf(begin), mark = `[${char}]`, marks = new RegExp(`[${begin}${end}]`, 'g');
  const beside = new RegExp(`(?<=[${WORD}])${begin}([^${end}]*)${end}|${begin}([^${end}]*)${end}(?=[${WORD}])`, 'gu');
  const [canBegin, canEnd] = [`(?<![${WORD}])${mark}(?!\\uFE0F?\\u20E3)(?=\\S)`, `(?<=[^\\s${begin}])${mark}(?![${WORD}])`];
  const tokens = new RegExp(
    `${begin}(?:[^${end}${char}]|(?!${canEnd})${mark})*${end}|[${begin}${end}]|(?=(${canBegin})?)(?=(${canEnd})?)${mark}`, 'gu');
  // Of marks in a row it takes the first one that can begin or end a format: "**.jpg*" and "*Hotel ****" show their own stars.
  // Those of "***3 * 4***" are of a format that has not become one.
  const before = new RegExp(`(?<![${WORD}${char}])(${mark}+)${begin}(?=[^${end}]*${end}(?!${mark}))`, 'gu');
  const behind = new RegExp(`(\\s${mark}|[^\\s${begin}${char}])(${mark}+)${end}`, 'g');
  let taken = 0; // how many formats it would make of marks of the text
  const read = (line: string) => {
    let own = -1; // where a mark of the text begins a format
    taken = 0;
    return line.replace(tokens, (found: string, begins: string | undefined, ends: string | undefined, at: number) => {
      if (found.length > 1) return own < 0 ? found : found.slice(1, -1);
      if (found === begin || found === end) return '';
      if (own >= 0 && at > own + 1 && ends) [own, taken] = [-1, taken + 1];
      else if (own < 0 && begins) own = at;
      return found;
    });
  };
  return (s: string) =>
    s.replace(beside, (_, left = '', right = '') => char + left + right + char)
      .replace(before, `${begin}$1`).replace(behind, `$1${end}$2`)
      .replace(/[^\n]+/g, line => {
        const marked = read(line), withMarks = taken;
        const plain = read(line.replace(marks, ''));
        return withMarks > taken ? plain : marked;
      });
};
const [readableBold, readableItalic] = [readable('\uE002', '*'), readable('\uE003', '_')];

/** `escaped`: the writer puts a backslash before a mark it means as such, as a model does. Typebot and Chatwoot do not. */
export function mdToWhatsApp(md: string, escaped = false): string {
  const kept: string[] = [];
  const code = new Set<string>();
  const keep = (text = '') => text && `\uE000${kept.push(text) - 1}\uE001`;
  const restore = (text: string) => text.replace(/\uE000(\d+)\uE001/g, (_, i: string) => kept[Number(i)]);
  // A link target may be written with escapes, as in [map](https://x.io/a_\(b\)).
  let s = md.replace(/[\uE000-\uE007]/g, '').replace(escaped ? ESCAPED : VERBATIM, (all: string, span?: string) => {
    const text = all.startsWith('http') ? all.replace(/\\([\\`*_~[\]()])/g, '$1')
      : escaped ? (span ?? all.replace(LANGUAGE, '```').replace(/^\\/, '')) : all;
    const place = keep(text);
    if (escaped && span && span === span.trim()) code.add(place);
    return place;
  });
  if (escaped) s = s.replace(BOLD_FIRST, AS_ITALIC);
  s = s.replace(DIAL, number => keep(number));
  s = s.replace(MASKED, (_, text: string) => `**${text.replace(/\*{3,}/g, stars => keep(stars))}**`);
  s = s.replace(EDGES, (_, first: string | undefined, text: string, last: string | undefined) => `**${keep(first)}${text}${keep(last)}**`);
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
  s = s.replace(/^([ \t]*)[*+][ \t]+/gm, '$1- ');              // * item / + item → - item (a bullet, not italic)
  // *italic* → _italic_: single stars that hug the text and touch no word outside, so that
  // "10*20*30" and "2 * 3 * 4" stay sums. WhatsApp formats at the edge of a word only. Twice, because the bold
  // inside an italic passage has to be out of the way.
  s = italic(bold(italic(s)));                                  // **bold** → *bold* (collapse the doubled marker)
  s = italicAsInWhatsApp(boldUnderscores(italicAsInWhatsApp(s))); // __bold__ → *bold*
  // ~~strike~~ → ~strike~, and "~~5 to ~~7 km" → "~5 to ~7 km"
  s = strike(s).replace(/~~(.+?)~~/g, AS_STRIKE);
  s = s.replace(/^#{1,6}\s+/gm, '');                           // headings → strip leading #
  // WhatsApp does not read the marks of `code` beside a letter, where a model writes them in Japanese for example.
  s = restore(byLine(s).replace(APART, place => (code.has(place) ? `\`${place}\`` : place)));
  return readableItalic(readableBold(s)).replace(/[\uE002-\uE007]/g, found => '*_~'[(found.charCodeAt(0) - 0xe002) % 3]);
}
