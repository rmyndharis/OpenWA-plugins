import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PluginNetRequestInit, PluginNetResponse } from '../types/openwa';
import type { TypebotConfig } from './typebot-types.ts';
import { TypebotClient, TypebotHttpError } from './typebot-client.ts';

const cfg: TypebotConfig = { apiHost: 'https://typebot.io', publicId: 'my-bot', respondInGroups: true, sessionTimeoutMinutes: 30, passContactVariables: true };
const ok = (body: unknown): PluginNetResponse => ({ ok: true, status: 200, headers: {}, body: JSON.stringify(body) } as PluginNetResponse);

function recorder(responses: PluginNetResponse[]) {
  const calls: { url: string; init?: PluginNetRequestInit }[] = [];
  let i = 0;
  const fetchFn = async (url: string, init?: PluginNetRequestInit) => {
    calls.push({ url, init });
    return responses[i++];
  };
  return { fetchFn, calls };
}

test('startChat: correct path/body, normalizes a text bubble + choice input', async () => {
  const raw = {
    sessionId: 'SESS',
    messages: [{ id: 'm1', type: 'text', content: { type: 'markdown', markdown: 'Hi' } }],
    input: { id: 'blk', type: 'choice input', items: [{ id: 'i1', content: 'A' }], options: { isMultipleChoice: false } },
  };
  const { fetchFn, calls } = recorder([ok(raw)]);
  const client = new TypebotClient(fetchFn, cfg);
  const resp = await client.startChat({ prefilledVariables: { waName: 'Al' } });

  assert.equal(calls[0].url, 'https://typebot.io/api/v1/typebots/my-bot/startChat');
  const body = JSON.parse(calls[0].init!.body as string);
  assert.equal(body.isStreamEnabled, false);
  assert.equal(body.textBubbleContentFormat, 'markdown');
  assert.deepEqual(body.prefilledVariables, { waName: 'Al' });
  assert.equal(resp.sessionId, 'SESS');
  assert.deepEqual(resp.bubbles, [{ kind: 'text', markdown: 'Hi' }]);
  assert.deepEqual(resp.input, { kind: 'choice', blockId: 'blk', items: [{ id: 'i1', content: 'A', description: undefined, picture: undefined }], multiple: false });
});

test('continueChat: sessionId in the PATH; flow-end when input absent', async () => {
  const { fetchFn, calls } = recorder([ok({ messages: [{ id: 'm', type: 'text', content: { type: 'markdown', markdown: 'Bye' } }] })]);
  const client = new TypebotClient(fetchFn, cfg);
  const resp = await client.continueChat('SESS', 'hello');
  assert.equal(calls[0].url, 'https://typebot.io/api/v1/sessions/SESS/continueChat');
  assert.equal(JSON.parse(calls[0].init!.body as string).message, 'hello');
  assert.equal(resp.input, undefined); // flow ended
});

test('text input normalizes attachment and audio permissions independently', async () => {
  for (const [attachments, audioClip] of [[false, false], [true, false], [false, true], [true, true]]) {
    const { fetchFn } = recorder([ok({
      input: { id: 'blk', type: 'text input', options: { attachments: { isEnabled: attachments }, audioClip: { isEnabled: audioClip } } },
    })]);
    assert.deepEqual((await new TypebotClient(fetchFn, cfg).startChat({})).input, {
      kind: 'text', blockId: 'blk', placeholder: undefined, attachmentsEnabled: attachments, audioClipsEnabled: audioClip,
    });
  }
});

test('only a step that takes a number, a date, a time or a phone number is numeric', async () => {
  for (const [type, numeric] of [
    ['number input', true], ['date input', true], ['time input', true], ['phone number input', true],
    ['email input', undefined], ['url input', undefined], ['text input', undefined],
  ] as const) {
    const { fetchFn } = recorder([ok({ input: { id: 'blk', type } })]);
    const { input } = await new TypebotClient(fetchFn, cfg).startChat({});
    assert.equal(input?.kind === 'text' ? input.numeric : 'no text step', numeric, type);
  }
});

