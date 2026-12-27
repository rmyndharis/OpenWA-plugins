import type { IncomingMessage } from '../types/openwa';
import type { Awaiting, ChoiceItem, ReplyIntent } from './typebot-types.ts';
import { foldCase } from './fold-case.ts';
import { latinDigits } from './latin-digits.ts';
import { typedText } from './typed-text.ts';

// Whether the step the bot waits at takes the file of a message of this type.
export function takesFile(awaiting: Awaiting, type: string): boolean {
  if (awaiting.kind === 'file') return true;
  if (awaiting.kind !== 'text') return false;
  return awaiting.attachmentsEnabled || (!!awaiting.audioClipsEnabled && (type === 'audio' || type === 'voice'));
}

const CARDS = ['contact', 'poll', 'order', 'product', 'location'];

// A keyboard may write a letter and its accent or dot as two characters.
const sameText = (a: string, b: string) => foldCase(a.trim().normalize('NFC')) === foldCase(b.trim().normalize('NFC'));

// Whether the message is a file. A card may carry a picture too, but that is no upload of the contact's.
export function isFile(msg: IncomingMessage): boolean {
  return !!msg.media && !CARDS.includes(msg.type);
}

// Whether the step takes several files as one answer. A voice note at a step for audio clips is an answer by itself.
export function takesSeveral(awaiting: Awaiting, type: string): boolean {
  if (awaiting.kind === 'file') return !!awaiting.multiple;
  return awaiting.kind === 'text' && awaiting.attachmentsEnabled && !(awaiting.audioClipsEnabled && (type === 'audio' || type === 'voice'));
}

// Asks for the file of the current step once more: what went wrong, what to do, and what else the step takes.
export function askAgain(awaiting: Awaiting, problem: string, request: string): string {
  // A file step refuses typed text, so only a text step may offer it.
  return awaiting.kind === 'text' ? `${problem} ${request}, or type to continue.` : `${problem} ${request}.${skipHint(awaiting)}`;
}

function skipHint(awaiting: Awaiting): string {
  return awaiting.kind === 'file' && awaiting.skipLabel ? ` Or reply "${awaiting.skipLabel}" to skip this step.` : '';
}

// Map a WhatsApp reply to the argument for continueChat, given what the bot is waiting for.
export function mapReply(awaiting: Awaiting, msg: IncomingMessage): ReplyIntent {
  if (awaiting.kind === 'pause') return { kind: 'skip' }; // nothing was asked; the flow just goes on
  const text = typedText(msg).trim();
  const card = CARDS.includes(msg.type);
  const audio = awaiting.kind === 'text' && awaiting.audioClipsEnabled && (msg.type === 'audio' || msg.type === 'voice');

  // File input, or a text input that accepts this media: prefer the media.
  if (takesFile(awaiting, msg.type)) {
    if (!card && msg.media?.data && !msg.media.omitted) {
      // WhatsApp names documents only; a photo or a voice note is called what it is.
      return { kind: audio ? 'audio' : 'file', mime: msg.media.mimetype, filename: msg.media.filename ?? msg.type, data: msg.media.data };
    }
    if (!card && msg.media?.omitted) {
      // Cause-neutral on purpose: `omitted` carries no reason, and size is one of five (the byte cap,
      // a download timeout, a disabled download, a failed download, a spent history media budget).
      // Host 0.23.4 added the failed download on both engines, which is the retryable one, so naming
      // size told most of these contacts to do the one thing that cannot help. The vendored contract
      // says so directly: see the `omitted` note in types/openwa.d.ts.
      return { kind: 'fallback', text: askAgain(awaiting, 'That attachment did not come through.', 'Please try sending it again') };
    }
    if (awaiting.kind === 'file') {
      // Only the exact skip word skips: a skip cannot be undone, and contacts often type a line before the photo.
      if (awaiting.skipLabel && !card && sameText(text, awaiting.skipLabel)) return { kind: 'skip' };
      return { kind: 'fallback', text: `Please send a file or photo to continue.${skipHint(awaiting)}` };
    }
  }

  // Since host 0.23.2 a shared contact card arrives with its full vCard as the body and a poll with its
  // question, and an order carries its note or title and a product card its text or the product title (Baileys
  // from 0.23.5, whatsapp-web.js from 0.42.1), so `text` is no longer proof the contact typed an answer.
  // Submitting any of the four advances the flow with garbage, and a bare in-range digit (a street number, a pack
  // size) would silently select a numbered choice. Prompt instead and leave the step where it is. Deliberately after
  // the file branch above, so sharing a card at a file step still gets that step's own wording.
  // An empty body without an accepted upload is no answer, but Typebot accepts empty text and advances.
  if (card || !text) {
    return { kind: 'fallback', text: 'Please type your answer to continue.' };
  }

  if (awaiting.kind === 'choice') {
    const picks = awaiting.multiple ? pickSeveral(awaiting.items, text) : pickOne(awaiting.items, text);
    // Among several answers Typebot reads the digits of a picture's address as numbers of the list.
    const byNumber = awaiting.multiple && picks.some(item => item.content === item.picture);
    // Typebot looks for the labels in any other text itself.
    return { kind: 'text', message: (byNumber ? numbersOf(awaiting.items, picks) : picks.map(item => item.content)).join(', ') || text };
  }

  // Typebot validates every answer, but reads only 0-9 and the point as a number. A free text stays as it was typed.
  const numeric = awaiting.kind === 'rating' || (awaiting.kind === 'text' && awaiting.numeric);
  return { kind: 'text', message: numeric ? latinDigits(text).replace(/\u066b/g, '.') : text };
}

// In the order of the list, as Typebot would take the 1 out of "10, 1" from the 10. The options of a variable have
// their position as id, from 0, and Typebot 3.11 and later takes a number for an id first.
function numbersOf(items: ChoiceItem[], picks: ChoiceItem[]): number[] {
  return items.flatMap((item, i) => (picks.includes(item) ? [item.id === String(i) ? i : i + 1] : []));
}

// The numbers of the list and nothing else: "2, 4", "2. 4." or "2 4". A number among other words ("3 Jan", "2 of
// them") may belong to a label or mean something else.
function pickSeveral(items: ChoiceItem[], text: string): ChoiceItem[] {
  const words = latinDigits(text).split(/[\s,\u060c\u3001\uff0c]+/).filter(Boolean); // with the Arabic and the CJK commas
  const picks = words.map(word => (/^\d+[.)]?$/.test(word) ? items[Number.parseInt(word, 10) - 1] : undefined));
  return picks.every(item => item !== undefined) ? picks : [];
}

// A number of the list ("2", "2." or "2)"), a label in any case, or both as the list shows them ("2. Support").
function pickOne(items: ChoiceItem[], text: string): ChoiceItem[] {
  const [, number, rest] = /^(\d+)\s*[.)]?(?:\s+|(?!\d))(.*)$/s.exec(latinDigits(text)) ?? [];
  const numbered = items[Number(number) - 1];
  const picked = numbered && !rest
    ? numbered
    : items.find(item => sameText(item.content, text)) ?? (numbered && sameText(latinDigits(numbered.content), rest) ? numbered : undefined);
  return picked ? [picked] : [];
}
