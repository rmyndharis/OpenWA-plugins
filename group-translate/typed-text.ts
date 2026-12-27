// NOTE: intentionally duplicated per plugin (plugins ship as self-contained zips); keep every copy in
// sync. scripts/shared-copies.test.mjs fails the build when they drift.

import type { IncomingMessage } from '../types/openwa';

// A base64 JPEG or PNG.
const PICTURE = /^(\/9j\/|iVBORw0KGgo)[\w+/]*=*$/;

/** What the contact wrote. WhatsApp Web gives a document sent without a caption its file name as the text;
 *  on Baileys such a document has none. Up to OpenWA 0.23.3 a document whose download failed comes without
 *  `media`, so there only its ending tells the name of a file. Up to OpenWA 0.42.0 whatsapp-web.js can give the
 *  preview picture of a message it holds no file of as its text. */
export function typedText(msg: Pick<IncomingMessage, 'type' | 'body' | 'media'>): string {
  if (typeof msg.body !== 'string') return '';
  if (msg.type !== 'text' && PICTURE.test(msg.body)) return '';
  if (msg.type !== 'document') return msg.body;
  const isName = msg.media ? msg.body === msg.media.filename : /\.[a-z][a-z0-9]{1,4}$/i.test(msg.body);
  return isName ? '' : msg.body;
}
