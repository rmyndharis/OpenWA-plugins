import { test } from 'node:test';
import assert from 'node:assert/strict';
import { foldCase } from './fold-case.ts';

test('the four Turkish letters i compare equal, and nothing changes its length', () => {
  for (const typed of ['iptal', '\u0130ptal', '\u0130PTAL', 'IPTAL', '\u0131ptal']) {
    assert.equal(foldCase(typed), 'iptal', typed);
    assert.equal(foldCase(typed).length, typed.length);
  }
  // A letter and its dot as two characters, as some keyboards write them: the caller cuts the text by these positions.
  assert.equal(foldCase('I\u0307PTAL 5'), 'i\u0307ptal 5');
});

test('other letters are only put in lower case', () => {
  assert.equal(foldCase('ÄÖÜ Straße ПРИВЕТ 10:00'), 'äöü straße привет 10:00');
});
