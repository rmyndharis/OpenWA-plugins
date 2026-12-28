import type { HookContext, IncomingMessage } from '../types/openwa';

export const COLUMNS = [
  'timestamp', 'sessionId', 'event', 'direction', 'chatId', 'from', 'to',
  'senderName', 'isGroup', 'type', 'body', 'messageId', 'ackStatus', 'error',
] as const;

// `message:failed` used to fire only from sendText, so a hardcoded 'text' type and an `input.text` body
// were accurate. It now fires from every sender (image, video, voice, audio, document, location, contact, poll,
// sticker, reply, click-button, forward, bulk, and from OpenWA 0.34.0 `album` when send-album fails before any
// photo starts) through one shared failure path that carries the real `type`, and a media send's DTO holds its
// caption in `caption`, not `text`. It does NOT fire from edit, which has no failure path of its own: the `body`
// fallback below is future-proofing for one. A forward names its recipient `toChatId`. Before OpenWA 0.23.7 a
// bulk item carried only the shared content, so its recipient columns are blank on those hosts.
type FailedPayload = {
  sessionId?: string;
  error?: string;
  type?: string;
  input?: { chatId?: string; toChatId?: string; text?: string; caption?: string; body?: string };
};
type AckPayload = { messageId?: string; status?: string };

// Google Sheets rejects a cell longer than 50 000 chars with a 400 that fails the whole append batch;
// one over-limit inbound body would then stall all logging (the batch is retained and retried forever).
// Cap every cell as the final step so a single long message can't poison the pipeline. Applied after the
// quote prefix so the guarded prefix is never truncated away.
const MAX_CELL = 50000;
// Cutting at a fixed code-unit count can land BETWEEN a surrogate pair, leaving a lone high surrogate
// as the last character. That is not valid Unicode: it cannot be encoded as UTF-8 (the host encodes
// the request body), so the cell is corrupted at best and rejected at worst, on exactly the oversized
// sender-controlled body this cap exists to make safe. Back off one unit instead, the same way
// http-action truncates its reply. A crafted message can bring such a half, or a NUL, along: it is replaced,
// because cutting it out could bare a formula the guards below have already let pass.
export const cap = (text: string): string => {
  const s = text.replace(/[\0\p{Surrogate}]/gu, '\ufffd');
  if (s.length <= MAX_CELL) return s;
  const last = s.charCodeAt(MAX_CELL - 1);
  const cut = last >= 0xd800 && last <= 0xdbff ? MAX_CELL - 1 : MAX_CELL;
  return s.slice(0, cut);
};

// Neutralize CSV / spreadsheet formula injection on export/re-import (values are already written
// with valueInputOption=RAW, so Sheets never evaluates them — this is defense-in-depth for CSV
// round-trips). A leading single quote makes a spreadsheet treat the cell as literal text.
//
// `strId` guards the full formula-trigger set for structured/enum fields (ids, status, type) where
// a leading + - = @ is never legitimate.
function strId(value: unknown): string {
  const s = value == null ? '' : String(value);
  return cap(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s);
}

// `strText` is for free-text fields (message body, sender name, error). `=` and `@` (plus tab/CR) never
// start normal prose and are always guarded. A leading `+`/`-` is the awkward one, because a phone
// number and a formula both start that way, so it is decided by what FOLLOWS the sign:
//
//   pure number punctuation  ->  never quoted   "+62 (812) 3456-7890", "-1.5"
//   starts with a non-digit  ->  quoted         "-IMPORTXML(…)", "+ HYPERLINK(…)"
//   digit, then ( & or !     ->  quoted         "-1+IMPORTXML(…)", "+1+HYPERLINK(…)"
//   digit, then plain prose  ->  never quoted   "+62812 call me", "-5 degrees today"
//
// Testing only the single character after the sign passed anything that began with a digit, so
// "-1+IMPORTXML(…)" was written unquoted: a live formula that merely starts like a number. Requiring
// the whole remainder to be numeric would have closed that but quoted ordinary messages beginning with
// a phone number, which two earlier changes deliberately made readable. Formula machinery is the
// discriminator instead: a call needs `(`, exfiltration needs `&` to build its URL, and `!` is a sheet
// reference. None of the three appears in a phone number that is not already all digits and brackets.
function strText(value: unknown): string {
  const s = value == null ? '' : String(value);
  if (/^[=@\t\r]/.test(s)) return cap(`'${s}`);
  if (!/^[+\-]/.test(s)) return cap(s);
  const rest = s.slice(1);
  if (/^[\d\s().\-]*$/.test(rest)) return cap(s); // a number or a phone, never a formula
  return cap(/^[^\d.]/.test(rest) || /[(&!]/.test(rest) ? `'${s}` : s);
}

// The body of a location on whatsapp-web.js is its map unless it carries a text, and up to OpenWA 0.42.0 that of some
// other kinds can be a preview picture too: a base64 JPEG or PNG, nothing anybody wrote.
const PICTURE = /^(\/9j\/|iVBORw0KGgo)[\w+/]*=*$/;

export function buildRow(ctx: HookContext): string[] {
  const event = ctx.event;
  const handledAt = new Date(ctx.timestamp ?? Date.now());
  const timestamp = handledAt.toISOString(); // failed and ack payloads carry no time of their own
  const sessionId = strId(ctx.sessionId);
  const direction = event === 'message:received' ? 'in' : 'out';

  if (event === 'message:failed') {
    const p = (ctx.data ?? {}) as FailedPayload;
    // The only recipient is the request's chat, so the destination (to) mirrors chatId; from is unknown.
    const chatId = strId(p.input?.chatId ?? p.input?.toChatId);
    return [timestamp, sessionId, event, direction, chatId, '', chatId,
            '', '', strId(p.type ?? 'text'), strText(p.input?.text ?? p.input?.caption ?? p.input?.body),
            '', '', strText(p.error)];
  }

  if (event === 'message:ack') {
    const p = (ctx.data ?? {}) as AckPayload;
    return [timestamp, sessionId, event, direction, '', '', '', '', '', '', '', strId(p.messageId), strId(p.status), ''];
  }

  // message:received / message:sent carry an IncomingMessage
  const m = (ctx.data ?? {}) as Partial<IncomingMessage>;
  const senderName = m.contact?.pushName || m.contact?.name || '';
  const sender = m.fromMe ? m.from : (m.author ?? m.from); // in a group, `from` is the group
  // The message's own send time: from OpenWA 0.23.6 a Baileys session delivers what WhatsApp queued during a
  // disconnect after it reconnects, hours after it was sent. Unix seconds; a missing, zero, negative or
  // unrepresentable value reads as NaN or <= 0 and falls back to the handling time (an Invalid Date would
  // make toISOString throw and lose the row).
  const sent = new Date((m.timestamp ?? 0) * 1000);
  const sentAt = (sent.getTime() > 0 ? sent : handledAt).toISOString();
  const text = m.type !== 'text' && PICTURE.test(m.body ?? '') ? '' : m.body;
  return [sentAt, sessionId, event, direction, strId(m.chatId), strId(sender), strId(m.to),
          strText(senderName), strId(m.isGroup), strId(m.type), strText(text), strId(m.id), '', ''];
}
