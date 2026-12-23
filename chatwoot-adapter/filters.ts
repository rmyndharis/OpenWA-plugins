import type { IncomingMessage } from '../types/openwa';

// Chat ids that are not a conversation with a person or a group: `@newsletter` is a WhatsApp Channel
// this account merely FOLLOWS, and `@broadcast` covers broadcast lists and `status@broadcast`.
//
// `isGroup` is a boolean over a five-way discriminator, so it cannot see these: a channel post arrives
// with isGroup false and was relayed as if a customer had written in, creating a Chatwoot contact and
// an open conversation per followed channel that an agent then has to triage and close by hand, and
// any reply is addressed to a chat this account cannot post to. Nothing filters them upstream: the
// host diverts only status broadcasts (message-projector, handleInboundMessage), and only when the
// adapter set isStatusBroadcast.
//
// Matched on the JID rather than `msg.kind`, which the host only stamps from 0.10.8 while this plugin
// declares 0.8.7. A denylist, so an id shape WhatsApp adds later keeps relaying rather than silently
// disappearing from the inbox.
const BROADCAST_JID_DOMAINS = new Set(['newsletter', 'broadcast']);

export function isBroadcastChat(chatId: string): boolean {
  const at = chatId.lastIndexOf('@');
  return at !== -1 && BROADCAST_JID_DOMAINS.has(chatId.slice(at + 1).toLowerCase());
}

// Relay only genuine engine-delivered inbound messages we didn't send ourselves. Groups are gated by
// relayGroups. Pure — no ctx.
export function shouldRelayInbound(msg: IncomingMessage, source: string, relayGroups: boolean): boolean {
  return (
    source === 'Engine' &&
    !msg.fromMe &&
    // The same photo or video once more in another quality; the first was relayed under its own id. OpenWA marks it
    // from 0.34.0 on Baileys and from 0.41.3 on both engines.
    !msg.hdCopyOf &&
    !!msg.chatId &&
    !isBroadcastChat(msg.chatId) &&
    (!msg.isGroup || relayGroups)
  );
}

// Relay the account's OWN outbound sends (composed on a linked phone or via the OpenWA API) so the
// Chatwoot thread mirrors WhatsApp (#615). The mirror of shouldRelayInbound with fromMe===true. The
// adapter's own Chatwoot-agent replies are ALSO fromMe and reach message:sent, but they're excluded
// out-of-band by the 'wa' send-id echo marker, not here. Pure — no ctx.
export function shouldRelayOwn(msg: IncomingMessage, source: string, relayGroups: boolean): boolean {
  return (
    source === 'Engine' &&
    msg.fromMe &&
    !msg.hdCopyOf && // as above
    !!msg.chatId &&
    // Same exclusion as the inbound mirror: posting to a channel this account OWNS would otherwise
    // open a Chatwoot conversation for it, and an agent reply there goes nowhere useful.
    !isBroadcastChat(msg.chatId) &&
    (!msg.isGroup || relayGroups)
  );
}

// The subset of a Chatwoot account-level webhook payload the adapter reads (message_created +
// conversation_updated/status_changed). Fields are optional because payloads vary by event/version.
export interface ChatwootWebhookMessage {
  event?: string;
  message_type?: string;
  private?: boolean;
  content?: string;
  id?: number;
  source_id?: string | null;
  created_at?: string | number;
  status?: string;
  account_id?: number;
  inbox_id?: number;
  meta?: { assignee?: { id?: number; type?: string } | null };
  account?: { id?: number };
  conversation?: {
    id?: number;
    status?: string;
    inbox_id?: number;
    account_id?: number;
    contact_inbox?: { source_id?: string } | null;
    meta?: {
      assignee?: { id?: number; type?: string } | null;
      sender?: { id?: number; identifier?: string | null; phone_number?: string | null } | null;
    };
  };
  inbox?: { id?: number };
  sender?: { type?: string };
  attachments?: Array<{ id?: number; file_type?: string; data_url?: string }>;
  // Set when the agent used "Reply to": `in_reply_to_external_id` is the quoted message's source_id,
  // which is the WhatsApp message id for everything this adapter posts — so it can ride out as a quote.
  content_attributes?: { in_reply_to?: number; in_reply_to_external_id?: string; external_error?: string | null; deleted?: boolean } | null;
  changed_attributes?: Array<Record<string, { current_value?: unknown; previous_value?: unknown }>>;
}

/** Starts the `source_id` of a post whose WhatsApp message has no id. */
export const OWN_POST_PREFIX = 'openwa-';

// A WhatsApp message id as whatsapp-web.js writes it (`true_<chat>_<id>`) and as Baileys does (capital hex digits).
const WHATSAPP_MESSAGE_ID = /^(?:true|false)_\S+@\S+_\S+$|^(?=.*[A-F])[0-9A-F]{16,}$/;
export const isWhatsAppId = (sourceId: string): boolean => WHATSAPP_MESSAGE_ID.test(sourceId);

// Relay only agent-visible outgoing replies in OUR inbox. Strict `private === false` (fail closed: an
// absent/non-false value is a private note or unknown shape and must never reach WhatsApp).
//
// A message that is on WhatsApp already must not be sent there again. The adapter posts every message with its
// WhatsApp id as `source_id`, and what an agent writes in Chatwoot has none. The event itself says so, which still
// holds when Chatwoot's answer to the post was lost and the adapter never learned the id of the message it made.
export function shouldRelayOutbound(evt: ChatwootWebhookMessage, inboxId: number): boolean {
  const sourceId = typeof evt.source_id === 'string' ? evt.source_id : '';
  return (
    evt.inbox?.id === inboxId &&
    evt.message_type === 'outgoing' &&
    evt.private === false &&
    !sourceId.startsWith(OWN_POST_PREFIX) &&
    !isWhatsAppId(sourceId)
  );
}
