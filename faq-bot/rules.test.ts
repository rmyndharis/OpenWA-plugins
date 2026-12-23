import { test } from 'node:test';
import { Script } from 'node:vm';
import assert from 'node:assert/strict';
import { parseRules, matchRule, isSafeRegexPattern, MAX_REGEX_INPUT } from './rules.ts';

const ok = JSON.stringify([
  { mode: 'contains', pattern: 'harga', reply: 'Harga mulai 100rb' },
  { mode: 'exact', pattern: 'menu', reply: 'Menu: 1) Harga 2) Jam' },
  { mode: 'regex', pattern: '^/start', reply: 'Selamat datang' },
]);

test('parseRules rejects non-JSON, JSON primitives, and empty', () => {
  assert.throws(() => parseRules('not json'));
  // JSON primitives are not an array/object → still rejected with the array hint.
  assert.throws(() => parseRules('42'), /array/i);
  assert.throws(() => parseRules('"hi"'), /array/i);
  assert.throws(() => parseRules('null'), /array/i);
  assert.throws(() => parseRules('[]'), /no usable/i);
});

test('parseRules accepts a single rule object by wrapping it in an array', () => {
  const { rules } = parseRules(JSON.stringify({ mode: 'contains', pattern: 'hi', reply: 'hello' }));
  assert.equal(rules.length, 1);
  assert.equal(rules[0].reply, 'hello');
  // An object missing required fields is still wrapped, then rejected by field validation.
  assert.throws(() => parseRules('{}'), /mode/i);
});

test('parseRules rejects a rule with a bad mode or empty pattern/reply', () => {
  assert.throws(() => parseRules(JSON.stringify([{ mode: 'nope', pattern: 'x', reply: 'y' }])), /mode/i);
  assert.throws(() => parseRules(JSON.stringify([{ mode: 'contains', pattern: '', reply: 'y' }])), /pattern/i);
  assert.throws(() => parseRules(JSON.stringify([{ mode: 'contains', pattern: 'x', reply: '' }])), /reply/i);
});

test('parseRules skips an invalid regex but keeps valid rules', () => {
  const { rules, skipped } = parseRules(
    JSON.stringify([
      { mode: 'regex', pattern: '(', reply: 'bad' },
      { mode: 'contains', pattern: 'hi', reply: 'hello' },
    ]),
  );
  assert.equal(rules.length, 1);
  assert.deepEqual(skipped, ['(']);
});

test('parseRules skips a catastrophic-backtracking regex (nested unbounded quantifiers)', () => {
  const { rules, skipped } = parseRules(
    JSON.stringify([
      { mode: 'regex', pattern: '(a+)+$', reply: 'evil' },
      { mode: 'regex', pattern: '(\\w+\\s?)*$', reply: 'evil2' },
      { mode: 'contains', pattern: 'hi', reply: 'hello' },
    ]),
  );
  assert.equal(rules.length, 1);
  assert.deepEqual(skipped, ['(a+)+$', '(\\w+\\s?)*$']);
});

test('parseRules rejects nested unbounded quantifiers hidden behind extra groups', () => {
  const { rules, skipped } = parseRules(
    JSON.stringify([
      { mode: 'regex', pattern: '((a+))+$', reply: 'evil' },
      { mode: 'regex', pattern: '(((a+)))*', reply: 'evil2' },
      { mode: 'regex', pattern: '((\\w+\\s?))*$', reply: 'evil3' },
      { mode: 'contains', pattern: 'hi', reply: 'hello' },
    ]),
  );
  assert.equal(rules.length, 1);
  assert.deepEqual(skipped, ['((a+))+$', '(((a+)))*', '((\\w+\\s?))*$']);
});

test('parseRules keeps grouped patterns that carry only a single quantifier', () => {
  const { rules, skipped } = parseRules(
    JSON.stringify([
      { mode: 'regex', pattern: '((ab)+)', reply: 'a' },
      { mode: 'regex', pattern: '(a+)', reply: 'b' },
      { mode: 'regex', pattern: '((cat|dog))', reply: 'c' },
    ]),
  );
  assert.equal(skipped.length, 0);
  assert.equal(rules.length, 3);
});

