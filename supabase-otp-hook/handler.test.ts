import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WebhookRequest } from '../types/openwa';
import { handleSendSms, readConfig, phoneToChatId, composeMessage } from './handler.ts';

interface SentCall {
  sessionId: string;
  chatId: string;
  text: string;
}

interface LogEntry {
  message: string;
  meta?: Record<string, unknown>;
}

interface MakeDepsOptions {
  fallbackSessionId?: string;
  messageTemplate?: string;
  appName?: string;
  debug?: boolean;
}

function makeDeps(over: MakeDepsOptions = {}) {
  const sent: SentCall[] = [];
  const logs: LogEntry[] = [];
  const messages = {
    sendText: async (sessionId: string, chatId: string, text: string) => {
      sent.push({ sessionId, chatId, text });
      return { messageId: 'm1', timestamp: 1_700_000_000 };
    },
  };
  const config = readConfig({
    appName: over.appName ?? 'Acme',
    messageTemplate: over.messageTemplate,
    fallbackSessionId: over.fallbackSessionId,
    debug: over.debug,
  });
  return {
    sent,
    logs,
    deps: {
      config,
      messages,
      log: (message: string, meta?: Record<string, unknown>) => logs.push({ message, meta }),
    },
  };
}

interface ReqOptions {
  sessionId?: string;
}

function makeReq(body: unknown, opts: ReqOptions = {}): WebhookRequest {
  const rawBody = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    instanceId: 'inst',
    sessionId: opts.sessionId,
    method: 'POST',
    headers: {},
    query: {},
    body: rawBody,
    rawBody,
    verified: true,
    deliveryId: 'd1',
  };
}

// ── success paths ────────────────────────────────────────────────────────────

test('happy path: sends the OTP to the bound session', async () => {
  const { sent, deps } = makeDeps();
  await handleSendSms(deps, makeReq({ user: { phone: '+15551234567' }, sms: { otp: '123456' } }, { sessionId: 'sess-1' }));
  assert.deepEqual(sent, [{ sessionId: 'sess-1', chatId: '15551234567@c.us', text: 'Acme | Your verification code is 123456' }]);
});

test('a delivery the host could not verify sends nothing', async () => {
  // Signed routes never verify a query string, so an empty-bodied request with one reaches the handler
  // with `verified: false`. The body here parses on purpose: the guard must not rely on parsing failing.
  const { sent, logs, deps } = makeDeps();
  const req = { ...makeReq({ user: { phone: '+15551234567' }, sms: { otp: '123456' } }, { sessionId: 'sess-1' }), verified: false };
  await handleSendSms(deps, req);
  assert.deepEqual(sent, []);
  assert.ok(logs.some((l) => /unverified/.test(l.message)), JSON.stringify(logs));
});

test('falls back to fallbackSessionId when the instance is not bound', async () => {
  const { sent, deps } = makeDeps({ fallbackSessionId: 'fallback-sess' });
  await handleSendSms(deps, makeReq({ user: { phone: '+447911123456' }, sms: { otp: '998877' } }));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].sessionId, 'fallback-sess');
  assert.equal(sent[0].chatId, '447911123456@c.us');
});

test('a wildcard scope is not a session id, so fallbackSessionId is used', async () => {
  // An ingress instance left unscoped stores the host's wildcard '*' and hands it over as
  // req.sessionId. Passing it through sent every OTP to a session that cannot exist, and since `??`
  // only falls through on nullish it also skipped the fallback the operator configured for this case.
  const { sent, deps } = makeDeps({ fallbackSessionId: 'fallback-sess' });
  await handleSendSms(deps, makeReq({ user: { phone: '+447911123456' }, sms: { otp: '112233' } }, { sessionId: '*' }));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].sessionId, 'fallback-sess');
});

test('a wildcard scope with no fallback sends nothing and reports it as unhealthy', async () => {
  // Dropping the OTP must stay LOUD. healthCheck is the only surface the dashboard renders for a lost
  // send, so a misconfiguration that loses every delivery must not look like a healthy plugin.
  const results: Array<string | null> = [];
  const { sent, logs, deps } = makeDeps();
  await handleSendSms(
    { ...deps, onSendResult: (e: string | null) => void results.push(e) },
    makeReq({ user: { phone: '+447911123456' }, sms: { otp: '112233' } }, { sessionId: '*' }),
  );
  assert.deepEqual(sent, []);
  assert.ok(logs.some((l) => /no session to send from/.test(l.message)), JSON.stringify(logs));
  assert.equal(results.length, 1, 'the drop must reach the health surface');
  assert.match(String(results[0]), /fallbackSessionId/);
});

