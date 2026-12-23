import { ParsedCommand, CommandName, CommandTarget } from './ports';
import { foldCase } from '../fold-case.ts';

const COMMANDS: ReadonlySet<string> = new Set<CommandName>([
  'help',
  'status',
  'on',
  'off',
  'setlang',
  'auto',
  'ignore',
  'unignore',
  'grant',
  'revoke',
]);

const NEEDS_TARGET: ReadonlySet<string> = new Set(['setlang', 'auto', 'ignore', 'unignore', 'grant', 'revoke']);

/**
 * Parse a chat message into a control command, or null if it isn't one.
 * Accepts the configured prefix and the `/translate` alias.
 */
export function parseCommand(body: string, prefix: string): ParsedCommand | null {
  const trimmed = body.trim();
  const folded = foldCase(trimmed);
  // Check the '/translate' alias BEFORE the configured prefix: a short prefix like
  // '/tr' is a leading substring of '/translate', so testing the prefix first would
  // match '/translate' against '/tr' and strip only two chars. Alias-first avoids that.
  const matched = folded.startsWith('/translate')
    ? '/translate'
    : folded.startsWith(foldCase(prefix))
      ? prefix
      : null;
  if (!matched) return null;

  const after = trimmed.slice(matched.length);
  if (!after || !/^\s/.test(after)) return null;
  const rest = after.trim();
  if (!rest) return null;

  const tokens = rest.split(/\s+/);
  const verb = foldCase(tokens[0]);
  if (!COMMANDS.has(verb)) return null;

  const name = verb as CommandName;
  const args = tokens.slice(1);

  if (name === 'setlang') {
    if (!args[0]) return null;
    return { name, lang: foldCase(args[0]), target: parseTarget(args.slice(1)) };
  }

  if (NEEDS_TARGET.has(name)) {
    return { name, target: parseTarget(args) };
  }

  return { name };
}

function parseTarget(args: string[]): CommandTarget {
  const [raw, ...rest] = args;
  if (!raw || foldCase(raw) === 'me') return { kind: 'me' };
  if (raw.startsWith('@')) return { kind: 'mention' };
  // Phones show and copy a number in groups of digits: "+62 811-0000-02".
  const end = rest.findIndex(token => /[\p{L}@]/u.test(token));
  const number = [raw, ...(end < 0 ? rest : rest.slice(0, end))].join('');
  return { kind: 'number', number: number.replace(/[^0-9]/g, '') };
}
