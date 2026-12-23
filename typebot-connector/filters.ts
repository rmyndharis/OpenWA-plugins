import type { IncomingMessage } from '../types/openwa';
import { isBroadcastJid } from './jid.ts';

// True when this inbound message should drive a Typebot turn: only real engine messages (not webhook
// replays/echoes), never our own outbound, must have a chat, and groups only when enabled.
export function inScope(msg: IncomingMessage, source: string, respondInGroups: boolean): boolean {
  if (source !== 'Engine') return false;
  if (msg.fromMe) return false;
  // The second copy a phone sends beside a photo or video, in HD or in another encoding: one upload, one turn.
  if (msg.hdCopyOf) return false;
  // From host 0.26.0 a message delivered already deleted reaches the hook as an empty 'revoked'
  // placeholder. It carries no answer, yet would start a flow or advance a step with an empty one, and
  // the claim in index.ts would hold the event away from the other responders.
  if (msg.type === 'revoked' || msg.type === 'call' || msg.type === 'masked') return false;
  // What the host cannot name and finds nothing in. Up to 0.41.2 that is also what a changed setting, an option added
  // to a poll and a group call look like, so nobody need have written anything.
  if (msg.type === 'unknown' && !msg.body && !msg.media) return false;
  if (!msg.chatId) return false;
  if (msg.isGroup && !respondInGroups) return false;
  // `isGroup` is a boolean over a five-way discriminator, so it cannot see a WhatsApp Channel: a
  // `@newsletter` post arrives flagged as a non-group chat, and the host filters only status
  // broadcasts. A followed channel would start a real Typebot flow (an outbound call to the operator's
  // Typebot for every post) and take a durable session row per channel against the plugin's storage
  // quota, for a chat the account can never answer in. Broadcast-list ids are the same shape.
  // Matched on the JID, not `msg.kind`, which the host only stamps from 0.10.8 while this plugin
  // declares 0.8.2.
  if (isBroadcastJid(msg.chatId)) return false;
  // A group message with no author cannot be attributed to a participant, and the per-sender promise
  // below is the whole reason group support is safe: without it every authorless participant would share
  // ONE flow row, so one contact's answer would be fed to another contact's Typebot session. Skipping is
  // the only safe option — the alternative is silently merging strangers' conversations.
  if (msg.isGroup && !msg.author) return false;
  return true;
}

// Per-conversation session key, scoped by WA session (plugin storage is shared across sessions). In a group
// each sender gets their own flow, so participants don't interleave into one Typebot session.
export function sessionKey(sessionId: string, msg: IncomingMessage): string {
  if (!msg.isGroup) return `${sessionId}:${msg.chatId}`;
  // `author` is guaranteed present here: inScope rejects an authorless group message. senderPhone is NOT
  // a fallback — the host assigns it after the hook chain, so at this point it is always undefined.
  return `${sessionId}:${msg.chatId}:${msg.author}`;
}