test('parseRules keeps safe regexes (single/non-nested quantifiers, lookahead)', () => {
  const { rules, skipped } = parseRules(
    JSON.stringify([
      { mode: 'regex', pattern: '^/start', reply: 'a' },
      { mode: 'regex', pattern: '(abc)+', reply: 'b' },
      { mode: 'regex', pattern: '\\d{2,5}', reply: 'c' },
      { mode: 'regex', pattern: 'a*b*c*', reply: 'd' },
      { mode: 'regex', pattern: '(?=.*foo)', reply: 'e' },
    ]),
  );
  assert.equal(skipped.length, 0);
  assert.equal(rules.length, 5);
  assert.equal(matchRule(rules, 'abcabc')?.reply, 'b');
});

test('parseRules rejects 3+ adjacent overlapping unbounded quantifiers (sibling ReDoS)', () => {
  // 3+ same-level adjacent quantifiers over overlapping classes backtrack polynomially (O(n^3)+) and hang
  // on a 1000-char body. Two adjacent is only O(n^2) — safe under the cap — so it is allowed (next test).
  const { rules, skipped } = parseRules(
    JSON.stringify([
      { mode: 'regex', pattern: '.*.*.*done', reply: 'evil1' },
      { mode: 'regex', pattern: '\\w*\\w*\\w*\\w*\\w*!', reply: 'evil3' },
      { mode: 'contains', pattern: 'hi', reply: 'hello' },
    ]),
  );
  assert.equal(rules.length, 1);
  assert.deepEqual(skipped, ['.*.*.*done', '\\w*\\w*\\w*\\w*\\w*!']);
});

test('parseRules allows two adjacent overlapping quantifiers (O(n^2) is safe under the 150-char cap)', () => {
  const { skipped } = parseRules(
    JSON.stringify([
      { mode: 'regex', pattern: '.*.*done', reply: 'a' }, // two dots
      { mode: 'regex', pattern: '.*\\d+', reply: 'b' },   // dot then \d
      { mode: 'regex', pattern: '\\w+.*', reply: 'c' },
    ]),
  );
  assert.deepEqual(skipped, []);
});

test('parseRules rejects a LARGE/unbounded repeat of a variable-width group, allows a small bounded one', () => {
  // `(a?){40}` is exponential (2^40); a small bounded repeat like `(ab?){2}` is bounded by the constant and
  // safe. Reject on unbounded or a large count; allow the small ones common in real (e.g. phone) patterns.
  const { rules, skipped } = parseRules(
    JSON.stringify([
      { mode: 'regex', pattern: '(a?){40}b', reply: 'evil1' },
      { mode: 'regex', pattern: '(a?){25}b', reply: 'evil2' },
      { mode: 'regex', pattern: '(a?)+b', reply: 'evil3' }, // unbounded outer
      { mode: 'regex', pattern: '(ab?){2}', reply: 'ok1' },
      { mode: 'regex', pattern: '(\\d{2,4}){3}', reply: 'ok2' },
      { mode: 'contains', pattern: 'hi', reply: 'hello' },
    ]),
  );
  assert.deepEqual(skipped, ['(a?){40}b', '(a?){25}b', '(a?)+b']);
  assert.equal(rules.length, 3); // ok1, ok2, hi
});

test('parseRules: an empty character class [^] / [] does not hide a catastrophic pattern (JS class semantics)', () => {
  // In JavaScript `[^]` matches ANY char and `[]` is an empty class — the `]` closes the class. A POSIX-style
  // "leading ] is a literal member" reading would swallow the rest of the pattern and bypass the screen.
  const { rules, skipped } = parseRules(
    JSON.stringify([
      { mode: 'regex', pattern: '[^](a+)+!', reply: 'evil1' },
      { mode: 'regex', pattern: '[](a+)+!', reply: 'evil2' },
      { mode: 'contains', pattern: 'hi', reply: 'hello' },
    ]),
  );
  assert.equal(rules.length, 1);
  assert.deepEqual(skipped, ['[^](a+)+!', '[](a+)+!']);
});

test('parseRules: a normal character class is still accepted (no regression from the empty-class fix)', () => {
  const { rules, skipped } = parseRules(
    JSON.stringify([
      { mode: 'regex', pattern: '[abc]+', reply: 'a' },
      { mode: 'regex', pattern: '[a\\]b]+', reply: 'b' }, // an escaped ] inside the class
      { mode: 'regex', pattern: '[^0-9]*x', reply: 'c' },
    ]),
  );
  assert.deepEqual(skipped, []);
  assert.equal(rules.length, 3);
});