test('an action that pauses the flow says after how long it goes on, ten seconds at most', async () => {
  const pauseAfter = async (action: object, input?: object) => {
    const { fetchFn } = recorder([ok({ messages: [], clientSideActions: [{ type: 'pixel', pixel: {} }, action], input })]);
    return (await new TypebotClient(fetchFn, cfg).continueChat('S')).goOnAfterMs;
  };
  const expectsDedicatedReply = true;
  assert.equal(await pauseAfter({ type: 'wait', wait: { secondsToWaitFor: 2.5 }, expectsDedicatedReply }), 2500);
  assert.equal(await pauseAfter({ type: 'wait', wait: { secondsToWaitFor: 3600 }, expectsDedicatedReply }), 10_000);
  assert.equal(await pauseAfter({ type: 'wait', wait: { secondsToWaitFor: -1 }, expectsDedicatedReply }), 0);
  for (const type of ['setVariable', 'httpRequestToExecute', 'webhookToExecute']) {
    assert.equal(await pauseAfter({ type, [type]: {}, expectsDedicatedReply }), 0, type);
  }
  // Plain waits after the last bubble come on top; one before it has been waited for when the bubble is out.
  const wait = (secondsToWaitFor: number, lastBubbleBlockId?: string, more = {}) => ({ type: 'wait', wait: { secondsToWaitFor }, lastBubbleBlockId, ...more });
  const messages = ['a', 'b'].map(id => ({ id, type: 'text', content: { markdown: id } }));
  const { fetchFn } = recorder([ok({ messages, clientSideActions: [wait(1), wait(2, 'a'), wait(3, 'b'), wait(4, 'b'), wait(5, 'b', { expectsDedicatedReply })] })]);
  assert.equal((await new TypebotClient(fetchFn, cfg).startChat({})).goOnAfterMs, 12_000);
  // A plain wait does not stop the flow, a webhook of somebody else has to come first, and an input is answered.
  assert.equal(await pauseAfter({ type: 'wait', wait: { secondsToWaitFor: 2 } }), undefined);
  assert.equal(await pauseAfter({ type: 'listenForWebhook', room: 'r', token: 't', expectsDedicatedReply }), undefined);
  assert.equal(await pauseAfter({ type: 'wait', wait: { secondsToWaitFor: 2 }, expectsDedicatedReply }, { id: 'b', type: 'text input' }), undefined);
});

test('every request may take the 30 seconds OpenWA allows at most', async () => {
  const file = { mime: 'image/png', filename: 'p.png', data: 'AAAA' };
  const upload = (formData: Record<string, string>) => ok({ presignedUrl: 'https://typebot.io/up', formData, fileUrl: 'https://cdn/p.png' });
  const { fetchFn, calls } = recorder([ok({}), ok({}), upload({}), ok({}), upload({ key: 'k' }), ok({})]);
  const client = new TypebotClient(fetchFn, cfg);
  await client.startChat({});
  await client.continueChat('S', 'hi');
  await client.uploadFile('S', 'b', file);
  await client.uploadFile('S', 'b', file);
  assert.deepEqual(calls.map(c => c.init?.timeoutMs), Array(6).fill(30_000));
});

test('non-ok response throws TypebotHttpError with the status', async () => {
  const { fetchFn } = recorder([{ ok: false, status: 404, headers: {}, body: '{"message":"not found"}' } as PluginNetResponse]);
  const client = new TypebotClient(fetchFn, cfg);
  await assert.rejects(client.continueChat('S', 'x'), (e: unknown) => e instanceof TypebotHttpError && e.status === 404);
});

