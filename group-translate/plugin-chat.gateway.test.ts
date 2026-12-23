import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PluginChatGateway } from './plugin-chat.gateway';

function makeMessages() {
  const calls: Record<string, unknown[][]> = { sendText: [], reply: [] };
  return {
    sendText: async (...args: unknown[]) => { calls.sendText.push(args); return {}; },
    reply: async (...args: unknown[]) => { calls.reply.push(args); return {}; },
    calls,
  };
}

test('sendText routes through ctx.messages.sendText', async () => {
  const messages = makeMessages();
  const engine = { getGroupInfo: async () => null };
  const gw = new PluginChatGateway(messages as never, engine as never);
  await gw.sendText('s', 'c@g.us', 'hi');
  assert.deepEqual(messages.calls.sendText[0], ['s', 'c@g.us', 'hi']);
});

test('sendCombinedReply routes through ctx.messages.reply', async () => {
  const messages = makeMessages();
  const engine = { getGroupInfo: async () => null };
  const gw = new PluginChatGateway(messages as never, engine as never);
  await gw.sendCombinedReply('s', 'c@g.us', 'M1', 'Hola');
  assert.deepEqual(messages.calls.reply[0], ['s', 'c@g.us', 'M1', 'Hola']);
});

// A message whose id the engine could not read arrives with id '' and the host rejects an empty quoted id
// outright ("argument 2 must be a non-empty string"). The translation is still worth posting, unquoted.
test('sendCombinedReply sends unquoted when the message id is empty', async () => {
  const messages = makeMessages();
  const engine = { getGroupInfo: async () => null };
  const gw = new PluginChatGateway(messages as never, engine as never);
  await gw.sendCombinedReply('s', 'c@g.us', '', 'Hola');
  assert.deepEqual(messages.calls.reply, []);
  assert.deepEqual(messages.calls.sendText[0], ['s', 'c@g.us', 'Hola']);
});

test('getGroupAdmins includes phone-scheme admins + the LID owner, deduped', async () => {
  const messages = makeMessages();
  const engine = {
    getGroupInfo: async () => ({
      owner: '149207180681386@lid',
      participants: [
        { id: '19729002902@c.us', isAdmin: true, isSuperAdmin: true },
        { id: '573133889572@c.us', isAdmin: false, isSuperAdmin: false },
      ],
    }),
  };
  const gw = new PluginChatGateway(messages as never, engine as never);
  const admins = await gw.getGroupAdmins('s', 'c@g.us');
  assert.ok(admins.includes('19729002902@c.us'), 'should include the admin participant');
  assert.ok(admins.includes('149207180681386@lid'), 'should include the LID owner');
  assert.ok(!admins.includes('573133889572@c.us'), 'should NOT include non-admin participant');
});

test('getGroupAdmins returns [] when there is no group info', async () => {
  const messages = makeMessages();
  const engine = { getGroupInfo: async () => null };
  const gw = new PluginChatGateway(messages as never, engine as never);
  assert.deepEqual(await gw.getGroupAdmins('s', 'c@g.us'), []);
});

// The host rejects an empty positional capability argument outright, so an empty translation stopped
// being a blank WhatsApp bubble and became a thrown capability error instead.
test('an empty or whitespace-only translation is dropped, not sent', async () => {
  const messages = makeMessages();
  const engine = { getGroupInfo: async () => null };
  const gw = new PluginChatGateway(messages as never, engine as never);
  await gw.sendText('s', 'c@g.us', '');
  await gw.sendText('s', 'c@g.us', '   ');
  await gw.sendCombinedReply('s', 'c@g.us', 'q', '');
  assert.equal(messages.calls.sendText.length, 0);
  assert.equal(messages.calls.reply.length, 0);
});

test('resolveCanonicalWid resolves null for an unknown contact and rejects when the host gave no answer', async () => {
  const messages = makeMessages();
  const unknown = new PluginChatGateway(messages as never, { getContactById: async () => null } as never);
  assert.equal(await unknown.resolveCanonicalWid('s', '1@lid'), null);

  const engine = {
    getContactById: async () => { throw new Error('capability engine.getContactById timed out after 30000ms'); },
  };
  const silent = new PluginChatGateway(messages as never, engine as never);
  await assert.rejects(silent.resolveCanonicalWid('s', '1@lid'), /timed out/);
});