test('parseRules keeps legitimate patterns (adjacent DISJOINT classes, separated widecards, fixed nesting)', () => {
  // Regression guard: the hardening must not reject ordinary operator patterns. Adjacent quantifiers
  // over disjoint classes (a/b/c, \s/\d) are linear; a wildcard separated by a literal is fine; a group
  // with only a fixed-width body ({2}) repeated is fine.
  const corpus = [
    'a*b*c*',        // adjacent, disjoint literals — already a shipped assertion
    'order\\s+\\d+', // adjacent, disjoint classes
    '.*urgent.*',    // two wildcards separated by a mandatory literal
    'https?://\\S+', // single unbounded quantifier
    '(cat|dog)s?',   // group not repeated
    'colou?r',       // lone optional
    '\\d{3}-\\d{4}', // bounded, no repeat-of-variable
    '(\\d{2}){3}',   // repeated group, FIXED-width body — safe
    'hi|hello|hey',
    '\\bprice\\b',
  ].map((pattern, i) => ({ mode: 'regex', pattern, reply: String(i) }));
  const { rules, skipped } = parseRules(JSON.stringify(corpus));
  assert.deepEqual(skipped, []);
  assert.equal(rules.length, corpus.length);
});

test('a regex only sees the first MAX_REGEX_INPUT characters, which keeps ordinary patterns fast', () => {
  // A pattern the structural screen accepts can still be quadratic or cubic. The time limit would stop it and
  // switch the rule off, and how much text the regex is handed is what keeps an ordinary one far from there.
  const { rules } = parseRules(JSON.stringify([{ mode: 'regex', pattern: 'needle', reply: 'found' }]));
  assert.ok(matchRule(rules, 'needle at the very start'), 'a match inside the window still works');
  assert.equal(MAX_REGEX_INPUT, 150, 'the README names this number');
  assert.equal(matchRule(rules, 'x'.repeat(MAX_REGEX_INPUT) + 'needle'), null, 'past the window a regex no longer matches');

  // `contains` and `exact` cannot backtrack, so they are deliberately NOT capped: an operator who
  // needs "mentions X anywhere in a long message" should use `contains`, and it keeps working.
  const { rules: contains } = parseRules(JSON.stringify([{ mode: 'contains', pattern: 'needle', reply: 'found' }]));
  assert.ok(matchRule(contains, 'x'.repeat(5000) + 'needle'), 'contains still sees the whole body');
});

test('a regex that needs too long is switched off, and the rules after it keep answering', () => {
  // One to five words, a rule an operator may well write. The structural screen accepts it, and one long word
  // followed by a character it cannot match keeps it busy for seconds.
  const pattern = '^\\w+\\s*\\w*\\s*\\w*\\s*\\w*\\s*\\w*$';
  const longWord = 'a'.repeat(140) + '! harga';
  assert.equal(isSafeRegexPattern(pattern), true, 'guard rail: the screen accepts the pattern');
  const json = JSON.stringify([
    { mode: 'regex', pattern, reply: 'Hello' },
    { mode: 'contains', pattern: 'harga', reply: 'Rp1' },
  ]);
  const slow: string[] = [];
  const reply = (text: string) => matchRule(parseRules(json).rules, text, (p) => slow.push(p))?.reply;
  assert.equal(reply('halo kak'), 'Hello', 'guard rail: ordinary messages match it');
  assert.equal(reply(longWord), 'Rp1');
  assert.deepEqual(slow, [pattern]);
  assert.equal(reply(longWord), 'Rp1');
  assert.deepEqual(slow, [pattern], 'it is off now, so it is neither run nor reported again');
  assert.equal(reply('halo kak'), undefined);
  // Any change of the rules brings it back.
  assert.equal(matchRule(parseRules(json.replace('Rp1', 'Rp2')).rules, 'halo kak')?.reply, 'Hello');
});