test('an empty messageTemplate is refused at config time, not by a failed send', async () => {
  // '' is not nullish, so it survived `?? default`, composed to an empty message, and the host's
  // capability router refuses a zero-length text: every OTP dead-lettered with no config error.
  assert.throws(
    () => readConfig({ appName: 'Acme', messageTemplate: '   ' }),
    /messageTemplate must not be empty/,
  );
  assert.throws(
    () => readConfig({ appName: 'Acme', messageTemplate: '{appName} verification code' }),
    /needs at least \{otp\}/,
  );
  assert.doesNotThrow(() => readConfig({ appName: 'Acme' }));
});

test('prefers req.sessionId over fallbackSessionId', async () => {
  const { sent, deps } = makeDeps({ fallbackSessionId: 'fallback-sess' });
  await handleSendSms(deps, makeReq({ user: { phone: '+15559876543' }, sms: { otp: '000000' } }, { sessionId: 'bound-sess' }));
  assert.equal(sent[0].sessionId, 'bound-sess');
  assert.equal(sent[0].chatId, '15559876543@c.us');
});

// ── chat id derivation ───────────────────────────────────────────────────────
// There is no canonicalChatId round-trip any more. It could never change anything: phoneToChatId always
// produces `<digits>@c.us`, and the host's resolver returns a user-kind jid unchanged — the old tests
// only "passed" because their fake returned a `@lid` id the real host would never return for that input.

test('the OTP is addressed to the phone-derived JID, with no engine round-trip', async () => {
  const { sent, deps } = makeDeps();
  await handleSendSms(
    deps,
    makeReq({ user: { phone: '+15551234567' }, sms: { otp: '123456' } }, { sessionId: 'sess-1' }),
  );
  assert.equal(sent[0].chatId, '15551234567@c.us');
  assert.equal(sent[0].sessionId, 'sess-1');
});

// ── validation / no-send paths (return → no retry) ───────────────────────────
// Signature verification and the session-liveness check are host-side; these cover the payload-level
// permanent failures the handler itself rejects (by returning, so the host does not retry/DLQ them).

test('a delivery without a phone or a code sends nothing and is reported for healthCheck', async () => {
  for (const [body, reason] of [
    [{ user: {}, sms: { otp: '123456' } }, 'Supabase sent no phone number'],
    [{ user: { phone: '+15551234567' }, sms: {} }, 'Supabase sent no code'],
  ] as const) {
    const { sent, deps } = makeDeps({ fallbackSessionId: 's' });
    const reported: (string | null)[] = [];
    await handleSendSms({ ...deps, onSendResult: e => void reported.push(e) }, makeReq(body));
    assert.equal(sent.length, 0);
    assert.deepEqual(reported, [reason]);
  }
});

test('the code goes to the number Supabase means, which is not always the number on file', async () => {
  const OLD = '15550000001';
  const NEW = '15550000002';
  const recipient = async (body: { user: object; sms: object }) => {
    const { sent, deps } = makeDeps({ fallbackSessionId: 's' });
    await handleSendSms(deps, makeReq({ ...body, sms: { otp: '123456', ...body.sms } }));
    return sent.map(s => s.chatId);
  };

  // Supabase Auth v2.180.0 and later name the recipient in sms.phone.
  assert.deepEqual(await recipient({ user: { phone: OLD, new_phone: NEW }, sms: { phone: NEW } }), [`${NEW}@c.us`], 'phone change');
  assert.deepEqual(await recipient({ user: { phone: OLD }, sms: { phone: NEW, sms_type: 'mfa' } }), [`${NEW}@c.us`], 'MFA on a second number');
  assert.deepEqual(
    await recipient({ user: { phone: OLD, new_phone: NEW }, sms: { phone: OLD } }),
    [`${OLD}@c.us`],
    'sign-in after an abandoned phone change',
  );
  // Older versions name only the user.
  assert.deepEqual(await recipient({ user: { phone: '', new_phone: NEW }, sms: {} }), [`${NEW}@c.us`], 'first phone of an e-mail user');
  assert.deepEqual(await recipient({ user: { phone: OLD, new_phone: NEW }, sms: {} }), [`${OLD}@c.us`], 'new_phone never wins over phone');
  assert.deepEqual(
    await recipient({ user: { phone: '', new_phone: NEW }, sms: { sms_type: 'mfa' } }),
    [],
    'an MFA code is never sent to a number that is not confirmed',
  );
});

