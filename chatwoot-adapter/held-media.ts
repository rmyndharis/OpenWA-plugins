// Keeps the files of the messages in progress within the memory of the worker.
// NOTE: intentionally duplicated per plugin (plugins ship as self-contained zips); keep both copies in
// sync. scripts/shared-copies.test.mjs fails the build when they drift.
import type { IncomingMessage } from '../types/openwa';

// The host ends a plugin whose heap passes 256 MB, and nothing starts it again but an operator. One inbound file is
// up to 67 MB as base64, and a few of them wait in the queue of a chat or behind a slow backend.
const MAX_HELD = 100 * 1024 * 1024;
let held = 0;

/**
 * Runs `work` on a message and counts its file until `work` ends. A file that finds no room beside the ones held
 * already is taken out, and the message then reads like one whose download the host left out. The caller must not
 * keep `msg` itself, or its file stays in memory.
 */
export function withHeldMedia<M extends Pick<IncomingMessage, 'media'>, T>(msg: M, work: (msg: M) => Promise<T>): Promise<T> {
  const size = msg.media?.data?.length ?? 0;
  if (size > 0 && held > 0 && held + size > MAX_HELD) {
    return work({ ...msg, media: { ...msg.media, data: undefined, omitted: true } });
  }
  held += size;
  return work(msg).finally(() => {
    held -= size;
  });
}
