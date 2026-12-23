import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from '../types/openwa';
import { withHeldMedia } from './held-media.ts';

// Identical copies of this helper in the other plugins are kept in sync by scripts/shared-copies.test.mjs, so
// this is the one place that tests it.
const MIB = 1024 * 1024;
const file = (mib: number) =>
  ({ id: 'm', media: { mimetype: 'video/mp4', filename: 'v.mp4', data: { length: mib * MIB } as unknown as string } }) as IncomingMessage;

test('files past the bound are taken out of the message until earlier work ends', async () => {
  const seen: Array<boolean | undefined> = [];
  const finish: Array<() => void> = [];
  const work = (m: IncomingMessage) => {
    seen.push(m.media?.omitted);
    return new Promise<string>((resolve) => finish.push(() => resolve(m.media?.mimetype ?? '')));
  };
  const first = withHeldMedia(file(60), work);
  const second = withHeldMedia(file(60), work); // 120 MiB together: no room
  const third = withHeldMedia(file(30), work); // 90 MiB: fits
  assert.deepEqual(seen, [undefined, true, undefined]);
  finish.forEach((end) => end());
  assert.deepEqual(await Promise.all([first, second, third]), ['video/mp4', 'video/mp4', 'video/mp4']);
  void withHeldMedia(file(60), work);
  assert.equal(seen[3], undefined, 'the memory of the finished ones is free again');
  finish[3]();
});

test('one file is always taken, a message without a file always passes, and failed work frees its memory', async () => {
  const big = await withHeldMedia(file(150), async (m) => m.media?.omitted);
  assert.equal(big, undefined);
  await assert.rejects(withHeldMedia(file(90), async () => Promise.reject(new Error('backend down'))), /backend down/);
  let end = () => {};
  const open = withHeldMedia(file(150), () => new Promise<void>((resolve) => { end = resolve; }));
  const text = { id: 't', body: 'hi' } as IncomingMessage;
  assert.equal(await withHeldMedia(text, async (m) => m), text);
  end();
  await open;
});
