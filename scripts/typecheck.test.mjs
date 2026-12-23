// `npm run typecheck` has to read types/openwa.d.ts as well. With `skipLibCheck` on, TypeScript skips every
// .d.ts file: a type name misspelled there is reported nowhere and becomes `any` in every plugin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

test('the type check reports a wrong type in a declaration file', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'openwa-typecheck-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'broken.d.ts');
  writeFileSync(file, 'export interface Broken { kind: NoSuchType }\n');

  const { config } = ts.readConfigFile(fileURLToPath(new URL('../tsconfig.json', import.meta.url)), ts.sys.readFile);
  const { options } = ts.convertCompilerOptionsFromJson(config.compilerOptions, dir);
  const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram([file], { ...options, types: [] }));
  assert.deepEqual(diagnostics.map((d) => basename(d.file?.fileName ?? '')), ['broken.d.ts']);
});
