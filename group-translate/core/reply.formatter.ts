import { Translation, GroupState } from './ports';

const FLAGS: Record<string, string> = {
  en: '🇬🇧',
  es: '🇪🇸',
  fr: '🇫🇷',
  de: '🇩🇪',
  pt: '🇵🇹',
  it: '🇮🇹',
  nl: '🇳🇱',
  ru: '🇷🇺',
  ar: '🇸🇦',
  zh: '🇨🇳',
  ja: '🇯🇵',
};

function label(lang: string): string {
  const flag = FLAGS[lang];
  return flag ? `${flag} ${lang.toUpperCase()}` : lang.toUpperCase();
}

export function formatCombinedReply(translations: Translation[]): string {
  return translations.map(t => `${label(t.lang)}: ${t.text}`).join('\n');
}

// What this plugin answers to a command, in the wording of every version so far. A confirmation ends in the member it
// is about: "…0002" (see personLabel), or their whole id from a version before 1.3.29.
const ANSWER = new RegExp(
  '^(?:' +
    [
      '👋 Translation bot\\. ',
      'Translation: (?:ACTIVE|inactive)\\nTranslator: ',
      '✅ Translation (?:de)?activated\\.$',
      '✅ .*(?:…\\d+\\)?|@(?:c\\.us|lid))(?: to \\S+| set to auto-detect)?\\.$',
      '⛔ Only group admins(?: or delegated users)? can use that command\\.$',
      "⚠️ (?:Couldn't identify that user\\. |I can't find that number in this group\\. |.*…\\d+\\)? holds no control here\\. )",
      'Unsupported language "\\S+"\\. Supported: ',
      'Usage: .* setlang <code> ',
    ].join('|') +
    ')',
  'u',
);

/**
 * Whether this plugin posted `text`: another number in the group runs it too, on this gateway or on another one, and
 * two of them would translate each other's posts for as long as they fit. A label with a flag is proof enough. One
 * without ("ID: ") can open a message somebody wrote, so it counts only for `languages`, those of the group, and only
 * in a message that quotes another one, as every translation does, or in front of a second label.
 */
export function isOwnPost(text: string, quotes: boolean, languages: string[]): boolean {
  const opens = (lang: string) => text.startsWith(`${label(lang)}: `);
  if (ANSWER.test(text) || Object.keys(FLAGS).some(opens)) return true;
  const plain = languages.find(opens);
  return plain !== undefined && (quotes || isOwnPost(text.slice(label(plain).length + 2), true, languages));
}

/** A member's display name for a text posted in the group: one short line, and no phone number, which some have for a
 *  name. '' when there is none. */
export function displayName(name: string | undefined): string {
  const line = (name ?? '').slice(0, 200).replace(/\s+/g, ' ').trim();
  const masked = line.replace(/\+?\d(?:[\s().-]*\d){6,}/g, number => `…${number.replace(/\D/g, '').slice(-4)}`);
  return [...masked].slice(0, 40).join('');
}

/** How the group is told which member is meant: "Budi (…0002)". Not everyone in a group may see its numbers. */
export function personLabel(wid: string, name: string | undefined): string {
  const tail = `…${wid.split('@')[0].split(':')[0].slice(-4)}`;
  const shown = displayName(name);
  return shown && shown !== tail ? `${shown} (${tail})` : tail;
}

export function buildHelpText(prefix: string, active: boolean): string {
  return [
    active
      ? '👋 Translation bot. I am ON in this group until an admin runs `' + prefix + ' off`.'
      : '👋 Translation bot. I am OFF in this group until an admin runs `' + prefix + ' on`.',
    'Commands (send them from another number, I do not read what is typed on this one):',
    `${prefix} on / ${prefix} off — enable/disable translation here`,
    `${prefix} setlang <code> [me|@user|number] — pin a language, default you (admins)`,
    `${prefix} auto [me|@user|number] — go back to auto-detect (admins)`,
    `${prefix} ignore <@user|number> / ${prefix} unignore <@user|number>`,
    `${prefix} grant <@user|number> / ${prefix} revoke <@user|number> — delegate control (admins)`,
    `${prefix} status — show settings (admins)`,
    `${prefix} help — this message`,
  ].join('\n');
}

export function formatStatus(state: GroupState, translatorHealthy: boolean, controllers: string[]): string {
  const lines: string[] = [];
  lines.push(`Translation: ${state.active ? 'ACTIVE' : 'inactive'}`);
  lines.push(`Translator: ${translatorHealthy ? 'ok' : 'unreachable'}`);
  const entries = Object.entries(state.participants);
  if (entries.length === 0) {
    lines.push('No participants learned yet.');
  } else {
    lines.push('Participants:');
    for (const [wid, p] of entries) {
      const lang = p.lang ?? 'unknown';
      const flags = `${p.source}${p.enabled ? '' : ', ignored'}`;
      lines.push(`• ${personLabel(wid, p.pushName)}: ${lang} (${flags})`);
    }
  }
  if (controllers.length > 0) {
    lines.push(`Delegated controllers: ${controllers.join(', ')}`);
  }
  return lines.join('\n');
}
