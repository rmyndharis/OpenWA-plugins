import { test } from 'node:test';
import assert from 'node:assert/strict';
import { errorText, sendOutcomeUnknown } from './send-outcome.ts';

// The texts below are the literals OpenWA v0.31.0 sends (PAGE_RELOADED_DURING_SEND_MESSAGE in
// wwebjs-messaging.ts, CONNECTION_LOST_DURING_SEND_MESSAGE in baileys-messaging.ts, the capability timeout in
// plugin-worker-host.ts). The identical copies of this helper in the other plugins are kept in sync by
// scripts/shared-copies.test.mjs, so this is the one place that pins its wording.
const PAGE_RELOADED_DURING_SEND =
  'WhatsApp Web reloaded its page while the message was being sent, and it may or may not have been sent. ' +
  'Check the chat before sending it again.';
const CONNECTION_LOST_DURING_SEND =
  'The WhatsApp connection was replaced or stopped while the message was being sent, and it may or may not have ' +
  'been sent. Check the chat before sending it again.';

test('a send cut short by a page reload or a lost connection has an unknown outcome', () => {
  assert.equal(sendOutcomeUnknown(new Error(PAGE_RELOADED_DURING_SEND)), true);
  assert.equal(sendOutcomeUnknown(new Error(CONNECTION_LOST_DURING_SEND)), true);
  assert.equal(sendOutcomeUnknown(PAGE_RELOADED_DURING_SEND), true);
});

test("a send verb that timed out on the host may still land", () => {
  assert.equal(sendOutcomeUnknown(new Error("capability 'messages.reply' timed out after 120000ms")), true);
});

test('any other failure may come after the message was handed to WhatsApp', () => {
  const unclear = [
    'the engine returned no message for this send, so it may not have been delivered',
    'WhatsApp Web rejected the operation: Error: Chat not found (build 2.3)',
    'WhatsApp could not resolve the recipient 628111@c.us. Either the number is not on WhatsApp, or this session cannot reach it.',
    "Runtime.callFunctionOn timed out. Increase the 'protocolTimeout' setting",
    'Protocol error (Runtime.callFunctionOn): Target closed',
    'WhatsApp timed out a query the send depends on (code 408)',
    'Timed Out',
    'write EPIPE',
    'webhook dispatch timed out after 5000ms',
  ];
  for (const text of unclear) assert.equal(sendOutcomeUnknown(new Error(text)), true, text);
});

// The host's own texts, read from OpenWA v0.42.1: send-pacing.service.ts, sending-gate.ts, plugin-worker-host.ts,
// plugin-capability-context.ts, message-send.service.ts, session-write-scope.ts, load-remote-media.ts, media-url.ts,
// media-cap.util.ts and the checks each engine adapter runs before a send.
test('a refusal that sent nothing is safe to repeat', () => {
  const refusals = [
    'Sends are paused during quiet hours (22:00-7:00 Asia/Jakarta)',
    'Sends are paused after a run of consecutive send failures',
    'Daily send allowance of 50 reached for a session 3 day(s) old',
    'Daily allowance of 10 new conversation(s) reached for a session 3 day(s) old',
    'Message sending blocked by plugin',
    'Message sending temporarily blocked: a plugin hook did not answer',
    'Outbound message blocked: plugin hook payload exceeds maximum nesting depth',
    'A message:sending handler left the send without its text',
    'A message:sending handler returned a payload without a usable `input`; the send was refused rather than sent unmoderated',
    'capability call rejected: too many concurrent capability calls (limit 32)',
    'capability call rejected: too many unanswered capability calls (limit 64) before the hook handler that made this messages.reply call returned',
    'Plugin after-hours is not activated for session s1',
    'Session s1 has no active engine (unknown or not started)',
    // Stopped or deleted while the send waited for its turn.
    "Session 's1' is not active. Start the session first.",
    "Session 's1' is no longer available",
    'Session is not connected. The WhatsApp client is not ready.',
    // The reload refusal of a request that sent nothing tells the client to ask again.
    'WhatsApp Web is reloading its page and the session is re-injecting. Retry every few seconds: this can last a few minutes.',
    'WhatsApp Web did not answer the replyToMessage read in time',
    'WhatsApp did not answer the recipient lookup in time',
    'The WhatsApp connection closed before the message was sent',
    'WhatsApp could not check the recipient before send',
    'WhatsApp rate-limited the send (code 429)',
    'WhatsApp reports recipient 628111@c.us is not registered',
    'Message 3EB0A1 not found',
    'Message 3EB0A1 not found in chat 628111@c.us',
    'The number check was rate-limited by WhatsApp (code 429)',
    'The LID identity query could not be answered by WhatsApp (code 500)',
    'The connection to WhatsApp closed (code 428) before it answered',
    'Recipient 628111 is not a valid WhatsApp id',
    '0811@c.us names no WhatsApp account: write the number starting with its country code',
    '+62811@c.us is not an id WhatsApp accepts',
    'Destination address is not allowed',
    'url must be an absolute http(s) URL',
    'Media URL must not contain credentials (userinfo)',
    'Media URL redirect refused (more than 5 redirects, a redirect from https to http, or a redirect to a URL with credentials)',
    'Media fetch failed with status 404',
    'Media fetch timed out after 30000 ms',
    'Media fetch through the session proxy failed',
    'Media response has no body',
    'Media exceeds the 52428800-byte limit',
    'Base64 media exceeds the maximum allowed size of 52428800 bytes',
    'The picture could not be read as an image (SVG is not accepted): unsupported image format',
    'Image conversion queue is full; retry shortly',
  ];
  for (const text of refusals) assert.equal(sendOutcomeUnknown(new Error(text)), false, text);
});

test('an error text keeps no phone number', () => {
  const cases = [
    ['WhatsApp could not resolve the recipient 628990000002@c.us.', 'WhatsApp could not resolve the recipient ***0002@c.us.'],
    [
      'Message false_628990000002@c.us_3EB0AAAA not found in chat 628990000002@c.us',
      'Message false_***0002@c.us_3EB0AAAA not found in chat ***0002@c.us',
    ],
    ['Group 628990000002-1612345678@g.us not found', 'Group ***5678@g.us not found'],
    ['no session for 628990000002:12@s.whatsapp.net', 'no session for ***0002:12@s.whatsapp.net'],
    ['connect ECONNREFUSED 10.0.0.12:443', 'connect ECONNREFUSED 10.0.0.12:443'],
  ];
  for (const [text, masked] of cases) assert.equal(errorText(new Error(text)), masked);
  assert.equal(errorText('Timed Out'), 'Timed Out');
});
