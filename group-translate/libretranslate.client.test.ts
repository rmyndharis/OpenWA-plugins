import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PluginNetCapability, PluginNetResponse } from '../types/openwa';
import { LibreTranslateClient } from './libretranslate.client.ts';

function res(partial: { ok?: boolean; status?: number; body?: unknown }): PluginNetResponse {
  return {
    ok: partial.ok ?? true,
    status: partial.status ?? 200,
    statusText: '',
    headers: {},
    // The sandbox runtime returns the response body as a string and provides NO .json() (functions
    // can't cross the worker structuredClone boundary). The client must JSON.parse(res.body).
    body: partial.body === undefined ? '{}' : JSON.stringify(partial.body),
  };
}

/** A programmable fake of ctx.net: each call shifts the next queued handler. */
function fakeNet(handlers: Array<(url: string) => Promise<PluginNetResponse>>) {
  const calls: string[] = [];
  const net: PluginNetCapability = {
    fetch: async (url: string) => {
      calls.push(url);
      const h = handlers.shift();
      if (!h) throw new Error('no more handlers');
      return h(url);
    },
  };
  return { net, calls };
}

test('translate posts and returns translatedText on success', async () => {
  const { net, calls } = fakeNet([async () => res({ body: { translatedText: 'hola' } })]);
  const c = new LibreTranslateClient({ url: 'http://lt:7001/', timeoutMs: 4000, net });
  assert.equal(await c.translate('hi', 'en', 'es'), 'hola');
  assert.equal(calls[0], 'http://lt:7001/translate'); // trailing slash trimmed
});

test('translate throws when the response lacks a translatedText string', async () => {
  const { net } = fakeNet([async () => res({ body: {} })]); // partial/empty body
  const c = new LibreTranslateClient({ url: 'http://lt:7001', timeoutMs: 4000, net });
  await assert.rejects(c.translate('hi', 'en', 'es'), /translatedText/);
});

test('detect returns the top result', async () => {
  const { net } = fakeNet([async () => res({ body: [{ language: 'en', confidence: 0.9 }] })]);
  const c = new LibreTranslateClient({ url: 'http://lt:7001', timeoutMs: 4000, net });
  assert.deepEqual(await c.detect('hello'), { lang: 'en', confidence: 0.9 });
});

test('detect passes on a confidence of 0, and invents none when the backend sends none', async () => {
  const { net } = fakeNet([
    async () => res({ body: [{ language: 'en', confidence: 0 }] }),
    async () => res({ body: [{ language: 'es' }] }),
  ]);
  const c = new LibreTranslateClient({ url: 'http://lt:7001', timeoutMs: 4000, net });
  assert.deepEqual(await c.detect('10:30'), { lang: 'en', confidence: 0 });
  assert.deepEqual(await c.detect('hola'), { lang: 'es' });
});

test('a non-ok status throws with the HTTP status', async () => {
  const { net } = fakeNet([async () => res({ ok: false, status: 502 })]);
  const c = new LibreTranslateClient({ url: 'http://lt:7001', timeoutMs: 4000, net });
  await assert.rejects(c.translate('hi', 'en', 'es'), /HTTP 502/);
});

test('opens the circuit after the failure threshold and short-circuits the next call', async () => {
  const fail = async () => { throw new Error('boom'); };
  const { net, calls } = fakeNet([fail, fail]);
  const c = new LibreTranslateClient({ url: 'http://lt:7001', timeoutMs: 4000, net, failureThreshold: 2 });
  await assert.rejects(c.translate('a', 'en', 'es'), /boom/);
  await assert.rejects(c.translate('b', 'en', 'es'), /boom/);
  assert.equal(await c.isHealthy(), false);
  // circuit now open → next call throws WITHOUT hitting the network
  await assert.rejects(c.translate('c', 'en', 'es'), /circuit open/);
  assert.equal(calls.length, 2); // the 3rd call never reached fetch
});

test('a success resets the consecutive-failure counter', async () => {
  const fail = async () => { throw new Error('boom'); };
  const ok = async () => res({ body: { translatedText: 'x' } });
  const { net } = fakeNet([fail, ok, fail, ok]);
  const c = new LibreTranslateClient({ url: 'http://lt:7001', timeoutMs: 4000, net, failureThreshold: 2 });
  await assert.rejects(c.translate('a', 'en', 'es'));
  await c.translate('b', 'en', 'es');
  await assert.rejects(c.translate('c', 'en', 'es'));
  assert.equal(await c.translate('d', 'en', 'es'), 'x', 'two failures, but not in a row');
});