test('no more than four engine reads are open at once, and one the host has no room for is made again', async () => {
  let open = 0;
  let most = 0;
  let full = false;
  const answer = <T>(value: T) => async (): Promise<T> => {
    if (full) {
      full = false;
      throw new Error('capability call rejected: too many concurrent capability calls (limit 32)');
    }
    most = Math.max(most, ++open);
    await new Promise((resolve) => setImmediate(resolve));
    open--;
    return value;
  };
  const gw = new PluginChatGateway(makeMessages() as never, {
    getGroupInfo: answer({ participants: [{ id: '1@c.us', isAdmin: true }] }),
    canonicalChatId: answer('9@lid'),
    getContactById: answer({ id: '2@c.us' }),
  } as never);
  const answers = await Promise.all(Array.from({ length: 20 }, (_, i) =>
    i % 2 ? gw.getGroupAdmins(`s${i}`, 'c@g.us') : gw.resolveCanonicalWid(`s${i}`, '9@lid')));
  assert.deepEqual(answers.slice(0, 2), ['2@c.us', ['1@c.us']]);
  assert.equal(new Set(answers.map((each) => JSON.stringify(each))).size, 2);
  assert.equal(most, 4);
  full = true;
  assert.deepEqual(await gw.getGroupAdmins('s', 'c@g.us'), ['1@c.us']);
});

// `owner` is the group's creator for good. WhatsApp makes a creator who left and was added back a plain member, and
// marks nobody else as creator.
test('a creator who was added back as a plain member is no admin', async () => {
  const creator = '149207180681386@lid';
  const phone = '19729002902@c.us';
  const admins = async (engine: Record<string, unknown>) =>
    new PluginChatGateway(makeMessages() as never, engine as never).getGroupAdmins('s', 'c@g.us');
  const group = (...participants: unknown[]) => async () => ({ owner: creator, participants });
  const other = { id: '573133889572@c.us', isAdmin: true, isSuperAdmin: false };

  assert.deepEqual(await admins({ getGroupInfo: group(other, { id: creator, isAdmin: false }) }), [other.id]);
  assert.deepEqual(await admins({ getGroupInfo: group(other, { id: phone, isAdmin: false }) }), [other.id]);
  assert.deepEqual(
    await admins({
      // The list marks another creator, and the host can tell which entry is this one's.
      getGroupInfo: group({ ...other, isSuperAdmin: true }, { id: phone, isAdmin: false }),
      canonicalChatId: async () => phone,
    }),
    [other.id],
  );
  assert.deepEqual(
    await admins({
      getGroupInfo: group(other, { id: phone, isAdmin: true, isSuperAdmin: true }),
      canonicalChatId: async (_s: string, id: string) => id,
      getContactById: async () => ({ id: creator }),
    }),
    [other.id, phone, creator],
    'a creator the host cannot find in the list still counts while the list marks one',
  );
});

// A Baileys gateway from 0.26.0 answers a contact lookup of a `@lid` with the `@lid` again unless the contact is saved.
test('resolveCanonicalWid asks for the stored pair first, then the contact, and takes no @lid for an answer', async () => {
  const lid = '777000000000002@lid';
  const phone = '62811000002@c.us';
  const resolve = (engine: Record<string, unknown>) =>
    new PluginChatGateway(makeMessages() as never, engine as never).resolveCanonicalWid('s', lid);
  const echo = async (_s: string, id: string) => id;

  assert.equal(await resolve({ canonicalChatId: async () => phone, getContactById: async () => ({ id: lid }) }), phone);
  assert.equal(await resolve({ canonicalChatId: echo, getContactById: async () => ({ id: phone }) }), phone);
  assert.equal(await resolve({ canonicalChatId: echo, getContactById: async () => ({ id: lid, number: '62811000002' }) }), null);
  assert.equal(await resolve({ getContactById: async () => ({ id: phone }) }), phone, 'a gateway before 0.8.7');
});