test('a machine that was paused does not switch a regex off', (t) => {
  // The limit counts wall clock time, so it also runs out while the whole process stands still.
  const run = Script.prototype.runInContext;
  let calls = 0;
  t.mock.method(Script.prototype, 'runInContext', function (this: Script, ...args: Parameters<Script['runInContext']>) {
    if (++calls === 1) throw new Error('Script execution timed out after 250ms');
    return run.apply(this, args);
  });
  const { rules } = parseRules(JSON.stringify([{ mode: 'regex', pattern: '^/paused', reply: 'Hello' }]));
  const slow: string[] = [];
  assert.equal(matchRule(rules, '/paused', (p) => slow.push(p))?.reply, 'Hello');
  assert.deepEqual(slow, []);
});

test('one message cannot spend the whole hook on slow rules', (t) => {
  let calls = 0;
  t.mock.method(Script.prototype, 'runInContext', () => {
    calls++;
    throw new Error('Script execution timed out after 250ms');
  });
  const { rules } = parseRules(
    JSON.stringify(Array.from({ length: 20 }, (_, i) => ({ mode: 'regex', pattern: `^slow${i}`, reply: 'x' }))),
  );
  assert.equal(matchRule(rules, 'halo'), null);
  assert.equal(calls, 8, '8 times 250 ms: well inside the five seconds the host gives a hook');
});

test('matchRule: contains is case-insensitive substring; no match returns null', () => {
  const { rules } = parseRules(ok);
  assert.equal(matchRule(rules, 'Brp HARGAnya?')?.reply, 'Harga mulai 100rb');
  assert.equal(matchRule(rules, 'apa kabar'), null);
});

test('matchRule: exact trims + case-insensitive; regex uses the i flag', () => {
  const { rules } = parseRules(ok);
  assert.equal(matchRule(rules, '  MENU ')?.reply, 'Menu: 1) Harga 2) Jam');
  assert.equal(matchRule(rules, '/START now')?.reply, 'Selamat datang');
  assert.equal(matchRule(rules, 'nothing here'), null);
});

test('a bounded repeat of an unbounded body is rejected', () => {
  // The doc reasoned that a small bounded repeat is "bounded by the constant and safe". That holds for a
  // variable-width body, not for an unbounded one: `(a+){3}` expands to `a+a+a+`, which backtracks
  // exponentially. Measured before this case was closed: 200 characters took 1.4 s, 1000 took over 6 s.
  for (const pattern of ['(a+){3}b', '(a+){2}b', '(\\w+){4}!', '(a*){3}b']) {
    assert.equal(isSafeRegexPattern(pattern), false, `should reject: ${pattern}`);
  }
  // A bounded repeat of a VARIABLE body stays allowed — that is the case the constant really does bound.
  assert.equal(isSafeRegexPattern('(ab?){2}'), true);
  assert.equal(isSafeRegexPattern('(abc){5}'), true);
});

test('a nullable group does not break a run of adjacent unbounded quantifiers', () => {
  // Rule 2 treats a group boundary as breaking adjacency, which is true only when the group must consume
  // something. `(x?)` can match empty, so `.*(x?).*(x?).*` is `.*.*.*` wearing a disguise — three
  // adjacent unbounded quantifiers over overlapping atoms. Measured: 1000 characters took over 6 s.
  for (const pattern of ['.*(x?).*(x?).*!', '.*(x*).*(x*).*!', '\\w*(a?)\\w*(a?)\\w*!']) {
    assert.equal(isSafeRegexPattern(pattern), false, `should reject: ${pattern}`);
  }
  // A group that must consume still breaks the run, which is what makes these patterns safe.
  assert.equal(isSafeRegexPattern('.*(x).*(y).*!'), true);
});

test('an ambiguous repeated alternation is rejected, an unambiguous one is kept', () => {
  // Two branches that can consume the SAME text give the engine more than one way forward at each
  // position, and it must try them all on failure. Measured on the real engine: `^([a-z]|[a-z0-9])+$`
  // takes 259 ms against 23 characters and over a minute against 31, well inside the 1000-char body cap,
  // and JS regex execution cannot be interrupted. One short message from a stranger pinned the worker,
  // and every later message queued behind it, so the plugin silently stopped answering.
  for (const pattern of ['(a|a)*$', '^([a-z]|[a-z0-9])+$', '^(\\w|\\d)+$', '(a|ab)+', '(x|xy|xyz)+']) {
    assert.equal(isSafeRegexPattern(pattern), false, `should reject: ${pattern}`);
  }
  // Sharing a first character is NOT enough: `two` and `three` both start with `t` but diverge at the
  // next character, so no input can split two ways. Rejecting these would break ordinary keyword rules.
  for (const pattern of ['(one|two|three)+', '(cat|dog)', '^(yes|no)$', '(foo|bar)*', '(ya|tidak)+', 'hal(o|lo)']) {
    assert.equal(isSafeRegexPattern(pattern), true, `should accept: ${pattern}`);
  }
});

