// What a failed send says about the message. Only the error's text crosses the worker boundary, so the text
// is the signal.
// NOTE: intentionally duplicated per plugin (plugins ship as self-contained zips); keep all copies in
// sync. scripts/shared-copies.test.mjs fails the build when they drift.

// The host's texts for a send that was refused before anything went out. Any other failure may come after the
// message was handed to WhatsApp: a timeout, a dropped connection, an error of the WhatsApp Web page. Matched
// from the start of the text, because a page error can quote words like "not found". Two of the texts can also
// follow a first attempt on whatsapp-web.js, after a recipient that had to be resolved again: "Session is not
// connected." up to OpenWA 0.41.3, and "Message ... not found". That rare case may repeat a message; leaving the
// entries out would count every short disconnect and every deleted quote as sent.
const NOTHING_SENT = new RegExp(
  '^(?:' +
    [
      // the host's own gates: pacing, quiet hours, a plugin's veto, the limits on open calls
      'Sends are paused\\b',
      'Daily send allowance of \\d',
      'Daily allowance of \\d+ new conversation',
      '(?:Message sending (?:temporarily )?|Outbound message )blocked\\b',
      'A message:sending handler (?:left|returned)\\b',
      'capability call rejected: ',
      // no session to send with, or none this plugin may use
      'Plugin \\S+ is not (?:permitted to act on|activated for) session\\b',
      'Session \\S+ (?:has no active engine|is not active|is no longer available)\\b',
      'Session is not connected\\.',
      'WhatsApp Web is reloading its page\\b',
      'The WhatsApp connection closed before the message was sent',
      // the checks before the send
      'WhatsApp did not answer\\b',
      'WhatsApp Web did not answer the \\w+ read in time',
      'WhatsApp could not check the recipient before send\\b',
      'The (?:number check|LID identity query) (?:was rate-limited|could not be answered) by WhatsApp\\b',
      'The connection to WhatsApp closed\\b',
      'WhatsApp rate-limited the send\\b',
      'WhatsApp reports recipient \\S+ is not registered',
      'Recipient \\S+ is not a valid WhatsApp id\\b',
      '\\S+ (?:names no WhatsApp account|is not an id WhatsApp accepts)\\b',
      'Message \\S+ not found\\b',
      // the file of a media message, which the host fetches and reads before the send
      'Destination address is not allowed',
      'url must be an absolute http',
      'Media (?:URL|fetch|response|exceeds)\\b',
      'Base64 media exceeds\\b',
      'The picture could not be read as an image\\b',
      'Image conversion queue is full\\b',
    ].join('|') +
    ')',
);

/**
 * The text of a caught error for a log line, a health message or a rethrow, with the number in every WhatsApp
 * id cut to its last four digits. The host names the chat or the quoted message in many of its errors, and on
 * whatsapp-web.js a message id embeds the chat's phone number.
 */
export function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.replace(/(?:\d+-)?\d+(?=\d{4}(?:[.:]\d+)*@)/g, '***');
}

/** Whether a failed send might nevertheless have gone out, so repeating it could deliver the message twice. */
export function sendOutcomeUnknown(err: unknown): boolean {
  return !NOTHING_SENT.test(err instanceof Error ? err.message : String(err));
}
