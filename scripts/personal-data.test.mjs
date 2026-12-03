// Plugin log lines and health messages leave the plugin: they land in the operator's log store, in support
// tickets and in dashboard screenshots. PLUGIN-STANDARD.md (Personal data) keeps WhatsApp ids, display names,
// message content and credentials out of them, and has every plugin that stores data say what it keeps and
// for how long. This is a tripwire for the names that data travels under in this repository, not a proof:
// a value renamed on the way to a log line passes it, so the rule in the standard still applies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pluginDirs = readdirSync(root, { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(join(root, d.name, 'manifest.json')))
  .map((d) => d.name);

function sources(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'dist' || e.name === 'node_modules') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(p));
    else if (e.name.endsWith('.ts') && !e.name.endsWith('.test.ts')) out.push(p);
  }
  return out;
}

// The code of a snippet with the text of every string literal blanked; `${...}` holes stay code.
export function codeOnly(src) {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "'" || c === '"') {
      out += c;
      i++;
      while (i < src.length && src[i] !== c) i += src[i] === '\\' ? 2 : 1;
      out += c;
      i++;
    } else if (c === '`') {
      out += '`';
      i++;
      while (i < src.length && src[i] !== '`') {
        if (src[i] === '\\') i += 2;
        else if (src[i] === '$' && src[i + 1] === '{') {
          let depth = 1;
          let j = i + 2;
          while (j < src.length && depth > 0) {
            if (src[j] === '{') depth++;
            else if (src[j] === '}') depth--;
            j++;
          }
          out += '${' + codeOnly(src.slice(i + 2, j - 1)) + '}';
          i = j;
        } else i++;
      }
      out += '`';
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

// What reaches a sink. A masked id, a presence flag and a length are allowed; object keys are labels.
const PERSONAL = [
  /(?<![\w$.])(?:chatId|author|pushName|senderPhone|phone|participant|canonical|resolvedKey|stateKey|body|caption|transcript|text|msgId|messageId)(?![\w$])/,
  /\.(?:chatId|author|pushName|senderPhone|phone|participant|from|body|caption|transcript|text)(?![\w$])/,
  /(?<![\w$])(?:msg|m|message|quoted|chat)\??\.id(?![\w$])/,
];
export function personalIn(args) {
  const code = codeOnly(args)
    .replace(/\bmaskChatId\([^()]*\)/g, '')
    .replace(/!![\w$.?]+/g, '')
    .replace(/[\w$.?]+\.length\b/g, '')
    .replace(/([{,]\s*)[\w$]+\s*:(?!:)/g, '$1');
  return PERSONAL.map((re) => code.match(re)?.[0]).filter(Boolean);
}

// Every call whose callee is a logger method or a log callback, with its argument text.
function logCalls(src) {
  const calls = [];
  for (const m of src.matchAll(/(?:\blogger\.(?:log|info|warn|error|debug)|\bdeps\.log|\bon(?:InboundLost|RelayError))\s*\(/g)) {
    let i = m.index + m[0].length;
    let depth = 1;
    while (i < src.length && depth > 0) {
      if (src[i] === '(') depth++;
      else if (src[i] === ')') depth--;
      i++;
    }
    calls.push({ at: m.index, args: src.slice(m.index + m[0].length, i - 1) });
  }
  return calls;
}

// Where the body opens of a method whose parameter list ends at `i`. A return type is skipped whole: its
// object literal, bare or inside `Promise<...>`, opens with a brace too.
function bodyStart(src, i) {
  let expectType = false;
  for (; i < src.length; i++) {
    const c = src[i];
    if (/\s/.test(c)) continue;
    if (c === ':' || c === '|' || c === '&') {
      expectType = true;
      continue;
    }
    if (c === '<' || (c === '{' && expectType)) {
      const close = c === '<' ? '>' : '}';
      let depth = 0;
      for (; i < src.length; i++) {
        if (src[i] === c) depth++;
        else if (src[i] === close && --depth === 0) break;
      }
      expectType = false;
      continue;
    }
    if (c === '{') return i;
    expectType = false;
  }
  return -1;
}

// The body of each `healthCheck()` method: everything it returns becomes the dashboard's health message.
// Definitions only, so a comment that mentions healthCheck() is not read as one.
export function healthBodies(src) {
  const bodies = [];
  for (const m of src.matchAll(/^[ \t]*(?:async[ \t]+)?healthCheck[ \t]*\([^)]*\)/gm)) {
    const open = bodyStart(src, m.index + m[0].length);
    if (open < 0) continue;
    let i = open + 1;
    let depth = 1;
    while (i < src.length && depth > 0) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}') depth--;
      i++;
    }
    bodies.push({ at: m.index, args: src.slice(open + 1, i - 1) });
  }
  return bodies;
}

test('the tripwire sees what it is meant to see', () => {
  assert.deepEqual(personalIn('`reply to ${chatId} failed`'), ['chatId']);
  assert.deepEqual(personalIn("'x', { author: msg.author, pushName }"), ['pushName', '.author']);
  assert.deepEqual(personalIn('`history message ${msg.id} failed`, err'), ['msg.id']);
  assert.deepEqual(personalIn('`(msg ${e.msg?.id})`'), ['msg?.id']);
  assert.deepEqual(personalIn("'x', { chatId: maskChatId(targetChatId), textLength: text.length, hasPhone: !!chatId }"), []);
  assert.deepEqual(personalIn("'contact refresh failed: text, body and author are words here', err"), []);
  assert.deepEqual(personalIn('`${PLUGIN}: action ${action.id} failed`'), []);
  const health = (src) => healthBodies(src).map((b) => personalIn(b.args));
  const ret = 'return { healthy: false, message: `last chat ${chatId}` };';
  assert.deepEqual(health(`  async healthCheck(): Promise<{ healthy: boolean; message?: string }> {\n    ${ret}\n  }`), [['chatId']]);
  assert.deepEqual(health(`  healthCheck(): { healthy: boolean } {\n    ${ret}\n  }`), [['chatId']]);
  assert.deepEqual(health(`  async healthCheck() {\n    ${ret}\n  }`), [['chatId']]);
  assert.deepEqual(health('  // Held for healthCheck(), which the host calls.\n  private note(chatId: string) { return chatId; }'), []);
});

test('no log line or health message carries a WhatsApp id, a display name or message content', () => {
  const found = [];
  for (const dir of pluginDirs) {
    for (const file of sources(join(root, dir))) {
      const src = readFileSync(file, 'utf8');
      for (const { at, args } of [...logCalls(src), ...healthBodies(src)]) {
        const hits = personalIn(args);
        if (hits.length) {
          const line = src.slice(0, at).split('\n').length;
          found.push(`${file.slice(root.length + 1)}:${line}: ${hits.join(', ')}`);
        }
      }
    }
  }
  assert.deepEqual(found, [], 'log the event, never whose it was or what it said (PLUGIN-STANDARD.md, Personal data)');
});

test('every plugin that stores data says what it keeps and for how long', () => {
  const missing = pluginDirs.filter((dir) => {
    const manifest = JSON.parse(readFileSync(join(root, dir, 'manifest.json'), 'utf8'));
    if (!(manifest.permissions ?? []).includes('storage:use')) return false;
    const readme = readFileSync(join(root, dir, 'README.md'), 'utf8');
    const security = readme.split(/^## Security$/m)[1]?.split(/^## /m)[0] ?? '';
    return !/^### Stored data$/m.test(security);
  });
  assert.deepEqual(missing, [], 'add a "### Stored data" subsection under ## Security (PLUGIN-STANDARD.md, Personal data)');
});