test('a wrapping group does not hide an ambiguous repeated alternation', () => {
  // The rejection only ever inspected the branches of the group being closed, so moving the quantifier
  // one level out left it looking at a single-branch frame and it stopped firing. Every pattern here is
  // the accepted one above with nothing added but cover; measured on the real engine against a
  // 27-character message, `((a|a))+$` took ~8.9 s and `^(([a-z]|[a-z0-9]))+$` ~4.9 s, both past the
  // host's 5 s hook budget, which a regex cannot be interrupted to honour.
  for (const pattern of [
    '((a|a))+$',
    '(?:(a|a))+$',
    '((?:a|a))+$',
    '(((a|a)))+$',
    '^(([a-z]|[a-z0-9]))+$',
    '((\\w|\\d))+$',
    '^((ya|ya))+$',
    '((a|a)){2}',
    '((a|a)){3,}',
  ]) {
    assert.equal(isSafeRegexPattern(pattern), false, `should reject: ${pattern}`);
  }
  // An ambiguous alternation that is never repeated is linear, however deeply it is wrapped.
  for (const pattern of ['(a|a)', '((a|a))', '((a|a)){1}', '((a|a))?', '((a|b))+$']) {
    assert.equal(isSafeRegexPattern(pattern), true, `should accept: ${pattern}`);
  }
});

test('a wrapper that adds a mandatory atom is not cover, so ordinary keyword rules still compile', () => {
  // The guard rail for the test above, and the reason the propagation is limited to PURE cover. Every
  // pattern here nests an alternation whose branches share a first character inside a repeated group,
  // which is the shape the test above rejects. They are all linear anyway, because the wrapper also
  // contributes a MANDATORY atom (a space, a comma, a colon) that realigns every iteration, so the
  // branches can never consume the same text two ways. Each measures 0.0 ms against the 1000-character
  // input cap, and each is a rule an operator really writes. Propagating the inner verdict through
  // these wrappers refused all of them, which would silently stop an upgraded install from replying
  // with no config change and no error the operator sees.
  for (const pattern of [
    '^((no|nope) )+$',
    '^((thank|thanks) )+$',
    '^((cek|cekresi):)+$',
    '((ok|oke)\\s)+',
    '^((ya|yaa),)+$',
    '^((halo|(hai|hei)) )+$',
    '^((satu|dua|(tiga|empat)),)+$',
    '^((cs|(admin|support)):)+$',
    '^((0|00),)+$',
  ]) {
    assert.equal(isSafeRegexPattern(pattern), true, `should accept: ${pattern}`);
    // Accepting is only meaningful if accepting is safe, so prove each is fast at the full input cap.
    const started = Date.now();
    new RegExp(pattern, 'i').test('no '.repeat(333) + 'x');
    assert.ok(Date.now() - started < 200, `${pattern} is slow at the input cap`);
  }
});

test('an accepted alternation stays fast at the full input cap', () => {
  // The guard rail for the test above: proving a pattern is accepted is only meaningful if accepting it
  // is actually safe.
  const re = new RegExp('^(one|two|three)+$');
  const started = performance.now();
  re.test('one'.repeat(333) + 'x');
  assert.ok(performance.now() - started < 100, 'an accepted alternation must not backtrack');
});

test('overlapping atoms do not disambiguate repeated nested alternatives', () => {
  const patterns = ['^((a|aa)a)+$', '^(a(a|aa))+$', '^(((a|aa)a))+$', '^((a|aa)a?)+$', '^((a|aa)[aA])+$', '^((a|A)a)+$', '^(([aé]|[bé])a)+$'];
  const { rules, skipped } = parseRules(JSON.stringify([
    ...patterns.map(pattern => ({ mode: 'regex', pattern, reply: 'unsafe' })),
    { mode: 'contains', pattern: 'hello', reply: 'Hello' },
  ]));
  assert.deepEqual(skipped, patterns);
  assert.equal(matchRule(rules, 'a'.repeat(100) + '!'), null);
  assert.equal(matchRule(rules, 'hello')?.reply, 'Hello');
});

