import { createContext, Script } from 'node:vm';
import { foldCase } from './fold-case.ts';

export type RuleMode = 'contains' | 'exact' | 'regex';
export interface Rule {
  mode: RuleMode;
  pattern: string;
  reply: string;
}
export interface CompiledRule extends Rule {
  regex?: RegExp;
}

const MODES: RuleMode[] = ['contains', 'exact', 'regex'];
/**
 * Limit regex input as well as screening its structure. This reduces backtracking work; what bounds the
 * time is REGEX_LIMIT_MS. Contains/exact see all text.
 */
export const MAX_REGEX_INPUT = 150;
/** How long the regex rules may work on a message. Ordinary patterns need far less than a millisecond. */
const REGEX_LIMIT_MS = 250;
/** How often one message may reach that limit. The host gives the whole hook five seconds. */
const MAX_TIMEOUTS = 8;
/** Reject absurdly long patterns outright. */
const MAX_PATTERN_LENGTH = 1000;

/** The single atom starting at `i` (an escaped token, a `[...]` class, `.`, or a literal) and its key
 *  for overlap comparison. `.` and a `[...]` class are compared by source; `.` (key `ANY`) overlaps any
 *  atom. Two atoms "overlap" when they can match a common character. */
function atomAt(p: string, i: number): { key: string; len: number } {
  const c = p[i];
  if (c === '\\') {
    const escape = /^(?:\\x[0-9a-f]{2}|\\u[0-9a-f]{4}|\\u\{[0-9a-f]+\}|\\c[a-z]|\\[0-9]+|\\k<[^>]+>)/i.exec(p.slice(i));
    const key = escape?.[0] ?? p.slice(i, i + 2);
    return { key, len: key.length };
  }
  if (c === '[') {
    let j = i + 1;
    if (p[j] === '^') j++;
    // JS class semantics: a `]` here CLOSES the class (`[]` is an empty class, `[^]` matches any char).
    // Do NOT treat a leading `]` as a literal member (POSIX/PCRE) — that would let `[^]`/`[]` swallow the
    // rest of the pattern into one fake atom and hide a catastrophic tail (e.g. `[^](a+)+`).
    while (j < p.length && p[j] !== ']') { if (p[j] === '\\') j++; j++; }
    const end = j < p.length ? j + 1 : p.length;
    return { key: p.slice(i, end), len: end - i };
  }
  if (c === '.') return { key: 'ANY', len: 1 };
  return { key: c, len: 1 };
}

/** The quantifier at `i`, if any. `min` = minimum repeats; `count` = the MAXIMUM repeats (Infinity when
 *  unbounded); `variable` = matches a variable count (so repeating it can backtrack); `unbounded` = no
 *  upper limit. `count` drives the repeated-group check: a large/unbounded repeat of a variable-width
 *  body backtracks exponentially, a small bounded one (2–4) does not. */
function quantifierAt(
  p: string,
  i: number,
): { present: boolean; len: number; min: number; count: number; unbounded: boolean; variable: boolean } {
  const none = { present: false, len: 0, min: 1, count: 1, unbounded: false, variable: false };
  const lazy = (len: number) => (p[i + len] === '?' ? len + 1 : len); // trailing `?` = lazy modifier
  const c = p[i];
  if (c === '*') return { present: true, len: lazy(1), min: 0, count: Infinity, unbounded: true, variable: true };
  if (c === '+') return { present: true, len: lazy(1), min: 1, count: Infinity, unbounded: true, variable: true };
  if (c === '?') return { present: true, len: lazy(1), min: 0, count: 1, unbounded: false, variable: true };
  if (c === '{') {
    const close = p.indexOf('}', i);
    if (close === -1) return none;
    const m = /^(\d+)(,(\d*))?$/.exec(p.slice(i + 1, close));
    if (!m) return none;
    const min = Number(m[1]);
    const len = lazy(close - i + 1);
    if (m[2] === undefined) return { present: true, len, min, count: min, unbounded: false, variable: false }; // {n}
    if ((m[3] ?? '') === '') return { present: true, len, min, count: Infinity, unbounded: true, variable: true }; // {n,}
    const max = Number(m[3]); // {n,m}
    return { present: true, len, min, count: max, unbounded: false, variable: max > min };
  }
  return none;
}