test('uploadFile: empty formData → PUT raw bytes, returns fileUrl', async () => {
  const { fetchFn, calls } = recorder([
    ok({ presignedUrl: 'https://typebot.io/api/uploads/tok', formData: {}, fileUrl: 'https://cdn/x.png' }),
    { ok: true, status: 200, headers: {}, body: '' } as PluginNetResponse,
  ]);
  const client = new TypebotClient(fetchFn, cfg);
  const url = await client.uploadFile('SESS', 'blk', { mime: 'image/png', filename: 'p.png', data: Buffer.from([1, 2, 3]).toString('base64') });
  assert.equal(url, 'https://cdn/x.png');
  assert.equal(calls[0].url, 'https://typebot.io/api/v3/generate-upload-url');
  assert.equal(calls[1].url, 'https://typebot.io/api/uploads/tok');
  assert.equal(calls[1].init!.method, 'PUT');
  assert.ok(calls[1].init!.body instanceof Uint8Array);
});

test('uploadFile: a refused address is named without its token', async () => {
  for (const formData of [{}, { key: 'k' }]) {
    const address = 'https://files.example/api/uploads/secret-token';
    const fetchFn = async (url: string) => {
      if (url !== address) return ok({ presignedUrl: address, formData, fileUrl: 'https://cdn/x' });
      throw new Error(`Plugin typebot-connector may not fetch ${url} - add its host to net.allow or net.allowConfigHosts`);
    };
    await assert.rejects(
      new TypebotClient(fetchFn, cfg).uploadFile('S', 'b', { mime: 'image/png', filename: 'p.png', data: 'AAAA' }),
      { message: 'Plugin typebot-connector may not fetch https://files.example - add its host to net.allow or net.allowConfigHosts' },
    );
  }
});

test('uploadFile: non-empty formData → multipart POST', async () => {
  const { fetchFn, calls } = recorder([
    ok({ presignedUrl: 'https://s3.example/bucket', formData: { key: 'abc', policy: 'p' }, fileUrl: 'https://cdn/y.png' }),
    { ok: true, status: 204, headers: {}, body: '' } as PluginNetResponse,
  ]);
  const client = new TypebotClient(fetchFn, cfg);
  const url = await client.uploadFile('SESS', 'blk', { mime: 'image/png', filename: 'p.png', data: Buffer.from([1]).toString('base64') });
  assert.equal(url, 'https://cdn/y.png');
  assert.equal(calls[1].init!.method, 'POST');
  assert.match(calls[1].init!.headers!['Content-Type'], /^multipart\/form-data; boundary=/);
});