test('isHealthy asks the backend, before any message and after the circuit has closed again', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const denied = async () => res({ ok: false, status: 403, body: { error: 'Invalid API key' } });
  const { net, calls } = fakeNet([denied, async () => res({ body: [{ language: 'en', confidence: 90 }] })]);
  const c = new LibreTranslateClient({
    url: 'http://lt:7001', timeoutMs: 4000, net, failureThreshold: 1, cooldownMs: 30_000,
  });
  assert.equal(await c.isHealthy(), false);
  t.mock.timers.tick(30_000);
  assert.equal(await c.isHealthy(), true);
  assert.deepEqual(calls, ['http://lt:7001/detect', 'http://lt:7001/detect']);
});

// The host's own words for its two limits on open fetches, and for the one on open calls of any kind.
const HOST_REFUSALS = [
  'too many concurrent net.fetch calls for plugin group-translate (max 8); retry shortly',
  'too many concurrent plugin net.fetch calls (max 16); retry shortly',
  'capability call rejected: too many concurrent capability calls (limit 32)',
];
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test('a call the host refuses for its own limits is made again, and says nothing about the backend', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const refuse = HOST_REFUSALS.map((text) => async () => { throw new Error(text); });
  const { net, calls } = fakeNet([...refuse, async () => res({ body: { translatedText: 'hola' } })]);
  const c = new LibreTranslateClient({ url: 'http://lt:7001', timeoutMs: 4000, net, failureThreshold: 1 });
  const translated = c.translate('hi', 'en', 'es');
  for (const _ of refuse) {
    await settle();
    t.mock.timers.tick(250);
  }
  assert.equal(await translated, 'hola');
  assert.equal(calls.length, 4);
});

/** A host that answers when told to, and refuses the ninth fetch of the plugin while eight are open. */
function limitedHost() {
  const open: Array<(outcome: PluginNetResponse | Error) => void> = [];
  let calls = 0;
  const net: PluginNetCapability = {
    fetch: (_url: string) => {
      if (open.length >= 8) return Promise.reject(new Error(HOST_REFUSALS[0]));
      calls++;
      return new Promise((resolve, reject) =>
        open.push((outcome) => (outcome instanceof Error ? reject(outcome) : resolve(outcome))),
      );
    },
  };
  const answer = async (outcome: PluginNetResponse | Error) => {
    while (open.length > 0) {
      open.splice(0).forEach((done) => done(outcome));
      await settle();
    }
  };
  return { net, answer, open, calls: () => calls };
}

test('more calls than the host allows at once all get through, whichever session they are for', async () => {
  const host = limitedHost();
  const clients = ['http://lt-a:7001', 'http://lt-b:7001'].map(
    (url) => new LibreTranslateClient({ url, timeoutMs: 4000, net: host.net }),
  );
  const all = Promise.all(Array.from({ length: 24 }, (_, i) => clients[i % 2].translate(`text ${i}`, 'en', 'es')));
  await settle();
  await host.answer(res({ body: { translatedText: 'hola' } }));
  assert.equal((await all).length, 24);
});

test('a command gets its list of languages while translations fill their share of the calls', async () => {
  const host = limitedHost();
  const c = new LibreTranslateClient({ url: 'http://lt:7001', timeoutMs: 4000, net: host.net });
  const translations = Array.from({ length: 12 }, () => c.translate('hi', 'en', 'es'));
  await settle();
  const languages = c.languages();
  await settle();
  host.open.pop()!(res({ body: [{ code: 'en' }] }));
  assert.deepEqual(await languages, ['en']);
  await host.answer(res({ body: { translatedText: 'hola' } }));
  await Promise.all(translations);
});

test('calls that were waiting when the circuit opened are not sent', async () => {
  const host = limitedHost();
  const c = new LibreTranslateClient({ url: 'http://lt:7001', timeoutMs: 4000, net: host.net, failureThreshold: 2 });
  const all = Promise.allSettled(Array.from({ length: 12 }, () => c.translate('hi', 'en', 'es')));
  await settle();
  await host.answer(new Error('connect ECONNREFUSED'));
  const reasons = (await all).map((r) => (r as PromiseRejectedResult).reason.message);
  assert.equal(host.calls(), 6);
  assert.equal(reasons.filter((r) => r === 'LibreTranslate circuit open').length, 6);
});

