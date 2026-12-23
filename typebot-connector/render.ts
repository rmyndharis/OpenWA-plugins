import type { NormalizedResponse, InputSpec, OutgoingPart } from './typebot-types.ts';
import { mdToWhatsApp } from './md-to-wa.ts';

// Typebot writes a character next to bold or italic text as a code where Markdown would misread the mark. Without a
// space after a bold label, as in Japanese or Chinese, that is the normal case: "**価格：**&#x31;00円".
const decode = (text: string) => text.replace(/&#x([1-9A-F][0-9A-F]{0,3});/g, (_, code: string) => String.fromCharCode(parseInt(code, 16)));

// A space at the edge of a text that is bold and italic at once stays inside the marks, as a code, and so does a line
// break or a wide space at the edge of any formatted text. WhatsApp does not read a mark with a space on its inner side.
// Bold comes twice, because either of the two may lie inside the other. &#xNAN; is what Typebot makes of a formatted
// text that is nothing but a space.
const CODED = '&#x(?:9|[A-D]|20|A0|1680|200[0-9A]|202[89F]|205F|3000|FEFF);';
const BEFORE = new RegExp(`^(?:${CODED}\\s*)*`);
const AFTER = new RegExp(`$(?<=((?:\\s*${CODED})*))`); // read from the end, so that a long text costs one pass
const BOLD = /(\*\*)((?:(?!\*\*)[^])+)\*\*/g;
const WORD = '\\p{L}\\p{M}\\p{N}'; // a letter or a digit of any script
const ITALIC = new RegExp(`(?<![${WORD}_])(_)([^_]+)_(?![${WORD}_])`, 'gu');
// Typebot up to 3.11 puts marks around each run of a formatted text, and a variable is a run of its own: bold "({{name}})"
// comes as **(****Ann****)**. A space between two variables is an empty pair of marks before it: **Ann****** **Lee**.
// The stars of a masked value are no such marks: **0812****5678**, **XXXX-****-1234**, **j****@shop.example**.
const RUNS = ['***', '**', '_'].map(mark => {
  const char = mark === '_' ? '_' : '\\*', m = char.repeat(mark.length);
  const run = `${m}${char}?[^\\s${char}](?:(?:(?!${m})[^\\n])*?\\S)??${m}`, blank = `${char}?${m}${m}(?=\\s)`;
  const masked = `(?<=-${m})${m}-|(?<=\\p{Nd}${m})${m}(?!${char}\\p{Nd})${char}*\\p{Nd}{1,5}(?!\\p{Nd})|(?<=[${WORD}]${m})${m}[${WORD}_.-]{0,3}@`;
  const runs = mark === '_' ? `(?<![${WORD}_])${run}${blank}` : `(?<!${char})${run}(?:(?!${masked})${run})*(?:${blank})?`;
  const all = new RegExp(`${runs}|(?:^|(?<=[^-\\s\\p{Nd}${char}]))${m}${m}(?=[^\\S\\n]+${m}[^\\s${char}])`, 'gmu');
  const one = (found: string) => mark + found.slice(mark.length, -mark.length).replaceAll(mark + mark, '') + mark;
  return (md: string) => md.replace(all, found => (found.length === 2 * mark.length ? '' : one(found)));
});
const spacesOut = (md: string) => [BOLD, ITALIC, BOLD].reduce((text, pair) => text.replace(pair, hug), RUNS.reduce((text, join) => join(text), md.replaceAll('&#xNAN;', '')));

function hug(_: string, mark: string, inner: string): string {
  const before = BEFORE.exec(inner)![0];
  const after = AFTER.exec(inner)![1];
  const words = inner.slice(before.length, inner.length - after.length);
  return words ? before + mark + words + mark + after : inner;
}

// Turn a normalized Typebot response into ordered WhatsApp parts. turn.ts fills in sessionId/chatId/replyTo.
export function renderResponse(resp: NormalizedResponse): OutgoingPart[] {
  const parts: OutgoingPart[] = [];
  let afterMs = 0;
  const add = (part: OutgoingPart) => {
    parts.push(afterMs ? { ...part, afterMs } : part);
    afterMs = 0;
  };
  for (const b of resp.bubbles) {
    if (b.kind === 'wait') afterMs += b.ms;
    else if (b.kind === 'text') {
      const text = decode(mdToWhatsApp(spacesOut(b.markdown), false, false));
      if (text.trim()) add({ type: 'text', text });
    } else if (b.kind === 'link') add({ type: 'text', text: b.url });
    // image/video/audio → native media (OpenWA ≥0.8.2 wires conversation.send media by URL).
    else add({ type: b.kind, mediaUrl: b.url });
  }
  if (resp.input?.kind === 'choice') {
    // The list names every option, so the step can be answered without its pictures too.
    resp.input.items.forEach(({ content, picture }, i) => {
      if (picture) add({ type: 'image', mediaUrl: picture, text: content === picture ? `${i + 1}.` : `${i + 1}. ${content}` });
    });
  }
  const prompt = resp.input && renderInputPrompt(resp.input);
  if (prompt) add(prompt);
  return parts;
}

const labelled = (n: number, label?: string) => (label ? `${n} (${label})` : `${n}`);

function renderInputPrompt(input: InputSpec): OutgoingPart | null {
  switch (input.kind) {
    case 'choice': {
      const lines = input.items.map((it, i) => `${i + 1}. ${it.content}${it.description ? `\n${it.description}` : ''}`).join('\n');
      const hint = input.multiple ? '\n\n(You can pick more than one, separated by commas.)' : '';
      return { type: 'text', text: lines + hint };
    }
    case 'rating':
      return { type: 'text', text: `Reply with a number from ${labelled(input.min, input.minLabel)} to ${labelled(input.max, input.maxLabel)}.` };
    case 'file': {
      // Typebot accepts only the uploaded file here and answers typed text with "Invalid message", so
      // offering to type would promise an answer mapReply has to refuse. The one exception is the skip
      // word at an optional step.
      const ask = input.placeholder ?? 'Send a file or photo to continue.';
      return { type: 'text', text: input.skipLabel ? `${ask}\n\n(Or reply "${input.skipLabel}" to skip this step.)` : ask };
    }
    case 'text':
      return input.placeholder ? { type: 'text', text: input.placeholder } : null;
    case 'unsupported':
      return { type: 'text', text: `This step (${input.typeLabel}) can't be shown on WhatsApp.` };
  }
}