test('a delimiter does not hide ambiguity across two nested alternatives', () => {
  assert.equal(isSafeRegexPattern('^((a|aa)b(a|aa))+$'), false);
  for (const pattern of ['^(,(a|aa))+$', '^((a|aa)[,;])+$', '^((a|aa)\\s)+$']) {
    const { rules } = parseRules(JSON.stringify([{ mode: 'regex', pattern, reply: 'ok' }]));
    assert.equal(matchRule(rules, ',aa')?.reply, pattern.startsWith('^(,') ? 'ok' : undefined);
  }
});

test('escaped overlapping atoms and zero-width assertions do not separate repetitions', () => {
  for (const pattern of ['^((a|aa)\\x61)+$', '^((a|aa)\\u0061)+$', '^((a|aa)(?=a))+$', '^((a|aa)(?!b))+$', '^((a|aa)(?<=a))+$']) {
    assert.equal(isSafeRegexPattern(pattern), false, pattern);
  }
  for (const pattern of ['^((a|aa)\\x20)+$', '^((a|aa)\\u002c)+$']) {
    assert.equal(isSafeRegexPattern(pattern), true, pattern);
  }
});

test('character classes cannot hide overlap outside printable ASCII', () => {
  for (const pattern of ['^([a\\u00e9]|[b\\u00e9])+$', '^([a\\t]|[b\\t])+$', '^(\\t|\\s)+$']) {
    assert.equal(isSafeRegexPattern(pattern), false, pattern);
  }
});

test('zero-width assertions and nullable alternations do not break adjacent unbounded runs or separate ambiguous branches', () => {
  for (const pattern of [
    '.*\\b.*\\b.*!',
    '.*\\B.*\\B.*!',
    '.*^.*$.*!',
    '.*(?=a).*(?=a).*!',
    '.*(?!a).*(?!a).*!',
    '.*(|a).*(|a).*!',
    '^((a|aa)\\b)+$',
    '^((a|aa)\\B)+$',
    '^((a|aa)^)+$',
    '^((a|aa)$)+$',
    '(^a|^ab)+',
  ]) {
    assert.equal(isSafeRegexPattern(pattern), false, `should reject: ${pattern}`);
  }
  for (const pattern of ['^(ya|tidak)$', '\\b(one|two|three)\\b', '(^one|^two|^three)+']) {
    assert.equal(isSafeRegexPattern(pattern), true, `should accept: ${pattern}`);
  }
});

test('nested bounded repeats of variable-width bodies cannot multiply past the repeat budget', () => {
  // Measured at the 150-character cap on the real engine: the first two shapes run past eight seconds,
  // `(a?){9}(a?){9}b` takes about 270 ms, `^((a?|b?|c?|d?|e?){3}){3}$` about 580 ms and
  // `((a?){4}){4}b`, the repeat budget line, about 90 ms.
  for (const pattern of [
    '^(a?){9}(a?){9}(a?){9}$',
    '^((a?){9}(a?){9}(a?){9})$',
    '(a?){9}(a?){9}b',
    '^((a?|b?|c?|d?|e?){3}){3}$',
    '((a?){4}){4}b',
    '((a?){1,9}){1,9}$',
    '((a?){9}){9}$',
    '(a{0,9}){9}$',
    '((a?){1,3}){1,4}$',
    '^([^ ]{0,15}\\s){5}$',
    '(\\w{1,10}\\s?){1,5}!',
  ]) {
    assert.equal(isSafeRegexPattern(pattern), false, `should reject: ${pattern}`);
  }
  // Small products stay allowed, as before, and so does a bounded run whose length a separator pins.
  // Each of these is under 3 ms at the cap.
  for (const pattern of [
    '(ab?){2}',
    '((ab?){2}){2}',
    '(\\d{2,4}){3}',
    '((\\d{2}){3}){5}',
    '((a){1,9}){2}',
    '((a?){3}){4}$',
    '(((a?){2}){2}){3}$',
    '((a){1,9}){4}$',
    '^a{0,9}a{0,9}a{0,9}a{0,9}$',
    '(a|b)*(c|d)*',
    '^(harga|jam|lokasi|alamat|kontak|promo|diskon|cabang|member|paket|garansi)$',
  ]) {
    assert.equal(isSafeRegexPattern(pattern), true, `should accept: ${pattern}`);
  }
});

