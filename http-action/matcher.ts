// Trigger matcher + argument parser for HTTP Action Bot. Pure (no ctx) → tests without OpenWA.
//
// Picks the FIRST action (config order) whose match clause fits the message body, and parses the trailing
// text into args. Case-insensitive by default (the toggle lives on each action's match). Args preserve the
// original message case; only the trigger comparison is case-folded.

import type { HttpAction } from './config.ts';
import { foldCase } from './fold-case.ts';

export interface MatchResult {
  action: HttpAction;
  args: string[];
}

/** Tokenize on whitespace, keeping a double-quoted run as one token. An iPhone turns straight quotes into curly ones. */
export function parseArgs(s: string): string[] {
  const out: string[] = [];
  const re = /["\u201c\u201d\u201e]([^"\u201c\u201d\u201e]*)["\u201c\u201d]|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) out.push(m[1] ?? m[2]);
  return out;
}

/** First-match-wins over `actions` for `body`, or null when none match. */
export function matchAction(actions: HttpAction[], body: string): MatchResult | null {
  for (const action of actions) {
    const { type, value, caseSensitive } = action.match;
    const hay = caseSensitive ? body : foldCase(body);
    const needle = caseSensitive ? value : foldCase(value);
    if (type === 'exact') {
      // Trimmed: mobile keyboards routinely append a space after an autocorrected word, so an untrimmed
      // comparison made `ping ` miss a `ping` trigger with nothing to show for it. Only the exact arm
      // trims — the prefix arm still slices the ORIGINAL body so argument positions are unaffected.
      if (hay.trim() === needle.trim()) return { action, args: [] };
    } else if (hay.startsWith(needle)) {
      return { action, args: parseArgs(body.slice(value.length)) };
    }
  }
  return null;
}
