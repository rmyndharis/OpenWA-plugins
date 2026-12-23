import { test } from 'node:test';
import assert from 'node:assert/strict';
import { limitHostCalls, sendWhenFree } from './host-calls.ts';

// Identical copies of this helper in the other plugins are kept in sync by scripts/shared-copies.test.mjs, so
// this is the one place that tests it.
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

test('no more than the limit runs at once, in the order the calls came', async () => {
  const started: number[] = [];
  const finish: Array<() => void> = [];
  const run = limitHostCalls(async (n: number) => {
    started.push(n);
    await new Promise<void>((resolve) => finish.push(resolve));
    return n;
  }, 2);
  const all = [1, 2, 3, 4].map(run);
  await turn();
  assert.deepEqual(started, [1, 2]);
  finish[0]();
  // A call made while a place changes hands waits behind the ones that were there first.
  const late = run(5);
  await turn();
  assert.deepEqual(started, [1, 2, 3]);
  for (let i = 1; i < 5; i++) {
    finish[i]();
    await turn();
  }
  assert.deepEqual(await Promise.all([...all, late]), [1, 2, 3, 4, 5]);
  assert.deepEqual(started, [1, 2, 3, 4, 5]);
});

test('a call that fails frees its place', async () => {
  const run = limitHostCalls(async (ok: boolean) => {
    if (!ok) throw new Error('no');
    return 'yes';
  }, 1);
  await assert.rejects(run(false), /no/);
  assert.equal(await run(true), 'yes');
});

test('a burst of sends stays below the limit of the host', async () => {
  let open = 0;
  let most = 0;
  const results = await Promise.all(
    Array.from({ length: 150 }, () =>
      sendWhenFree(async () => {
        most = Math.max(most, ++open);
        await turn();
        open--;
        return 'sent';
      }),
    ),
  );
  assert.equal(results.filter((r) => r === 'sent').length, 150);
  assert.equal(most, 16);
});

// The texts of OpenWA v0.41.3: plugin-worker-host.ts, worker-capability.ts and plugin-net.ts.
for (const refusal of [
  'capability call rejected: too many concurrent capability calls (limit 32)',
  'capability call rejected: too many unsettled timed-out capability calls (limit 64)',
  'too many concurrent net.fetch calls for plugin after-hours (max 8); retry shortly',
  'too many concurrent plugin net.fetch calls (max 16); retry shortly',
]) {
  test(`a call is made again after "${refusal}"`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    let calls = 0;
    const run = limitHostCalls(async () => {
      if (++calls < 3) throw new Error(refusal);
      return 'done';
    }, 1);
    const result = run();
    for (let i = 0; i < 4; i++) {
      await turn();
      t.mock.timers.tick(250);
    }
    assert.equal(await result, 'done');
    assert.equal(calls, 3);
  });
}

test('any other failure is passed on at once', async () => {
  let calls = 0;
  await assert.rejects(
    sendWhenFree(async () => {
      calls++;
      throw new Error('Timed Out');
    }),
    /Timed Out/,
  );
  assert.equal(calls, 1);
});

test('a host that stays full ends in its own refusal', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const failed = assert.rejects(
    sendWhenFree(async () => {
      throw new Error('capability call rejected: too many concurrent capability calls (limit 32)');
    }),
    /too many concurrent/,
  );
  for (let i = 0; i < 500; i++) {
    await turn();
    t.mock.timers.tick(250);
  }
  await failed;
});