test('ordinary bounded-length patterns are not mistaken for nested repeats', () => {
  // Every one of these was accepted before the state budget existed and measures 0.1 ms or less at the
  // input cap. A separator the run cannot match (`@`, `.`, a space) pins its length, so it adds no ways.
  for (const pattern of [
    '^\\w{3,20}@\\w{3,20}\\.\\w{2,10}$',
    '^[a-z0-9._]{1,64}@[a-z0-9-]{1,63}\\.[a-z]{2,10}$',
    '^[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,255}\\.[a-z]{2,24}$',
    '^[\\w.+-]{1,64}@[\\w-]{1,63}\\.[\\w.]{2,20}$',
    '^https?://[^\\s/]{1,253}(/\\S{0,200})?$',
    '^([a-z0-9]{1,63}\\.){1,4}[a-z]{2,10}$',
    '^[a-z]{3,10}( [a-z]{3,10}){0,2}$',
    '^[A-Z0-9]{2,4}( ?[A-Z0-9]{2,4}){1,3}$',
    '^(\\w{1,15}\\s){0,3}\\w{1,15}$',
    '^\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}$',
    '^(\\+62|62|0)8[1-9][0-9]{6,10}$',
    '^.{0,2000}$',
    '^\\w{1,20}\\w{1,20}\\w{1,20}$',
    '(\\d{1,4}[-. ]?){2,3}x',
    '(\\w{1,10}\\s){1,5}!',
    '^\\w+(\\s\\w{1,20}){0,4}$',
    '^(a|aa)(a|aa)(a|aa)(a|aa)(a|aa)(a|aa)(a|aa)(a|aa)(a|aa)(a|aa)$',
  ]) {
    assert.equal(isSafeRegexPattern(pattern), true, `should accept: ${pattern}`);
  }
});

test('a skipped or group-led first atom does not hide an ambiguous repeated alternation', () => {
  // `a{0}b` matches exactly what `b` matches, and `(a)b` exactly what `ab` matches, so each pair of
  // branches overlaps. Recording the skipped `a`, or the atom after the group, as the first character
  // called them disjoint, and both patterns ran for seconds against a 27-character message. The optional
  // forms were already refused as repeats of a variable body.
  for (const pattern of ['^(a{0}b|b)+$', '^((a)b|ab)+$', '^(a?b|b)+$', '^((a)?b|b)+$']) {
    assert.equal(isSafeRegexPattern(pattern), false, `should reject: ${pattern}`);
  }
  assert.equal(isSafeRegexPattern('^(a{0}b|c)+$'), true);
});

test('contains and exact ignore case on a Turkish keyboard too, however an accent is typed', () => {
  const { rules } = parseRules(
    JSON.stringify([
      { mode: 'contains', pattern: 'iade', reply: 'return' },
      { mode: 'exact', pattern: 'KAPALI MI', reply: 'open' },
      { mode: 'contains', pattern: 'caf\u00e9', reply: 'coffee' },
    ]),
  );
  // The dotted capital I, which `toLowerCase` turns into two characters, and the small i without a dot.
  assert.equal(matchRule(rules, '\u0130ADE etmek istiyorum')?.reply, 'return');
  assert.equal(matchRule(rules, 'kapal\u0131 m\u0131')?.reply, 'open');
  assert.equal(matchRule(rules, 'Cafe\u0301 au lait')?.reply, 'coffee', 'the accent as a character of its own');
});

test('an exact pattern saved with a space around it still matches', () => {
  const { rules } = parseRules(JSON.stringify([{ mode: 'exact', pattern: 'menu ', reply: '1) Harga' }]));
  assert.equal(matchRule(rules, 'Menu')?.reply, '1) Harga');
  assert.equal(matchRule(rules, 'menu lengkap'), null);
});
