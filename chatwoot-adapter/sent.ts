import type { IncomingMessage } from '../types/openwa';
import { shouldRelayOwn } from './filters.ts';
import { confirmReply } from './outbound.ts';
import { relayQueued } from './inbound.ts';
import { lockChat, type InboundDeps } from './relay.ts';

// WhatsApp → Chatwoot for the account's OWN outbound sends — messages composed on a linked phone / the
// WhatsApp mobile app / the OpenWA REST API — so the Chatwoot thread mirrors the full WhatsApp
// conversation (#615). Posts 'outgoing' into a conversation the INBOUND path already mapped.
//
// Relay-into-existing-only, never create: an own send whose chat isn't mapped yet is dropped. Creating a
// conversation on a miss would split a contact who has migrated to @lid — its @c.us mapping is invisible
// to a raw @lid lookup, and @lid->@c.us resolution is only best-effort (the lid->phone table is cold on
// a phone-only-contacted wwjs contact), so a "new" chat can't be told apart from a migrated one. Dropping
// is strictly safe (no duplicate conversation); the chat still appears once the customer replies inbound.
//
// Echo guard: the adapter's own Chatwoot-agent replies are ALSO fromMe and arrive here as message:sent.
// outbound.relay holds the chat's 'out:' lock until the reply is sent and its WA id is marked
// (markSeen('wa', …)), so the check below, under the same lock, recognizes and skips them. The check comes before the
// mirror's own settings: a reply whose send ended without an answer is confirmed by nothing else.
//
// The OTHER leg of the loop is guarded by the `source_id` relayMessage posts with, which the `message_created`
// Chatwoot fires for this mirror carries, so it is not relayed back out to WhatsApp as a duplicate.
export async function handleSent(
  deps: InboundDeps,
  sessionId: string,
  source: string,
  msg: IncomingMessage,
): Promise<void> {
  if (source !== 'Engine' || !msg.fromMe || !msg.chatId) return;
  const ours = lockChat(
    deps,
    sessionId,
    msg.chatId,
    async canonical =>
      Boolean(msg.id && (await deps.store.hasSeen('wa', msg.id, sessionId))) ||
      confirmReply(sessionId, [msg.chatId, canonical], msg, deps.log),
    'out:',
  ).catch(err => {
    deps.log('the marker of an own message could not be read', err); // read again before it is posted
    return false;
  });
  // Queued behind the contact's own messages, so an answer waits until the message it answers has its thread. It takes
  // its place there now, before the answer to the question above, or the contact's next message would overtake it.
  if (deps.relayOwnMessages && shouldRelayOwn(msg, source, deps.relayGroups)) await relayQueued(deps, sessionId, msg, ours);
  else await ours;
}
