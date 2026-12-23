import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseCommand } from './command.parser';

describe('parseCommand', () => {
  test('returns null for non-prefixed text', () => {
    assert.equal(parseCommand('hello world', '/tr'), null);
  });

  test('parses bare commands', () => {
    assert.deepEqual(parseCommand('/tr on', '/tr'), { name: 'on' });
    assert.deepEqual(parseCommand('/tr help', '/tr'), { name: 'help' });
  });

  test('accepts the /translate alias and is case-insensitive on the verb', () => {
    assert.deepEqual(parseCommand('/translate OFF', '/tr'), { name: 'off' });
  });

  test('parses setlang with default me target', () => {
    assert.deepEqual(parseCommand('/tr setlang es', '/tr'), {
      name: 'setlang',
      lang: 'es',
      target: { kind: 'me' },
    });
  });

  test('parses a number target', () => {
    assert.deepEqual(parseCommand('/tr grant 14155551212', '/tr'), {
      name: 'grant',
      target: { kind: 'number', number: '14155551212' },
    });
  });

  test('parses a mention target', () => {
    assert.deepEqual(parseCommand('/tr ignore @someone', '/tr'), {
      name: 'ignore',
      target: { kind: 'mention' },
    });
  });

  test('reads a number the way phones write it, up to the first word behind it', () => {
    for (const [typed, number] of [
      ['+62 811-0000-02', '62811000002'],
      ['(0811) 000 002', '0811000002'],
      ['\u202A+62\u00A0811\u20110000\u201102\u202C', '62811000002'], // copied from a contact
      ['62811000002@c.us', '62811000002'],
      ['62811000002 please 5', '62811000002'],
      ['62811000002 @62811000003', '62811000002'],
    ]) {
      const target = { kind: 'number', number };
      assert.deepEqual(parseCommand(`/tr ignore ${typed}`, '/tr'), { name: 'ignore', target }, typed);
      assert.deepEqual(parseCommand(`/tr setlang id ${typed}`, '/tr'), { name: 'setlang', lang: 'id', target }, typed);
    }
  });

  test('takes the capital i of a Turkish keyboard, with and without its dot', () => {
    const target = { kind: 'mention' };
    assert.deepEqual(parseCommand('/tr \u0130GNORE @budi', '/tr'), { name: 'ignore', target });
    assert.deepEqual(parseCommand('/tr un\u0131gnore @budi', '/tr'), { name: 'unignore', target });
    assert.deepEqual(parseCommand('/tr SETLANG \u0130D ME', '/tr'), { name: 'setlang', lang: 'id', target: { kind: 'me' } });
    assert.deepEqual(parseCommand('!\u00C7EV\u0130R\u0130 on', '!\u00E7eviri'), { name: 'on' });
    assert.deepEqual(parseCommand('!\u00E7eviri on', '!\u00C7EV\u0130R\u0130'), { name: 'on' });
  });

  test('returns null for an unknown verb', () => {
    assert.equal(parseCommand('/tr frobnicate', '/tr'), null);
  });

  test('requires whitespace between the prefix and the verb', () => {
    assert.equal(parseCommand('/tron', '/tr'), null);
    assert.equal(parseCommand('/troff', '/tr'), null);
    assert.equal(parseCommand('/trhelp', '/tr'), null);
    assert.equal(parseCommand('/translateon', '/tr'), null);
  });
});
