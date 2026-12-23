// Generate the plugin catalog (plugins.json), the root README catalog table, and each plugin README's
// "Details" block — all from manifest.json + CHANGELOG.md (the single sources of truth). Run with
// `--check` to fail (exit 1) when committed files are stale or a manifest/changelog version drifts.
//
// Usage: node scripts/catalog.mjs [--check]
import { readdirSync, statSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SUPPORTED_LOCALES } from './locales.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CHECK = process.argv.includes('--check');
const SKIP = new Set(['node_modules', 'scripts', 'docs', '.git', '.github', '.superpowers', 'dist', '.remember']);

const DETAILS_RE = /<!-- BEGIN DETAILS[\s\S]*?<!-- END DETAILS -->/;
const CATALOG_RE = /<!-- BEGIN PLUGIN CATALOG -->[\s\S]*?<!-- END PLUGIN CATALOG -->/;

function discoverPlugins() {
  return readdirSync(ROOT)
    .filter((name) => !SKIP.has(name) && !name.startsWith('.'))
    .filter((name) => statSync(join(ROOT, name)).isDirectory())
    .filter((name) => existsSync(join(ROOT, name, 'manifest.json')))
    .sort();
}

// Every permission the host actually enforces (core `PluginCapabilityPermission`). Nothing else in the
// toolchain looked at these names: the array was passed straight through to plugins.json, which is what
// the in-dashboard marketplace reads, so an invented or misspelled one was published verbatim and only
// discovered when the capability it was meant to unlock silently failed at runtime.
//
// A closed list makes adopting a genuinely new permission a deliberate one-line edit here — which is the
// point. `storage:use` reached seven manifests without anything in this repo ever checking the name.
// The GitHub owners whose Releases this catalogue is allowed to point at. A plugin may credit any
// author; the ARTIFACT must come from a repo this project publishes.
const RELEASE_OWNERS = new Set(['rmyndharis']);

// Both taken verbatim from PLUGIN-STANDARD.md — the shape at its manifest example and the reserved
// list at its "Reserved ids" line. Neither was checked anywhere, so a plugin could take an id the
// standard forbids and the catalogue would publish it.
const ID_SHAPE = /^[a-z0-9][a-z0-9._-]*$/i;
const MAX_PLUGIN_ID_LENGTH = 120;
const RESERVED_IDS = new Set(['whatsapp-web.js', 'baileys', 'auto-reply', 'translation']);

const HOST_PERMISSIONS = new Set([
  'messages:send',
  'engine:read',
  'net:fetch',
  'storage:use',
  'webhook:ingress',
  'conversation:send',
  'search:provide',
]);

// What the host accepts in an ack header, verbatim from core's src/core/plugins/plugin.interfaces.ts.
const HTTP_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HTTP_HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

// Iterative check matching OpenWA `containsNul` (`src/common/validation/no-nul-character.ts`):
// PostgreSQL text/varchar columns reject U+0000, so manifest.ts refuses NUL anywhere in manifest.json.
function containsNul(value) {
  if (typeof value === 'string') return value.includes('\u0000');
  if (typeof value !== 'object' || value === null) return false;
  const visited = new WeakSet();
  const stack = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === 'string') {
      if (current.includes('\u0000')) return true;
      continue;
    }
    if (typeof current !== 'object' || current === null) continue;
    if (visited.has(current)) continue;
    visited.add(current);
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i--) {
        const item = current[i];
        if (typeof item === 'string') {
          if (item.includes('\u0000')) return true;
        } else if (typeof item === 'object' && item !== null) {
          stack.push(item);
        }
      }
      continue;
    }
    for (const key of Object.keys(current)) {
      if (key.includes('\u0000')) return true;
      const entry = current[key];
      if (typeof entry === 'string') {
        if (entry.includes('\u0000')) return true;
      } else if (typeof entry === 'object' && entry !== null) {
        stack.push(entry);
      }
    }
  }
  return false;
}