test('a host fetch refusal is rethrown without the URL credentials it quotes', async () => {
  // The host names the full request URL when it refuses a fetch, and a credentialed
  // `libretranslateUrl` is dropped from the config-derived allowlist, so that refusal fires on EVERY
  // message. The coordinator logs the rejection reason verbatim, so an unredacted rethrow wrote the
  // operator's password into the host log once per message.
  const { net } = fakeNet([
    async () => {
      throw new Error(
        'Plugin group-translate may not fetch https://admin:s3cr3t@lt.example.com/translate ' +
          '- add its host to net.allow or net.allowConfigHosts',
      );
    },
  ]);
  const client = new LibreTranslateClient({ url: 'https://admin:s3cr3t@lt.example.com', timeoutMs: 1000, net });
  const err = await client.translate('hi', 'en', 'es').then(
    () => null,
    (e: unknown) => e as Error,
  );
  assert.ok(err, 'the call must still fail');
  assert.ok(!/s3cr3t/.test(err.message), `password leaked: ${err.message}`);
  assert.ok(!/admin:/.test(err.message), `userinfo leaked: ${err.message}`);
  // Still diagnosable: the host, the reason and the remedy survive.
  assert.match(err.message, /lt\.example\.com/);
  assert.match(err.message, /net\.allow/);
});

test('a password containing @ is redacted whole, not just up to its first @', async () => {
  // `@` in a password is common and legal. Stopping the match at the first one republished the tail:
  // `admin:p@ssw0rd@host` came out as `***:***@ssw0rd@host`, still carrying most of the secret.
  const { net } = fakeNet([
    async () => {
      throw new Error('Plugin group-translate may not fetch https://admin:p@ssw0rd@lt.example.com/translate - add its host');
    },
  ]);
  const client = new LibreTranslateClient({ url: 'https://admin:p@ssw0rd@lt.example.com', timeoutMs: 1000, net });
  const err = (await client.translate('hi', 'en', 'es').then(() => null, (e: unknown) => e as Error))!;
  assert.ok(!/ssw0rd/.test(err.message), `password tail leaked: ${err.message}`);
  assert.match(err.message, /\/\/\*\*\*:\*\*\*@lt\.example\.com/);
});

test('detect and languages reject malformed non-array payloads and filter invalid entries', async () => {
  const { net: badDetect } = fakeNet([async () => ({ ok: true, status: 200, statusText: 'OK', headers: {}, body: '{"language":"en"}' })]);
  await assert.rejects(
    () => new LibreTranslateClient({ url: 'https://lt.example.com', timeoutMs: 1000, net: badDetect }).detect('hi'),
    /unexpected payload/,
  );
  const { net: mixedLangs } = fakeNet([
    async () => ({ ok: true, status: 200, statusText: 'OK', headers: {}, body: JSON.stringify([{ code: 'en' }, { code: 42 }, null]) }),
  ]);
  assert.deepEqual(
    await new LibreTranslateClient({ url: 'https://lt.example.com', timeoutMs: 1000, net: mixedLangs }).languages(),
    ['en'],
  );
});

test('redacts username-only userinfo and query or fragment tokens in thrown fetch errors', async () => {
  const { net } = fakeNet([
    async () => {
      throw new Error('Plugin group-translate may not fetch https://secret-token@lt.example.com/translate?api_key=abc#frag - denied');
    },
  ]);
  const client = new LibreTranslateClient({ url: 'https://secret-token@lt.example.com', timeoutMs: 1000, net });
  const err = (await client.translate('hi', 'en', 'es').then(() => null, (e: unknown) => e as Error))!;
  assert.ok(!/secret-token/.test(err.message), `token leaked: ${err.message}`);
  assert.ok(!/api_key=abc/.test(err.message), `query secret leaked: ${err.message}`);
  assert.ok(!/#frag/.test(err.message), `fragment leaked: ${err.message}`);
  assert.match(err.message, /\/\/\*\*\*@lt\.example\.com\/translate\?\[redacted\]/);
});