const overlaps = (a: string, b: string): boolean => a === 'ANY' || b === 'ANY' || a === b;
const isZeroWidthAtom = (key: string): boolean =>
  key === '^' || key === '$' || key === '\\b' || key === '\\B';

/** Turn an atom key back into a regex source safe to compile on its own. */
function atomSource(key: string): string {
  if (key.startsWith('\\') || key.startsWith('[')) return key;
  return key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The printable-ASCII characters an atom can match, or null when that cannot be decided (treated as
 *  "matches anything"). Exact over the range an operator's rule realistically uses. Compiling a single
 *  atom and testing it against one character cannot itself backtrack, and this runs once when config is
 *  parsed, never per message. */
function firstCharSet(key: string): Set<string> | null {
  if (key === 'ANY' || /[^\x20-\x7e]/.test(key)) return null;
  // Escaped class members may overlap outside the sampled range; do not prove them disjoint.
  if (key.startsWith('[') && /\\[a-z0-9]/i.test(key)) return null;
  let re: RegExp;
  try {
    re = new RegExp(`^(?:${atomSource(key)})$`, 'iu');
  } catch {
    return null; // unparseable on its own: assume it overlaps, fail closed
  }
  const out = new Set<string>();
  for (let c = 32; c <= 126; c++) {
    const ch = String.fromCharCode(c);
    try {
      if (re.test(ch)) out.add(ch);
    } catch {
      return null;
    }
  }
  return out.size ? out : null;
}

/** One top-level branch of an alternation. `literal` is the branch's exact text when it is nothing but
 *  unquantified literal characters, else null. `first` is the key of its first atom, or null when that
 *  could not be reduced to one atom (a branch opening with a group or a skippable atom). `firstLocked`
 *  records that the opening position has been seen, so a later atom never claims it. */
export interface Branch {
  literal: string | null;
  first: string | null;
  firstLocked?: boolean;
}

/** True when a REPEATED alternation is ambiguous: two branches can consume the same text, so at each
 *  position the engine has more than one way forward and must try them all on failure. That is what
 *  turns `(a|a)*` and `^([a-z]|[a-z0-9])+$` exponential.
 *
 *  Two literal branches are ambiguous only when one is a PREFIX of the other (`a` and `ab`, or two equal
 *  branches). Sharing a first character is not enough on its own: `(one|two|three)+` has two branches
 *  starting `t`, but they diverge at the next character and the engine can never split the same text two
 *  ways. Anything not reducible to a literal falls back to first-character overlap, which is
 *  conservative, and an unknown branch counts as overlapping so the check fails closed. */
function branchesAmbiguous(branches: Branch[]): boolean {
  for (let a = 0; a < branches.length; a++) {
    for (let b = a + 1; b < branches.length; b++) {
      const x = branches[a];
      const y = branches[b];
      if (x.literal !== null && y.literal !== null) {
        if (x.literal.toLowerCase().startsWith(y.literal.toLowerCase()) || y.literal.toLowerCase().startsWith(x.literal.toLowerCase())) return true;
        continue;
      }
      if (x.first === null || y.first === null) return true;
      const sx = firstCharSet(x.first);
      const sy = firstCharSet(y.first);
      if (sx === null || sy === null) return true;
      for (const ch of sx) if (sy.has(ch)) return true;
    }
  }
  return false;
}

type Paths = string[][] | null;

function concatenatePaths(left: Paths, right: Paths): Paths {
  if (!left || !right || left.length * right.length > 64) return null;
  return left.flatMap(prefix => right.map(suffix => [...prefix, ...suffix]));
}

// Compare complete iterations: a space can separate (no|nope), while another 'a' cannot separate (a|aa).
function pathsAmbiguous(paths: Paths, wrapped: boolean): boolean {
  if (!paths) return true;
  const sets = new Map<string, Set<string> | null>();
  const characters = (key: string) => {
    if (!sets.has(key)) sets.set(key, firstCharSet(key));
    return sets.get(key)!;
  };
  const disjoint = (a: string, b: string) => {
    const x = characters(a), y = characters(b);
    return !!x?.size && !!y?.size && ![...x].some(ch => y.has(ch));
  };
  for (let a = 0; a < paths.length; a++) {
    for (let b = a + 1; b < paths.length; b++) {
      const x = paths[a], y = paths[b];
      let separated = false;
      for (let i = 0; i < Math.min(x.length, y.length); i++) {
        if (disjoint(x[i], y[i])) {
          separated = true;
          break;
        }
      }
      if (!separated && wrapped && x.length !== y.length) {
        const remainder = x.length > y.length ? x[y.length] : y[x.length];
        separated = paths.every(path => path.length > 0 && disjoint(remainder, path[0]));
      }
      if (!separated) return true;
    }
  }
  return false;
}

/** A group repeated this many times (or unbounded) with a variable-width body backtracks catastrophically;
 *  a smaller bounded repeat is bounded by the constant and safe. */
const REPEAT_THRESHOLD = 10;
/** Ceilings on the ways bounded quantifiers can split one input. Measured at the input cap: 2^16 ways
 *  through a REPEATED group cost about 90 to 130 ms in the worst unanchored shape, `((a?){4}){4}b`, and
 *  2^20 nested ways (`((a?){5}){4}b`) run past ten seconds. Laid out flat along a sequence, the same cost
 *  buys about twice the ways: `(a?){8}(a?){9}b`, 2^17 ways, takes about 135 ms and 2^18 twice that. */
const MAX_STATES = 2 ** 16;
const MAX_SEQUENCE_STATES = 2 ** 17;

/** Single atoms whose whole match set is printable ASCII under the rule's `i` flag: a printable literal,
 *  an escaped punctuation mark, `\d`, `\w`, or a printable positive class with no escapes. Without the
 *  `u` flag, case folding never maps these onto a non-ASCII character. */
const asciiExact = (key: string): boolean =>
  /^[\x20-\x7e]+$/.test(key) &&
  (key.length === 1 || key === '\\d' || key === '\\w' || /^\\[^A-Za-z0-9]$/.test(key) || /^\[[^^\\][^\\]*\]$/.test(key));

/** The printable-ASCII characters `key` matches under the rule's own `i` flag, or null when unknown. */
function asciiSample(key: string): Set<string> | null {
  if (key === 'ANY') return null;
  let re: RegExp;
  try {
    re = new RegExp(`^(?:${atomSource(key)})$`, 'i');
  } catch {
    return null;
  }
  const out = new Set<string>();
  for (let c = 32; c <= 126; c++) if (re.test(String.fromCharCode(c))) out.add(String.fromCharCode(c));
  return out;
}

/** True when `next` can never match a character `prev` can, so a bounded run of `prev` followed by a
 *  mandatory `next` has exactly one viable length: `\w{3,20}@`, `\d{1,3}\.`. One side must be
 *  asciiExact, which makes a printable-ASCII sample of both sides an exact intersection test. */
function separates(prev: string, next: string): boolean {
  if (!asciiExact(prev) && !asciiExact(next)) return false;
  const a = asciiSample(prev);
  const b = asciiSample(next);
  if (!a?.size || !b?.size) return false;
  for (const ch of a) if (b.has(ch)) return false;
  return true;
}

/**
 * Conservatively reject patterns prone to catastrophic backtracking. Five classes are closed:
 *  1. an unbounded quantifier on a group that itself contains one — `(a+)+`, `((a+))+`, `(\w+\s?)*`;
 *  2. THREE OR MORE adjacent unbounded quantifiers over overlapping atoms in one concatenation —
 *     `.*.*.*`, `\w*\w*\w*` (O(n^3)+); TWO adjacent (`.*.*`, `.*\d+`) is only O(n^2), safe under the
 *     input cap, so it is allowed; a mandatory atom or a group boundary breaks the chain;
 *  3. an unbounded or ≥REPEAT_THRESHOLD repeat of a group whose body has a variable-width quantifier —
 *     `(a?){40}`, `(a?)+` (exponential); a small bounded repeat of a VARIABLE body like `(ab?){2}` is
 *     allowed, but any repeat of an UNBOUNDED body is not — see (1).
 *  4. a REPEATED group whose top-level alternation is AMBIGUOUS, i.e. two branches can consume the same
 *     text: `(a|a)*`, `(a|ab)+`, `^([a-z]|[a-z0-9])+$`, `^(\w|\d)+$`. The engine then has more than one
 *     way forward at each position and must try them all, which is exponential and saturates far below
 *     the input cap (`^([a-z]|[a-z0-9])+$` needs 259 ms at 23 characters and over a minute at 31).
 *     `(one|two|three)+` is NOT this shape: two branches start `t` but diverge immediately, so no text
 *     splits two ways. See branchesAmbiguous.
 *  5. bounded quantifiers whose ways to split the input multiply past MAX_STATES through a repeated
 *     group, or past MAX_SEQUENCE_STATES along a sequence: `((a?){9}){9}`, `(a?){9}(a?){9}(a?){9}`. A
 *     bounded run followed by a mandatory atom it cannot match counts as one way (see separates), so
 *     `\w{3,20}@\w{3,20}\.\w{2,10}` is kept.
 * Character classes follow JS semantics (`[]` empty, `[^]` any). Accepted patterns run on the native engine
 * unchanged. Fails closed: anything the walker cannot reduce is treated as unsafe.
 *
 * This is a heuristic, not a decision procedure. It models the shapes that actually reach an operator's
 * config; an author can still write something pathological that it accepts, which is why the body cap and
 * the time limit remain.
 */
export function isSafeRegexPattern(p: string): boolean {
  if (p.length > MAX_PATTERN_LENGTH) return false;
  // Rule 5 state, kept per group frame and once for the whole pattern. `branchChoices` is the product of
  // ways in the current branch, `totalChoices` the sum over finished branches. `pending` holds the last
  // bounded atom until the next token shows whether a separator pins its length (see separates).
  type Budget = {
    hasBoundedVariable: boolean;
    hasBoundedChoice: boolean;
    totalChoices: number;
    branchChoices: number;
    pending: { key: string; factor: number } | null;
  };
  const budget = (): Budget => ({ hasBoundedVariable: false, hasBoundedChoice: false, totalChoices: 0, branchChoices: 1, pending: null });
  const settle = (b: Budget, next?: string): void => {
    if (b.pending && (next === undefined || !separates(b.pending.key, next))) {
      b.branchChoices = Math.min(MAX_SEQUENCE_STATES, b.branchChoices * b.pending.factor);
    }
    b.pending = null;
  };
  const root = budget();
  const stack: (Budget & {
    hasUnbounded: boolean;
    hasVariable: boolean;
    // An ambiguous child stays unsafe unless the full iteration's alternatives can be separated.
    hasAmbiguous: boolean;
    paths: Paths[];
    assertion: boolean;
    savedPrev: string | null;
    savedRun: number;
    // One record per top-level branch of THIS group; see Branch.
    branches: Branch[];
  })[] = [];
  const top = (): Budget => (stack.length ? stack[stack.length - 1] : root);
  // Rule 2 state: the key of the previous unbounded-quantified atom in the current flat concatenation,
  // or null after a mandatory atom / `|` / group boundary (which break adjacency).
  let prevUnbounded: string | null = null;
  let adjacentRun = 0; // length of the current run of adjacent overlapping unbounded-quantified atoms
  let i = 0;
  while (i < p.length) {
    const c = p[i];

    if (c === '|') {
      prevUnbounded = null; adjacentRun = 0;
      const b = top();
      settle(b);
      b.totalChoices = Math.min(MAX_SEQUENCE_STATES, b.totalChoices + b.branchChoices);
      b.branchChoices = 1;
      if (stack.length) {
        stack[stack.length - 1].branches.push({ literal: '', first: null, firstLocked: false });
        stack[stack.length - 1].paths.push([[]]);
      }
      i++; continue;
    }
    if (c === '(') {
      const assertion = /^\(\?(?:[=!]|<[=!])/.test(p.slice(i));
      settle(top());
      // The run so far is parked, not discarded: whether this group breaks it depends on whether it can
      // match empty, which is only known at the closing paren.
      if (stack.length) {
        // A nested non-assertion group means this branch is no longer a plain literal, and its first
        // atom is unknown unless a mandatory atom already fixed it. branchesAmbiguous treats unknown as
        // overlapping.
        const br = stack[stack.length - 1].branches;
        const cur = br[br.length - 1];
        if (cur) {
          cur.literal = null;
          if (!assertion) cur.firstLocked = true;
        }
      }
      stack.push({
        ...budget(),
        hasUnbounded: false, hasVariable: false, hasAmbiguous: false, paths: [[[]]],
        assertion,
        savedPrev: prevUnbounded, savedRun: adjacentRun,
        branches: [{ literal: '', first: null, firstLocked: false }],
      });
      prevUnbounded = null; adjacentRun = 0;
      i++;
      if (p[i] === '?') {
        i++;
        if (p[i] === '<' && p[i + 1] !== '=' && p[i + 1] !== '!') {
          const end = p.indexOf('>', i);
          i = end < 0 ? p.length : end + 1;
        } else {
          if (p[i] === '<') i++;
          if (p[i] === ':' || p[i] === '=' || p[i] === '!') i++;
        }
      }
      continue;
    }
    if (c === ')') {
      const frame = stack.pop() ?? {
        ...budget(),
        hasUnbounded: false, hasVariable: false, hasAmbiguous: false, paths: [null], assertion: false,
        savedPrev: null, savedRun: 0,
        branches: [] as Branch[],
      };
      const q = quantifierAt(p, i + 1);
      // (1) nested unbounded. A BOUNDED repeat counts too once it repeats at all: `(a+){3}` expands to
      // `a+a+a+`, which backtracks exponentially — the constant bounds the repeat, not the search.
      if ((q.unbounded || q.count >= 2) && frame.hasUnbounded) return false;
      if (q.count >= REPEAT_THRESHOLD && frame.hasVariable) return false; // (3) large/unbounded repeat of a variable body
      const paths = frame.assertion ? [[]] : frame.paths.every(paths => paths !== null) ? frame.paths.flat() as string[][] : null;
      const ambiguous =
        (frame.hasAmbiguous || (frame.branches.length >= 2 && branchesAmbiguous(frame.branches))) && pathsAmbiguous(paths, frame.hasAmbiguous);
      if ((q.unbounded || q.count >= 2) && ambiguous) {
        return false;
      }
      // (5) A repeated single-branch body that opens with a separator pins the trailing run of every
      // iteration but the last, so `(\s\w{1,10}){1,5}` pays the trailing factor once, not per iteration.
      let trailing = 1;
      const first = frame.branches.length === 1 ? frame.branches[0].first : null;
      if (frame.pending && q.count >= 2 && first !== null && separates(frame.pending.key, first)) {
        trailing = frame.pending.factor;
        frame.pending = null;
      }
      settle(frame);
      const bodyChoices = Math.min(MAX_SEQUENCE_STATES, frame.totalChoices + frame.branchChoices);
      const bodyHasChoices = frame.hasBoundedVariable || ambiguous;
      if (bodyHasChoices && bodyChoices >= MAX_SEQUENCE_STATES) return false;
      const boundedRepeat = !frame.assertion && !q.unbounded && (!q.present || q.count > 0);
      const unit = bodyHasChoices ? bodyChoices : 1;
      const groupChoices = !boundedRepeat
        ? 1
        : !q.present
          ? unit
          : Math.pow(unit, q.count) * Math.max(1, q.count - q.min + 1) * trailing;
      const groupHasBoundedChoice = boundedRepeat && (bodyHasChoices || q.variable);
      if (groupHasBoundedChoice && groupChoices >= (q.count >= 2 ? MAX_STATES : MAX_SEQUENCE_STATES)) return false;
      const parentBudget = top();
      if (boundedRepeat && (frame.hasBoundedVariable || q.variable)) parentBudget.hasBoundedVariable = true;
      if (groupHasBoundedChoice) {
        parentBudget.hasBoundedChoice = true;
        parentBudget.branchChoices = Math.min(MAX_SEQUENCE_STATES, parentBudget.branchChoices * groupChoices);
      }
      if (stack.length) {
        const parent = stack[stack.length - 1];
        if (q.unbounded || frame.hasUnbounded) parent.hasUnbounded = true;
        if (q.variable || (frame.hasVariable && q.count > 0)) parent.hasVariable = true;
        if (ambiguous) parent.hasAmbiguous = true;
        const child = !q.present || q.count === 1 && q.min === 1
          ? paths
          : q.count === 0
            ? [[]]
            : q.count === 1 && paths
              ? [[], ...paths]
              : null;
        parent.paths[parent.paths.length - 1] = concatenatePaths(parent.paths[parent.paths.length - 1], child);
      }
      // A group breaks flat adjacency only if it MUST consume something. `(x?)` can match empty, so
      // `.*(x?).*` is `.*.*` in disguise; resume the parked run rather than pretending it ended.
      const nullable =
        frame.assertion ||
        frame.hasVariable ||
        q.unbounded ||
        (q.present && q.min === 0) ||
        Boolean(paths?.some(path => path.length === 0));
      if (nullable) { prevUnbounded = frame.savedPrev; adjacentRun = frame.savedRun; }
      else { prevUnbounded = null; adjacentRun = 0; }
      i += 1 + q.len;
      continue;
    }

    const atom = atomAt(p, i);
    const q = quantifierAt(p, i + atom.len);
    const zeroWidth = isZeroWidthAtom(atom.key);
    const mandatory = !zeroWidth && (!q.present || q.min >= 1);
    settle(top(), mandatory ? atom.key : undefined);
    if (stack.length) {
      const frame = stack[stack.length - 1];
      const paths = zeroWidth
        ? [[]]
        : !q.present || (q.count === 1 && q.min === 1)
          ? [[atom.key]]
          : q.count === 0
            ? [[]]
            : q.count === 1
              ? [[], [atom.key]]
              : null;
      frame.paths[frame.paths.length - 1] = concatenatePaths(frame.paths[frame.paths.length - 1], paths);
      const br = frame.branches;
      const cur = br[br.length - 1];
      if (cur && !zeroWidth) {
        // Only a mandatory leading atom names the branch's first character; `a?b` may start with `b`.
        if (!cur.firstLocked) {
          cur.firstLocked = true;
          if (mandatory) cur.first = atom.key;
        }
        // The branch stays a literal only while every atom is a bare, unquantified single character.
        if (cur.literal !== null) {
          cur.literal = !q.present && atom.len === 1 && atom.key !== 'ANY' ? cur.literal + atom.key : null;
        }
      } else if (cur && zeroWidth) {
        cur.literal = null;
      }
    }
    if (stack.length && q.variable && !zeroWidth) stack[stack.length - 1].hasVariable = true;
    if (!zeroWidth && q.variable && !q.unbounded) {
      const b = top();
      b.hasBoundedVariable = true;
      b.hasBoundedChoice = true;
      b.pending = { key: atom.key, factor: Math.max(1, q.count - q.min + 1) };
    }
    if (q.unbounded && !zeroWidth) {
      if (stack.length) stack[stack.length - 1].hasUnbounded = true;
      if (prevUnbounded !== null && overlaps(prevUnbounded, atom.key)) {
        if (++adjacentRun >= 3) return false; // (2) 3+ adjacent overlapping unbounded quantifiers
      } else {
        adjacentRun = 1;
      }
      prevUnbounded = atom.key;
    } else if (mandatory) {
      prevUnbounded = null; adjacentRun = 0; // a mandatory (non-skippable) atom breaks adjacency
    }
    i += atom.len + q.len;
  }
  settle(root);
  return !(root.hasBoundedChoice && root.totalChoices + root.branchChoices >= MAX_SEQUENCE_STATES);
}

const RULES_CACHE_MAX = 32;
const rulesCache = new Map<string, { rules: CompiledRule[]; skipped: string[] }>();

/**
 * Parse + validate the rules JSON. Throws on structurally invalid input (not JSON, not an array, a rule
 * with a bad mode or an empty pattern/reply, or no usable rules). A `regex` rule whose pattern fails to
 * compile is dropped and its pattern returned in `skipped` (the caller logs it) — one bad regex must
 * not kill the whole set.
 */
export function parseRules(json: string): { rules: CompiledRule[]; skipped: string[] } {
  const cached = rulesCache.get(json);
  if (cached) {
    rulesCache.delete(json);
    rulesCache.set(json, cached);
    return { rules: [...cached.rules], skipped: [...cached.skipped] };
  }
  let parsed: unknown = JSON.parse(json);
  // Convenience: accept a single rule object and wrap it, so pasting one { mode, pattern, reply }
  // (a common mistake) works instead of erroring with "rules must be a JSON array". A JSON primitive
  // or null is NOT an object here and still falls through to the array check below.
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    parsed = [parsed];
  }
  if (!Array.isArray(parsed)) throw new Error('rules must be a JSON array (e.g. [{"mode":"contains","pattern":"hi","reply":"hello"}])');

  const rules: CompiledRule[] = [];
  const skipped: string[] = [];
  parsed.forEach((raw, i) => {
    const r = (raw ?? {}) as Partial<Rule>;
    const mode = r.mode as RuleMode;
    if (!MODES.includes(mode)) throw new Error(`rule ${i}: invalid mode (${String(r.mode)})`);
    if (typeof r.pattern !== 'string' || r.pattern.length === 0) {
      throw new Error(`rule ${i}: pattern must be a non-empty string`);
    }
    if (typeof r.reply !== 'string' || r.reply.length === 0) {
      throw new Error(`rule ${i}: reply must be a non-empty string`);
    }
    if (mode === 'regex') {
      if (!isSafeRegexPattern(r.pattern)) {
        skipped.push(r.pattern);
        return;
      }
      try {
        rules.push({ mode: 'regex', pattern: r.pattern, reply: r.reply, regex: new RegExp(r.pattern, 'i') });
      } catch {
        skipped.push(r.pattern);
      }
    } else {
      rules.push({ mode, pattern: r.pattern, reply: r.reply });
    }
  });

  if (rules.length === 0) throw new Error('rules has no usable entries');
  if (rulesCache.size >= RULES_CACHE_MAX) {
    const oldest = rulesCache.keys().next().value;
    if (oldest !== undefined) rulesCache.delete(oldest);
  }
  rulesCache.set(json, { rules, skipped });
  return { rules: [...rules], skipped: [...skipped] };
}

// Only `node:vm` can interrupt a running regex. One call walks all rules, because each call costs about 0.15 ms.
const walk = new Script('while (i < list.length && !list[i].test(text)) i++;');
const box = createContext({});

/** The first of `rules` whose regex matches. One that needs too long is switched off, so the others keep answering. */
function firstRegexMatch(rules: CompiledRule[], text: string, onSlow: (pattern: string) => void): CompiledRule | undefined {
  Object.assign(box, { list: rules.map((rule) => rule.regex), text, i: 0 });
  let retried = -1;
  for (let timeouts = 0; timeouts < MAX_TIMEOUTS && box.i < rules.length; timeouts++) {
    try {
      walk.runInContext(box, { timeout: REGEX_LIMIT_MS });
      return rules[box.i];
    } catch {
      // The rules before it, or a machine that was paused, may have used up the time: one more try of its own.
      if (retried !== box.i) {
        retried = box.i;
        continue;
      }
      rules[box.i].regex = undefined;
      onSlow(rules[box.i].pattern);
      box.i++;
    }
  }
  return undefined;
}

// NFC, because a letter with an accent can be typed as one character or as two.
const fold = (text: string): string => foldCase(text.normalize('NFC'));

/**
 * First rule that matches `text`. Contains and exact ignore case, a regex uses its compiled flags. `onSlow` gets the
 * pattern of a regex that was switched off: it stays off as long as the same rules JSON is in use.
 */
export function matchRule(
  rules: CompiledRule[],
  text: string,
  onSlow: (pattern: string) => void = () => {},
): CompiledRule | null {
  const folded = fold(text);
  const whole = folded.trim();
  const plain = rules.findIndex(({ mode, pattern }) =>
    mode === 'contains' ? folded.includes(fold(pattern)) : mode === 'exact' && whole === fold(pattern).trim(),
  );
  const earlier = (plain < 0 ? rules : rules.slice(0, plain)).filter((rule) => rule.regex);
  return firstRegexMatch(earlier, text.slice(0, MAX_REGEX_INPUT), onSlow) ?? rules[plain] ?? null;
}