test('does not send on a malformed JSON body', async () => {
  const { sent, deps } = makeDeps({ fallbackSessionId: 's' });
  await handleSendSms(deps, makeReq('not json{'));
  assert.equal(sent.length, 0);
});

test('does not send when no session is available', async () => {
  const { sent, deps } = makeDeps();
  await handleSendSms(deps, makeReq({ user: { phone: '+15551234567' }, sms: { otp: '123456' } }));
  assert.equal(sent.length, 0);
});

// ── send behavior ────────────────────────────────────────────────────────────

test('a send that fails immediately fails the delivery, so the host retries it', async () => {
  // Supabase was acked 204 before this handler ran and never retries such a delivery itself, so
  // backgrounding an instant rejection lost the OTP outright with one warn line to show for it. The
  // capability layer rejects instantly when the plugin is not activated for the session, when the
  // session has no live engine, and at the concurrent-capability limit. Throwing hands the delivery
  // back to the host, which retries it with backoff and dead-letters it for redrive.
  const { logs, deps } = makeDeps({ fallbackSessionId: 's' });
  const down = 'Session is not connected. The WhatsApp client is not ready.';
  const messages = { sendText: async () => { throw new Error(down); } };
  const reported: (string | null)[] = [];
  await assert.rejects(
    handleSendSms(
      { ...deps, messages, onSendResult: e => void reported.push(e) },
      makeReq({ user: { phone: '+15551234567' }, sms: { otp: '123456' } }),
    ),
    { message: `supabase-otp-hook: WhatsApp send failed: ${down}` },
  );
  assert.ok(logs.some(l => l.message.includes('sendText failed') && l.meta?.error === down));
  assert.deepEqual(reported, [down], 'the outcome is reported for healthCheck');
});

test('a send that fails once the typing pause is over still fails the delivery', async (t) => {
  // The host shows typing for about 2 to 2.6 s before the default template goes out, so what WhatsApp makes of
  // the message comes after that. No failFastMs here: the window under test is the real one.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { deps } = makeDeps({ fallbackSessionId: 's' });
  const closed = 'The WhatsApp connection closed before the message was sent';
  const messages = {
    sendText: () => new Promise<never>((_resolve, reject) => { setTimeout(() => reject(new Error(closed)), 2_600); }),
  };
  const reported: (string | null)[] = [];
  const delivery = handleSendSms(
    { ...deps, messages, onSendResult: e => void reported.push(e) },
    makeReq({ user: { phone: '+15551234567' }, sms: { otp: '123456' } }),
  );
  t.mock.timers.tick(2_600);
  await assert.rejects(delivery, { message: `supabase-otp-hook: WhatsApp send failed: ${closed}` });
  assert.deepEqual(reported, [closed]);
});

test('the number is cut to its last four digits in the log, the health text and the error the host stores', async () => {
  const { logs, deps } = makeDeps({ fallbackSessionId: 's' });
  const messages = {
    sendText: async () => { throw new Error('WhatsApp reports recipient 15551234567@s.whatsapp.net is not registered'); },
  };
  const reported: (string | null)[] = [];
  let thrown = '';
  await handleSendSms(
    { ...deps, messages, onSendResult: e => void reported.push(e) },
    makeReq({ user: { phone: '+15551234567' }, sms: { otp: '123456' } }),
  ).catch((e: Error) => { thrown = e.message; });
  assert.match(thrown, /recipient \*\*\*4567@s\.whatsapp\.net is not registered/);
  assert.match(String(reported[0]), /recipient \*\*\*4567@/);
  assert.ok(!JSON.stringify([logs, reported, thrown]).includes('15551234567'));
});

test('a send that is merely slow is left running and does not fail the delivery', async () => {
  // The opposite failure mode, and the reason the send is not simply awaited: the worker dispatch is
  // bounded to 5 s, and an overrun reaches the host as a failed delivery, which retries the job and
  // sends the contact a DUPLICATE OTP.
  const lateEnd = async (text: string) => {
    const { logs, deps } = makeDeps({ fallbackSessionId: 's' });
    let settle: (() => void) | undefined;
    const messages = { sendText: () => new Promise<never>((_res, _rej) => { settle = () => _rej(new Error(text)); }) as never };
    const reported: (string | null)[] = [];
    // failFastMs shortened so the test does not wait the real window.
    await handleSendSms(
      { ...deps, messages, failFastMs: 5, onSendResult: e => void reported.push(e) },
      makeReq({ user: { phone: '+15551234567' }, sms: { otp: '123456' } }),
    );
    assert.deepEqual(reported, [], 'nothing is known yet when the handler returns');
    settle?.();
    await new Promise<void>(resolve => setImmediate(resolve));
    return { reported, logged: logs.map(l => l.message) };
  };

  // The send outliving the handler still reports, which is what healthCheck surfaces.
  for (const lost of [
    'The WhatsApp connection closed before the message was sent',
    'The WhatsApp connection was replaced or stopped while the message was being sent, and it may or may not have been sent.',
    'Evaluation failed: TypeError: Cannot read properties of undefined',
  ]) assert.deepEqual((await lateEnd(lost)).reported, [lost]);

  // The host ends the call when the delivery's budget is spent, while the message goes on to WhatsApp and
  // usually arrives: no lost code to report.
  for (const text of ['webhook dispatch timed out after 5000ms', "capability 'messages.sendText' timed out after 120000ms"]) {
    const budget = await lateEnd(text);
    assert.deepEqual(budget.reported, []);
    assert.deepEqual(budget.logged, ['supabase-otp-hook: no result for a slow send; the code may have arrived']);
  }
});

