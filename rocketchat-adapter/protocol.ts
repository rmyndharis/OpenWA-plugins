import type { IncomingMessage } from '../types/openwa';
import { digest } from './config.ts';
import { EMOJI_NAMES } from './emoji-names.ts';

export const MAX_WEBHOOK_MESSAGES = 20;

// An engine that cannot read a message id reports the empty sentinel. The relay keys its queue, its
// de-duplication and the Rocket.Chat message id on the id, so such a message is relayed under a stable one
// derived from what identifies it: a redelivery maps to the same id, a different message does not.
export function withReadableId(message: IncomingMessage): IncomingMessage {
  if (!message || message.id !== '') return message;
  return { ...message, id: `noid:${digest(JSON.stringify([message.chatId, message.timestamp, message.body])).slice(0, 32)}` };
}

export function inboundText(message: IncomingMessage): boolean {
  return Boolean(
    message &&
    message.fromMe === false &&
    !message.isGroup &&
    !message.isStatusBroadcast &&
    /^\d+(?::\d+)?@(c\.us|s\.whatsapp\.net|lid)$/.test(message.chatId ?? '') &&
    message.type === 'text' &&
    typeof message.id === 'string' &&
    message.id.length > 0 &&
    message.id.length <= 300 &&
    typeof message.body === 'string' &&
    message.body.trim(),
  );
}

export interface AgentMessage {
  id: string;
  text: string;
}
export interface AgentEvent {
  roomId: string;
  visitorToken: string;
  messages: AgentMessage[];
}

export class MalformedWebhookError extends Error {}

const TONES = ['light', 'medium_light', 'medium', 'medium_dark', 'dark'];
const TONED = /^(.+?)_(?:tone([1-5])|(light|medium_light|medium|medium_dark|dark)_skin_tone)$/;
let emojis: Map<string, string> | undefined;

function emoji(name: string): string | undefined {
  emojis ??= new Map(
    EMOJI_NAMES.trim().split('\n').flatMap((line) => {
      const [char, ...names] = line.split(' ');
      return names.map((each): [string, string] => [each, char]);
    }),
  );
  const [, base = '', number, word] = TONED.exec(name) ?? [];
  const known = emojis.get(name);
  const plain = emojis.get(base);
  if (known || !plain || !/^\p{Emoji_Modifier_Base}/u.test(plain)) return known;
  // The tone follows the person or hand, in place of the sign that asks for a coloured picture, and the second person
  // of a couple. That person is an alternation, not a class: Node.js 26.15.1 does not match such a class before `$`.
  const [first, ...rest] = plain;
  const tone = String.fromCodePoint(0x1f3fa + (number ? Number(number) : TONES.indexOf(word) + 1));
  return first + tone + rest.join('').replace(/^\ufe0f/, '').replace(/\u200d(?:\u{1f468}|\u{1f469}|\u{1f9d1})$/u, `$&${tone}`);
}

// What Rocket.Chat writes in a way WhatsApp does not know: links with a title and the names of emoji. Code and plain
// addresses are matched to be left alone, and `10:100:20` names no emoji. An address does not run on into the next
// link, or a long text of unfinished links would be searched to its end from every one of them.
const MARKS =
  /```[\s\S]*?```|`[^`\n]+`|!?\[((?:[^[\]\n]|\[[^[\]\n]*\])*)\]\(((?:[^\s)\]]|\](?!\())+)\)|https?:\/\/\S+|(?<![\p{L}\p{N}]):([\w+-]+):(?![\p{L}\p{N}])/gu;

/** Bold, italic, struck out and code have the same marks on both sides. */
function whatsappText(text: string): string {
  return text.replace(MARKS, (mark: string, label?: string, address?: string, name?: string) => {
    if (!address) return (name && emoji(name)) || mark;
    const title = whatsappText(label ?? '').trim();
    return !title || title === address ? address : `${title} (${address})`;
  });
}

// The messages a reply quotes stand in front of it as links into the workspace, without a title.
const QUOTES = /^(?:\[ \]\((?=[^\s)]*[?&]msg=)[^\s)]*\)\s*)+/;

export function parseAgentEvent(body: string): AgentEvent | null {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(body);
  } catch {
    throw new MalformedWebhookError('Invalid Rocket.Chat webhook JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new MalformedWebhookError('Invalid Rocket.Chat webhook');
  }
  // Never relay transcripts, close notifications or a webhook test as a new agent message.
  if (value.type !== 'Message') return null;
  if (typeof value._id !== 'string' || !value._id || value._id.length > 200) {
    throw new MalformedWebhookError('Missing Rocket.Chat room id');
  }
  const visitor = value.visitor as { token?: unknown } | undefined;
  if (!visitor || typeof visitor.token !== 'string' || !visitor.token) {
    throw new MalformedWebhookError('Missing Rocket.Chat visitor token');
  }
  if (!Array.isArray(value.messages) || value.messages.length > MAX_WEBHOOK_MESSAGES) {
    throw new MalformedWebhookError('Invalid Rocket.Chat message list');
  }
  const messages: AgentMessage[] = [];
  for (const raw of value.messages) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const message = raw as Record<string, unknown>;
    // Visitor echoes have no agentId. Internal notes, system events, attachments and edited messages
    // are intentionally not part of this first text-only bridge.
    if (
      typeof message.agentId !== 'string' ||
      !message.agentId ||
      message.t ||
      message.private === true ||
      message.internal === true ||
      message.editedAt ||
      message.file ||
      (Array.isArray(message.files) ? message.files.length > 0 : Boolean(message.files)) ||
      (Array.isArray(message.attachments) ? message.attachments.length > 0 : Boolean(message.attachments))
    )
      continue;
    if (
      typeof message._id !== 'string' ||
      !message._id ||
      message._id.length > 300 ||
      typeof message.msg !== 'string' ||
      // The buttons of a message without a text, which Rocket.Chat writes out in its place.
      message.msg === JSON.stringify(message.blocks ?? [])
    )
      continue;
    const text = whatsappText(message.msg.replace(QUOTES, ''));
    if (text.trim()) messages.push({ id: message._id, text });
  }
  return { roomId: value._id, visitorToken: visitor.token, messages };
}
