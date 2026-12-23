import { test } from 'node:test';
import assert from 'node:assert/strict';
import { latinDigits } from './latin-digits.ts';

test('digits of every script become 0-9', () => {
  for (const zero of [0x30, 0x660, 0x6f0, 0x966, 0x9e6, 0xe50, 0xff10, 0x1d7ce, 0x1d7d8, 0x1d7f6]) {
    const all = Array.from({ length: 10 }, (_, i) => String.fromCodePoint(zero + i)).join('');
    assert.equal(latinDigits(all), '0123456789', `U+${zero.toString(16)}`);
  }
});

test('everything else stays', () => {
  assert.equal(latinDigits('الخيار ٢، ½ ② IV 二'), 'الخيار 2، ½ ② IV 二');
  assert.equal(latinDigits(''), '');
});