// ── debug logging ────────────────────────────────────────────────────────────

test('debug mode logs the inbound delivery and send details without skipping the send', async () => {
  const { sent, logs, deps } = makeDeps({ fallbackSessionId: 's', debug: true });
  await handleSendSms(deps, makeReq({ user: { phone: '+15551234567' }, sms: { otp: '123456' } }, { sessionId: 'bound-sess' }));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].sessionId, 'bound-sess');
  assert.ok(logs.some(l => l.message.includes('inbound delivery')));
  assert.ok(logs.some(l => l.message.includes('sending OTP')));
});

test('debug mode never writes the OTP or the destination number into a log', async () => {
  // Debug is switched on precisely when a delivery is misbehaving, so its output is what gets pasted
  // into a support thread or shipped to a log collector. A verification code is a live credential and
  // the number beside it names its owner; neither belongs in a line written for diagnostics.
  const { logs, deps } = makeDeps({ fallbackSessionId: 's', debug: true });
  await handleSendSms(deps, makeReq({ user: { phone: '+15551234567' }, sms: { otp: '481932' } }, { sessionId: 'sess' }));

  const written = JSON.stringify(logs);
  assert.ok(!written.includes('481932'), `the OTP reached a log: ${written}`);
  assert.ok(!written.includes('15551234567'), `the phone number reached a log: ${written}`);
  // The diagnostic value has to survive: an operator still needs to see that a send was attempted.
  assert.ok(logs.some((l) => l.message.includes('sending OTP')));
});

// ── pure helpers ────────────────────────────────────────────────────────────

test('phoneToChatId strips non-digits and appends @c.us', () => {
  assert.equal(phoneToChatId('+1 (*************'), '1@c.us');
  assert.equal(phoneToChatId('+15551234567'), '15551234567@c.us');
  assert.equal(phoneToChatId('+447911123456'), '447911123456@c.us');
  // Supabase Auth strips the leading + before it calls the hook, so bare digits are the shape
  // production actually sends; every other fixture in this file uses the + form.
  assert.equal(phoneToChatId('15555550100'), '15555550100@c.us');
  assert.equal(phoneToChatId('no digits'), undefined);
  assert.equal(phoneToChatId(123 as unknown as string), undefined);
});

test('composeMessage substitutes {appName} and {otp}', () => {
  assert.equal(composeMessage('{appName} | Your code is {otp}', '123456', 'Acme'), 'Acme | Your code is 123456');
  assert.equal(composeMessage('no placeholder', '123456', 'Acme'), 'no placeholder');
});

// ── config parsing ───────────────────────────────────────────────────────────

test('readConfig validates appName, applies defaults, and reads booleans/strings', () => {
  assert.throws(() => readConfig({}), /appName is required/);

  const defaults = readConfig({ appName: 'Acme' });
  assert.equal(defaults.messageTemplate, '{appName} | Your verification code is {otp}');
  assert.equal(defaults.debug, false);
  assert.equal(defaults.fallbackSessionId, undefined);

  const full = readConfig({ appName: 'Acme', debug: true, fallbackSessionId: '  f-sess  ' });
  assert.equal(full.debug, true);
  assert.equal(full.fallbackSessionId, 'f-sess');
  assert.equal(readConfig({ appName: 'Acme', fallbackSessionId: '   ' }).fallbackSessionId, undefined);
  assert.equal(readConfig({ appName: 'Acme', fallbackSessionId: '*' }).fallbackSessionId, undefined);
  assert.equal(readConfig({ appName: 'Acme', debug: 'true' }).debug, true);
  assert.equal(readConfig({ appName: 'Acme', debug: false }).debug, false);
});
