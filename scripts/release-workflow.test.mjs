// Runs the shell of release.yml's own steps. Nothing else runs it before a tag is pushed, and a mistake there is
// a release that does not exist or that nobody can download, with the catalog already pointing at it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');

// A step's `run: |` block without its indentation, which is what the runner hands to bash.
function runBlock(step) {
  const at = workflow.indexOf(`- name: ${step}\n`);
  assert.notEqual(at, -1, `release.yml has no step "${step}"`);
  const lines = workflow.slice(at).split('\n');
  const start = lines.findIndex((line) => line.trim() === 'run: |') + 1;
  const indent = lines[start].search(/\S/);
  const length = lines.slice(start).findIndex((line) => line.trim() !== '' && line.search(/\S/) < indent);
  return lines.slice(start, length === -1 ? undefined : start + length).map((line) => line.slice(indent)).join('\n');
}

function run(t, step, files, env) {
  const cwd = mkdtempSync(join(tmpdir(), 'openwa-release-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), text, { mode: name === 'bin/gh' ? 0o755 : 0o644 });
  }
  const result = spawnSync('bash', ['-e', '-c', runBlock(step)], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, PATH: join(cwd, 'bin') + delimiter + process.env.PATH, ...env },
  });
  const read = (name) => (existsSync(join(cwd, name)) ? readFileSync(join(cwd, name), 'utf8') : '');
  return { status: result.status, output: result.stdout + result.stderr, read };
}

test('the tag step takes every plugin id the catalog takes', (t) => {
  const resolve = (tag) =>
    run(t, 'Resolve plugin id + version from tag', { 'faq-bot/manifest.json': '{}', 'Demo_Bot.2/manifest.json': '{}' }, {
      GITHUB_REF_NAME: tag,
      GITHUB_ENV: 'env',
    });

  assert.equal(resolve('faq-bot-v0.2.32').read('env'), 'PLUGIN_ID=faq-bot\nPLUGIN_VERSION=0.2.32\n');
  assert.equal(resolve('Demo_Bot.2-v1.0.0').read('env'), 'PLUGIN_ID=Demo_Bot.2\nPLUGIN_VERSION=1.0.0\n');
  for (const tag of ['-faq-bot-v1.0.0', 'faq-bot-v1.0', 'faq-bot-v1.0.0-rc.1', 'faq..bot-v1.0.0', 'other-v1.0.0', 'faq bot-v1.0.0']) {
    const { status, read } = resolve(tag);
    assert.equal(status, 1, `${tag} must be refused`);
    assert.equal(read('env'), '', tag);
  }
});

// Stand-in for the gh commands of the release step, over a list of releases in $GH_STATE. As with the real one,
// `view` also finds a draft, and `create` refuses a tag that has a published release.
const GH = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const [group, command, tag, ...rest] = process.argv.slice(2);
const option = (name) => rest[rest.indexOf(name) + 1];
const fail = (text) => { console.error(text); process.exit(1); };
let releases = JSON.parse(fs.readFileSync(process.env.GH_STATE, 'utf8'));
const release = releases.find((r) => r.tag === tag);

if (group + ' ' + command + ' ' + tag === 'api --method DELETE') {
  releases = releases.filter((r) => rest[0] !== 'repos/owner/repo/releases/' + r.databaseId);
} else if (command === 'view') {
  if (!release) fail('release not found');
  if (rest.includes('--jq')) {
    const [, test, yes, no] = /^if \.(\w+) then \.(\w+) else "(\w+)" end$/.exec(option('--jq'));
    console.log(release[test] ? release[yes] : no);
  }
} else if (command === 'download') {
  const name = option('--pattern');
  if (!(name in release.assets)) fail('no assets match the file pattern');
  fs.mkdirSync(option('--dir'));
  fs.writeFileSync(option('--dir') + '/' + name, release.assets[name]);
} else if (command === 'create') {
  if (release && !release.isDraft) fail('a release with the same tag name already exists: ' + tag);
  const files = rest.slice(0, rest.indexOf('--title'));
  const assets = Object.fromEntries(files.map((name) => [name, fs.readFileSync(name, 'utf8')]));
  releases.push({ databaseId: 900, tag, isDraft: false, notes: fs.readFileSync(option('--notes-file'), 'utf8'), assets });
}
fs.writeFileSync(process.env.GH_STATE, JSON.stringify(releases));
`;

test('the release step ends with a public release of this build, or fails', (t) => {
  const tag = 'demo-v1.0.0';
  const assets = { 'demo.zip': 'this build', 'demo.zip.sha256': 'its digest' };
  const release = (before) => {
    const { status, output, read } = run(
      t,
      'Create GitHub Release',
      { 'bin/gh': GH, 'releases.json': JSON.stringify(before), 'notes.md': 'the notes', ...assets },
      { GITHUB_REF_NAME: tag, GITHUB_REPOSITORY: 'owner/repo', GH_STATE: 'releases.json', PLUGIN_ID: 'demo', PLUGIN_VERSION: '1.0.0' },
    );
    return { status, output, after: JSON.parse(read('releases.json')) };
  };
  const other = { databaseId: 1, tag: 'other-v1.0.0', isDraft: true, assets: {} };
  const created = { databaseId: 900, tag, isDraft: false, notes: 'the notes', assets };

  // A run killed before the publish call leaves a draft, with all of its files or with some.
  const draft = { databaseId: 2, tag, isDraft: true, notes: 'the notes', assets };
  for (const [label, before] of [
    ['no release yet', [other]],
    ['a complete draft', [other, draft]],
    ['a draft without its files', [other, { ...draft, assets: {} }]],
  ]) {
    const { status, output, after } = release(before);
    assert.equal(status, 0, `${label}: ${output}`);
    assert.deepEqual(after, [other, created], label);
  }

  // What is published stays as it is: the same bytes need nothing, other bytes are an error.
  const published = { ...draft, isDraft: false };
  for (const [before, expected] of [
    [published, 0],
    [{ ...published, assets: { ...assets, 'demo.zip': 'another build' } }, 1],
  ]) {
    const { status, output, after } = release([before]);
    assert.equal(status, expected, output);
    assert.deepEqual(after, [before]);
  }
});