// Manifest hygiene gates (hard failures) and soft warnings. Keep these aligned with PLUGIN-STANDARD.md.
export function validateManifest(id, manifest) {
  if (containsNul(manifest)) {
    throw new Error(`${id}: manifest.json must not contain NUL characters`);
  }
  // `id` here is the DIRECTORY name, and it is what every path in this repo is built from — the plugin
  // folder, the zip name, the release tag. `manifest.id` is what the host installs under and what the
  // catalogue publishes. If the two disagree, the download URL points at one plugin and the installed
  // plugin calls itself another.
  // PLUGIN-STANDARD states an id shape and a reserved list; nothing checked either, so both could be
  // violated by a plugin that then took a path or a catalogue slot it should not have.
  // ID_SHAPE allows a dot, so it accepts `a..b`, which the host rejects outright as a path-escape
  // shape (plugin-manifest.ts). Refuse it here rather than on the operator's gateway, after release.
  if (!ID_SHAPE.test(manifest.id ?? '') || String(manifest.id).includes('..')) {
    throw new Error(`${id}: manifest.id "${manifest.id}" does not match ${ID_SHAPE} (PLUGIN-STANDARD.md)`);
  }
  if (String(manifest.id).length > MAX_PLUGIN_ID_LENGTH) {
    throw new Error(
      `${id}: manifest.id "${manifest.id}" exceeds maximum length of ${MAX_PLUGIN_ID_LENGTH} characters`,
    );
  }
  // Lowercased before the lookup, the way the host does it. ID_SHAPE accepts mixed case, so a manifest
  // id of `Auto-Reply` passed every gate here, took a tag, a published artifact and a catalogue slot,
  // and was then refused at install as reserved, with the release already public.
  if (RESERVED_IDS.has(String(manifest.id).toLowerCase())) {
    throw new Error(`${id}: "${manifest.id}" is a reserved id`);
  }
  if (manifest.id !== id) {
    throw new Error(`${id}: manifest.id is "${manifest.id}" — it must match the directory name`);
  }
  const assertText = (value, field) => {
    if (value !== undefined && value !== null && typeof value !== 'string') {
      throw new Error(`${id}: manifest.json "${field}" must be a string`);
    }
  };
  // buildEntry copies these into plugins.json as they are. A gateway refuses the whole catalog when one entry
  // has no name or holds another type here (core: isCatalogEntry in src/modules/plugins/catalog.ts), so one
  // manifest would take every plugin off the dashboard's Catalog tab.
  if (!manifest.name) throw new Error(`${id}: manifest.json "name" is required`);
  for (const field of [
    'name',
    'type',
    'status',
    'description',
    'author',
    'license',
    'minOpenWAVersion',
    'testedOpenWAVersion',
    'repository',
    'homepage',
  ]) {
    assertText(manifest[field], field);
  }
  // The download URL is derived from `repository`, so a foreign host there would have the catalogue
  // hand users an archive nobody in this repo built or checksummed.
  const owner = /^https:\/\/github\.com\/([\w.-]+)\//.exec(manifest.repository ?? '');
  if (!owner || !RELEASE_OWNERS.has(owner[1])) {
    throw new Error(
      `${id}: repository must be a github.com URL under ${[...RELEASE_OWNERS].join(' or ')} — ` +
        `the catalogue builds its download URLs from it (got ${manifest.repository ?? 'nothing'})`,
    );
  }
  // Each plugin README's Details table renders this link labelled with THIS repository's name, so an
  // ungated homepage publishes a link that says one repository and goes to another. Checked after the
  // repository gate above, so the prefix is already known to be a release-owner github.com URL. The
  // trailing slash stops a sibling repository under the same owner from prefix-matching.
  if (manifest.homepage !== undefined && !String(manifest.homepage).startsWith(`${manifest.repository}/`)) {
    throw new Error(
      `${id}: homepage must be a URL under ${manifest.repository}: the README Details table renders ` +
        `it as this repository (got ${JSON.stringify(manifest.homepage)})`,
    );
  }
  if (typeof manifest.sessionScoped !== 'boolean') {
    throw new Error(`${id}: manifest.json must declare "sessionScoped" explicitly as a boolean (true or false)`);
  }
  const assertStringArray = (value, field) => {
    if (value !== undefined && value !== null && !(Array.isArray(value) && value.every((v) => typeof v === 'string'))) {
      throw new Error(`${id}: manifest.json "${field}" must be an array of strings`);
    }
  };
  assertStringArray(manifest.keywords, 'keywords');
  assertStringArray(manifest.provides, 'provides');
  assertStringArray(manifest.permissions, 'permissions');
  assertStringArray(manifest.sessions, 'sessions');
  assertStringArray(manifest.hooks, 'hooks');
  if (manifest.net !== undefined && manifest.net !== null) {
    if (typeof manifest.net !== 'object' || Array.isArray(manifest.net)) {
      throw new Error(`${id}: manifest.json "net" must be an object`);
    }
    assertStringArray(manifest.net.allow, 'net.allow');
    assertStringArray(manifest.net.allowConfigHosts, 'net.allowConfigHosts');
  }
  if (manifest.status === 'stable' && !manifest.testedOpenWAVersion) {
    throw new Error(`${id}: status "stable" requires testedOpenWAVersion (the newest host actually smoke-tested)`);
  }
  const min = manifest.minOpenWAVersion;
  if (min !== undefined && min !== null && (typeof min !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(min))) {
    throw new Error(`${id}: minOpenWAVersion must be a MAJOR.MINOR.PATCH version`);
  }
  for (const p of manifest.permissions ?? []) {
    if (!HOST_PERMISSIONS.has(p)) {
      throw new Error(
        `${id}: unknown permission "${p}" — the host enforces only ${[...HOST_PERMISSIONS].join(', ')}. ` +
          `If OpenWA has added one, add it to HOST_PERMISSIONS in this file in the same change.`,
      );
    }
  }
  // An ingress route is a public endpoint once the host provisions it, and the host refuses to load a
  // plugin that declares one without the permission — but only at install, on the operator's gateway,
  // after the release is published. Catch it where the catalogue is built instead.
  if (Array.isArray(manifest.ingress) && manifest.ingress.length && !(manifest.permissions ?? []).includes('webhook:ingress')) {
    throw new Error(
      `${id}: declares ${manifest.ingress.length} ingress route(s) but not the "webhook:ingress" permission — ` +
        `the host refuses to load such a plugin`,
    );
  }
  if (manifest.ingress !== undefined && manifest.ingress !== null) {
    if (!Array.isArray(manifest.ingress)) {
      throw new Error(`${id}: manifest "ingress" must be an array`);
    }
    const seenRoutes = new Set();
    const ALLOWED_SCHEMES = new Set(['hmac-sha256', 'shared-secret', 'standard-webhooks', 'none']);
    for (let i = 0; i < manifest.ingress.length; i++) {
      const route = manifest.ingress[i];
      if (!route || typeof route !== 'object' || Array.isArray(route)) {
        throw new Error(`${id}: manifest.ingress[${i}] must be an object`);
      }
      if (
        typeof route.route !== 'string' ||
        route.route.length === 0 ||
        route.route === '.' ||
        route.route === '..' ||
        /[/\\?#%\x00-\x1f\x7f\p{Cs}]/u.test(route.route)
      ) {
        throw new Error(`${id}: manifest.ingress[${i}].route must be a single URL path segment`);
      }
      if (seenRoutes.has(route.route)) {
        throw new Error(`${id}: manifest.ingress[${i}].route "${route.route}" is duplicated`);
      }
      seenRoutes.add(route.route);
      if (route.dedupHeader !== undefined && route.dedupHeader !== null && typeof route.dedupHeader !== 'string') {
        throw new Error(`${id}: manifest.ingress[${i}].dedupHeader must be a string`);
      }
      if (route.dedupOn !== undefined && route.dedupOn !== 'header' && route.dedupOn !== 'body') {
        throw new Error(`${id}: manifest.ingress[${i}].dedupOn must be "header" or "body"`);
      }
      if (route.dedupBodyMismatchAsNew !== undefined && typeof route.dedupBodyMismatchAsNew !== 'boolean') {
        throw new Error(`${id}: manifest.ingress[${i}].dedupBodyMismatchAsNew must be a boolean`);
      }
      const convHeader = route.conversationId?.header;
      if (convHeader !== undefined && convHeader !== null && typeof convHeader !== 'string') {
        throw new Error(`${id}: manifest.ingress[${i}].conversationId.header must be a string`);
      }
      const sig = route.signature;
      if (sig && typeof sig === 'object' && !Array.isArray(sig)) {
        if (!ALLOWED_SCHEMES.has(sig.scheme)) {
          throw new Error(`${id}: manifest.ingress[${i}].signature.scheme "${sig.scheme}" is not supported`);
        }
        if (sig.encoding !== undefined && sig.encoding !== 'hex' && sig.encoding !== 'base64') {
          throw new Error(`${id}: manifest.ingress[${i}].signature.encoding must be "hex" or "base64"`);
        }
        if (sig.toleranceSec !== undefined && (typeof sig.toleranceSec !== 'number' || !Number.isFinite(sig.toleranceSec) || sig.toleranceSec <= 0)) {
          throw new Error(`${id}: manifest.ingress[${i}].signature.toleranceSec must be a positive finite number`);
        }
        const readsHeaders = sig.scheme === 'hmac-sha256' || sig.scheme === 'shared-secret';
        if (readsHeaders && sig.header !== undefined && sig.header !== null && typeof sig.header !== 'string') {
          throw new Error(`${id}: manifest.ingress[${i}].signature.header must be a string`);
        }
        if (readsHeaders && sig.timestampHeader !== undefined && sig.timestampHeader !== null && typeof sig.timestampHeader !== 'string') {
          throw new Error(`${id}: manifest.ingress[${i}].signature.timestampHeader must be a string`);
        }
        if (sig.dedupHeader !== undefined && sig.dedupHeader !== null && typeof sig.dedupHeader !== 'string') {
          throw new Error(`${id}: manifest.ingress[${i}].signature.dedupHeader must be a string`);
        }
        if (sig.scheme === 'hmac-sha256' && sig.contentTemplate !== undefined && sig.contentTemplate !== null && typeof sig.contentTemplate !== 'string') {
          throw new Error(`${id}: manifest.ingress[${i}].signature.contentTemplate must be a string`);
        }
      } else {
        throw new Error(`${id}: manifest.ingress[${i}].signature must be an object with a scheme`);
      }
      const ack = route.response?.ack;
      if (ack && typeof ack === 'object' && !Array.isArray(ack)) {
        if (ack.status !== undefined && (!Number.isInteger(ack.status) || ack.status < 200 || ack.status > 599)) {
          throw new Error(`${id}: manifest.ingress[${i}].response.ack.status must be an integer between 200 and 599`);
        }
        if (ack.body !== undefined && typeof ack.body !== 'string') {
          throw new Error(`${id}: manifest.ingress[${i}].response.ack.body must be a string`);
        }
        for (const [name, value] of Object.entries(ack.headers ?? {})) {
          if (!HTTP_HEADER_NAME.test(name) || typeof value !== 'string' || !HTTP_HEADER_VALUE.test(value)) {
            throw new Error(
              `${id}: manifest.ingress[${i}].response.ack.headers ${JSON.stringify(name)} must be a header name ` +
                `with a string value Node can write (no control characters, nothing above U+00FF)`,
            );
          }
        }
      }
    }
  }
  // The host reads sdkVersion as a STRING: its ingress validation runs sdkVersion.split('.'), so a JSON
  // number throws and the host refuses the whole plugin. JSON makes string-vs-number invisible and
  // the host's validator only runs on the gateway, after the release is published — catch it here.
  if (
    manifest.sdkVersion !== undefined &&
    (typeof manifest.sdkVersion !== 'string' || !/^\d+(\.\d+)?$/.test(manifest.sdkVersion))
  ) {
    throw new Error(
      `${id}: manifest.json "sdkVersion" must be a string like "1" or "1.2" (got ${JSON.stringify(manifest.sdkVersion)}) — ` +
        `the host's load-time validation treats it as a string; a number throws and fails the whole plugin`,
    );
  }
  if (
    Array.isArray(manifest.ingress) &&
    manifest.ingress.length > 0 &&
    manifest.sdkVersion !== undefined &&
    manifest.sdkVersion.split('.')[0] !== '1'
  ) {
    throw new Error(`${id}: manifest.json "sdkVersion" major must be "1" when declaring ingress routes`);
  }
  // Up to 0.41.3 the gateway hands the settings texts to the dashboard as they are, and one that is not text takes
  // the page down. Hosts below 0.27.1 do so with a tag and a translation too, and hosts below 0.27.0 list no plugin
  // at all over a field that is not an object.
  const assertFieldText = (field, path) => {
    if (!field || typeof field !== 'object' || Array.isArray(field)) {
      throw new Error(`${id}: manifest.json "${path}" must be an object`);
    }
    assertText(field.title, `${path}.title`);
    assertText(field.description, `${path}.description`);
    for (const [key, child] of Object.entries(field.properties ?? {})) assertFieldText(child, `${path}.${key}`);
    if (field.items) assertFieldText(field.items, `${path}[]`);
  };
  if (manifest.configSchema) assertFieldText(manifest.configSchema, 'configSchema');
  if (!manifest.i18n || Object.keys(manifest.i18n).length === 0) {
    console.warn(`⚠ ${id}: no i18n block — dashboard shows English only`);
  } else {
    // Up to 0.41.3 no gateway looks into this block of a catalog entry, and an object where the Catalog tab renders
    // text takes the page down for everyone who uses that language.
    for (const [locale, text] of Object.entries(manifest.i18n)) {
      assertText(text?.name, `i18n.${locale}.name`);
      assertText(text?.description, `i18n.${locale}.description`);
      for (const [key, field] of Object.entries(text?.config ?? {})) assertFieldText(field, `i18n.${locale}.${key}`);
    }
    const missing = SUPPORTED_LOCALES.filter((l) => l !== 'en' && !manifest.i18n[l]);
    if (missing.length) console.warn(`⚠ ${id}: i18n missing locale(s): ${missing.join(', ')}`);
  }
}

// Top released CHANGELOG heading: `## [x.y.z] - YYYY-MM-DD` (skips `## [Unreleased]`).
function readChangelogTop(id) {
  const path = join(ROOT, id, 'CHANGELOG.md');
  if (!existsSync(path)) throw new Error(`${id}: missing CHANGELOG.md`);
  const m = readFileSync(path, 'utf8').match(/^##\s*\[(\d+\.\d+\.\d+)\]\s*[—–-]\s*(\d{4}-\d{2}-\d{2})/m);
  if (!m) throw new Error(`${id}: CHANGELOG.md has no released "## [x.y.z] - YYYY-MM-DD" heading`);
  return { version: m[1], date: m[2] };
}

// The digest pinned to each catalog download URL. OpenWA ≥ 0.20.0 refuses an install from an unpinned
// URL in production (fail-closed integrity for third-party code), so the catalog itself must carry the
// `#sha256=` fragment: the dashboard passes this URL verbatim to install-url. The digest is computed
// from a fresh package.mjs build (byte-deterministic: verified that a local build equals the GitHub
// Release asset for the same tree), and the release workflow re-checks the published artifact against
// this pin before creating the Release, so a diverging build fails loudly instead of shipping a
// catalog whose pin can never verify.
function packagedSha256(id) {
  execFileSync(process.execPath, ['package.mjs', id], { cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'] });
  return createHash('sha256').update(readFileSync(join(ROOT, `${id}.zip`))).digest('hex');
}

function buildEntry(id) {
  const manifest = JSON.parse(readFileSync(join(ROOT, id, 'manifest.json'), 'utf8'));
  const changelog = readChangelogTop(id);
  if (manifest.version !== changelog.version) {
    throw new Error(
      `${id}: version drift — manifest.json is ${manifest.version} but the top CHANGELOG entry is ${changelog.version}`,
    );
  }
  validateManifest(id, manifest);
  return {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    type: manifest.type,
    status: manifest.status ?? 'development',
    description: manifest.description ?? '',
    author: manifest.author ?? '',
    license: manifest.license ?? '',
    keywords: manifest.keywords ?? [],
    minOpenWAVersion: manifest.minOpenWAVersion ?? null,
    testedOpenWAVersion: manifest.testedOpenWAVersion ?? null,
    releasedAt: changelog.date,
    repoPath: manifest.id,
    repoUrl: manifest.repository ?? null,
    homepage: manifest.homepage ?? null,
    download: manifest.repository
      ? `${manifest.repository}/releases/download/${manifest.id}-v${manifest.version}/${manifest.id}.zip#sha256=${packagedSha256(id)}`
      : null,
    // What the plugin DECLARES it binds. Published so a reader can compare a plugin's stated purpose
    // against the host capabilities it asks for — a mismatch there is a real signal.
    //
    // NOT a security boundary, and must never be presented as one. docs/30-plugin-sandboxing.md is
    // explicit: a worker_thread is not an OS-level sandbox, and a plugin keeps `require('fs')`,
    // `process` and raw sockets whatever it declares here. `net.allow` gates the host-mediated
    // `ctx.net.fetch`, not the plugin's own outbound traffic. These fields describe intent and the
    // mediated surface; they do not constrain a malicious plugin.
    permissions: manifest.permissions ?? [],
    net: manifest.net ?? null,
    // Route shapes only — an ingress route is a @Public() endpoint once provisioned, so which routes a
    // plugin opens is worth seeing before installing it.
    ingress: Array.isArray(manifest.ingress)
      ? manifest.ingress.map((r) => ({
          route: r.route,
          signature: r.signature?.scheme ?? null,
        }))
      : null,
    // No default: validateManifest has already refused a manifest that omits this, and the host reads
    // it as global only when it is explicitly false — so a default here could only disagree with both.
    sessionScoped: manifest.sessionScoped,
    ...(manifest.i18n ? { i18n: manifest.i18n } : {}),
  };
}

const authorName = (author) => author.replace(/\s*<[^>]*>\s*/, '').trim();

function detailsBlock(e) {
  return [
    '<!-- BEGIN DETAILS (generated by scripts/catalog.mjs — do not edit by hand) -->',
    '| Field | Value |',
    '| ----- | ----- |',
    `| **Identifier** | \`${e.id}\` |`,
    `| **Version** | ${e.version} |`,
    `| **Released** | ${e.releasedAt} |`,
    `| **Status** | ${e.status} |`,
    `| **Author** | ${authorName(e.author)} |`,
    `| **License** | ${e.license} |`,
    `| **Type** | \`${e.type}\` |`,
    `| **Requires OpenWA** | ${e.minOpenWAVersion ? `≥ ${e.minOpenWAVersion}` : 'any'} ${e.testedOpenWAVersion ? `(tested ${e.testedOpenWAVersion})` : '(not yet smoke-tested)'} |`,
    `| **Keywords** | ${e.keywords.join(', ')} |`,
    `| **Repository** | [OpenWA-plugins/${e.id}](${e.homepage ?? e.repoUrl}) |`,
    '<!-- END DETAILS -->',
  ].join('\n');
}

function catalogTable(entries) {
  const rows = entries.map((e) => `| [\`${e.id}\`](./${e.repoPath}) | ${e.description} | ${e.version} | ${e.status} |`);
  return [
    '<!-- BEGIN PLUGIN CATALOG -->',
    '| Plugin | Description | Version | Status |',
    '| ------ | ----------- | ------- | ------ |',
    ...rows,
    '<!-- END PLUGIN CATALOG -->',
  ].join('\n');
}

// Returns the would-be content for a file with one marker region replaced; throws if the marker is absent.
function replaceRegion(path, regex, replacement, label) {
  const current = readFileSync(path, 'utf8');
  if (!regex.test(current)) throw new Error(`${path}: missing ${label} markers`);
  // Function replacer prevents special `$` sequences (`$$`, `$&`, `$'`) in descriptions from corrupting output.
  return current.replace(regex, () => replacement);
}

// Only run when invoked directly. validateManifest is imported by scripts/catalog.test.mjs, and
// importing this module must not rebuild every plugin, which buildEntry does to compute the pin.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
const entries = discoverPlugins().map(buildEntry);

const targets = [
  { path: join(ROOT, 'plugins.json'), next: JSON.stringify(entries, null, 2) + '\n' },
  { path: join(ROOT, 'README.md'), next: replaceRegion(join(ROOT, 'README.md'), CATALOG_RE, catalogTable(entries), 'PLUGIN CATALOG') },
  ...entries.map((e) => {
    const path = join(ROOT, e.id, 'README.md');
    return { path, next: replaceRegion(path, DETAILS_RE, detailsBlock(e), 'DETAILS') };
  }),
];

const stale = targets.filter((t) => !existsSync(t.path) || readFileSync(t.path, 'utf8') !== t.next);

if (CHECK) {
  if (stale.length) {
    console.error('Catalog is out of date. Run `npm run catalog` and commit:');
    for (const t of stale) console.error(`  - ${t.path.replace(ROOT + '/', '')}`);
    process.exit(1);
  }
  console.log(`Catalog up to date (${entries.length} plugin(s)).`);
} else {
  for (const t of stale) writeFileSync(t.path, t.next);
  console.log(`Catalog written (${entries.length} plugin(s)); updated ${stale.length} file(s).`);
}
}