test('uploadFile: a name of its own for every file, with the ending Typebot expects and the bare type', async () => {
  // Typebot up to 3.16 stores the file under this name, answers with an address made of it, and takes that address
  // as the answer only without a space and with the ending its own list has for an allowed type.
  for (const formData of [{}, { key: 'k' }] as Array<Record<string, string>>) {
    for (const [filename, mime, name, type] of [
      ['image', 'image/jpeg', /^[0-9a-f]{8}-image\.jpeg$/, 'image/jpeg'],
      ['IMG 1.JPG', 'image/jpeg', /^[0-9a-f]{8}-IMG_1\.jpeg$/, 'image/jpeg'],
      ['voice', 'audio/ogg; codecs=opus', /^[0-9a-f]{8}-voice\.ogg$/, 'audio/ogg'],
      ['Invoice March (1).pdf', 'application/pdf', /^[0-9a-f]{8}-Invoice_March_1_\.pdf$/, 'application/pdf'],
      ['\u0441\u0447\u0451\u0442 7.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', /^[0-9a-f]{8}-\u0441\u0447\u0451\u0442_7\.docx$/, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      ['../a?b#c/list.CSV', 'text/csv', /^[0-9a-f]{8}-\.\._a_b_c_list\.CSV$/, 'text/csv'],
      ['No. 12 of March', 'application/x-custom', /^[0-9a-f]{8}-No\._12_of_March$/, 'application/x-custom'],
    ] as const) {
      const { fetchFn, calls } = recorder([ok({ presignedUrl: 'https://typebot.io/up', formData, fileUrl: 'https://cdn/x' }), ok({})]);
      await new TypebotClient(fetchFn, cfg).uploadFile('S', 'b', { mime, filename, data: 'AAAA' });
      const asked = JSON.parse(calls[0].init!.body as string);
      assert.match(asked.fileName, name);
      assert.equal(asked.fileType, type);
      if (formData.key) assert.ok(Buffer.from(calls[1].init!.body as Uint8Array).includes(`Content-Type: ${type}\r\n`), filename);
      else assert.equal(calls[1].init!.headers!['Content-Type'], type);
    }
  }
  const { fetchFn, calls } = recorder([ok({ presignedUrl: 'https://typebot.io/up', fileUrl: 'https://cdn/x' }), ok({}), ok({ presignedUrl: 'https://typebot.io/up', fileUrl: 'https://cdn/x' }), ok({})]);
  const client = new TypebotClient(fetchFn, cfg);
  for (let i = 0; i < 2; i++) await client.uploadFile('S', 'b', { mime: 'image/jpeg', filename: 'image', data: 'AAAA' });
  assert.notEqual(JSON.parse(calls[0].init!.body as string).fileName, JSON.parse(calls[2].init!.body as string).fileName);
});

test('uploadFile: a Typebot before 3.2.0 has the upload route under /v2 only', async () => {
  const { fetchFn, calls } = recorder([
    { ok: false, status: 404, headers: {}, body: 'Not found' } as PluginNetResponse,
    ok({ presignedUrl: 'https://s3.example/bucket', formData: { key: 'k' }, fileUrl: 'https://cdn/p.png' }),
    ok({}),
  ]);
  const url = await new TypebotClient(fetchFn, cfg).uploadFile('S', 'b', { mime: 'image/png', filename: 'p.png', data: 'AAAA' });
  assert.equal(url, 'https://cdn/p.png');
  assert.deepEqual(calls.map(c => c.url), ['https://typebot.io/api/v3/generate-upload-url', 'https://typebot.io/api/v2/generate-upload-url', 'https://s3.example/bucket']);
  assert.equal(calls[1].init!.body, calls[0].init!.body);
});

test('file input: keeps a plain-text placeholder, drops markup, and offers a skip only when optional', async () => {
  const file = async (options?: unknown) => {
    const { fetchFn } = recorder([ok({ input: { id: 'blk', type: 'file input', options } })]);
    const input = (await new TypebotClient(fetchFn, cfg).continueChat('S', 'x')).input;
    assert.equal(input?.kind, 'file');
    return input as { placeholder?: string; skipLabel?: string };
  };
  const optional = await file({ isRequired: false, labels: { placeholder: 'Kirim satu foto sebagai bukti.', skip: 'Lewati' } });
  assert.equal(optional.placeholder, 'Kirim satu foto sebagai bukti.');
  assert.equal(optional.skipLabel, 'Lewati');
  assert.equal((await file({ isRequired: false })).skipLabel, 'Skip', "Typebot's default label");
  assert.equal((await file({ isRequired: false, labels: { skip: '  ' } })).skipLabel, 'Skip');
  const required = await file();
  assert.equal(required.skipLabel, undefined, 'required unless marked optional, as in Typebot');
  assert.equal(required.placeholder, undefined);
  assert.equal((await file({ isRequired: true, labels: { skip: 'Lewati' } })).skipLabel, undefined);
  // Typebot's own default is the web upload box's HTML caption, with web-only wording.
  for (const placeholder of ['<strong>Click to upload</strong> or drag and drop<br>(size limit: 10MB)', '<b>Foto</b>', 'Foto &amp; KTP', '  ']) {
    assert.equal((await file({ labels: { placeholder } })).placeholder, undefined, placeholder);
  }
  assert.equal((await file({ labels: { placeholder: 'Size < 10MB' } })).placeholder, 'Size < 10MB');
});
