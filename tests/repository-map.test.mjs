import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildRepositoryMap } from '../tools/repository-map.mjs';

const cli = fileURLToPath(new URL('../core/cli.mjs', import.meta.url));

async function fixture(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'repo map '));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, contents] of Object.entries(files)) {
    const target = path.join(root, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, contents);
  }
  return root;
}

test('maps declared entrypoints, inferred test names and static JS/TS edges through the CLI', async t => {
  const root = await fixture(t, {
    'package.json': '{"main":"./run.mjs","bin":{"tool":"bin/runner"}}',
    'bin/runner': '',
    'run.mjs': "#!/usr/bin/env node\nimport { start as run } from './src/main.js';\nrun();",
    'src/main.js': "export { worker } from './worker.ts';",
    'src/worker.ts': "import type { Model } from './model.d.ts'\nimport { type Input, process } from './api.ts'\n",
    'src/model.d.ts': '',
    'src/api.ts': '',
    'tests/main.test.mjs': "import '../run.mjs';",
    'README.md': 'fixture'
  });
  const result = spawnSync(process.execPath, [cli, 'map', root], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.ok(Buffer.byteLength(result.stdout) <= report.maxBytes);
  assert.equal(report.kind, 'repository-map');
  assert.deepEqual(report.files.slice(0, 3), [
    { path: 'run.mjs', role: 'entrypoint', basis: 'package.json#main' },
    { path: 'bin/runner', role: 'entrypoint', basis: 'package.json#bin' },
    { path: 'package.json', role: 'manifest', basis: 'filename' }
  ]);
  assert.ok(report.files.some(file => file.path === 'tests/main.test.mjs' && file.role === 'test'));
  assert.deepEqual(report.imports, [
    { from: 'run.mjs', to: 'src/main.js', kind: 'import', names: ['start'] },
    { from: 'src/main.js', to: 'src/worker.ts', kind: 'export', names: ['worker'] },
    { from: 'tests/main.test.mjs', to: 'run.mjs', kind: 'import' },
    { from: 'src/worker.ts', to: 'src/api.ts', kind: 'import', names: ['Input', 'process'] },
    { from: 'src/worker.ts', to: 'src/model.d.ts', kind: 'import', names: ['Model'] }
  ]);
  assert.deepEqual(report, await buildRepositoryMap(root));
});

test('ignores ambiguous, external and non-leading imports without executing source', async t => {
  const root = await fixture(t, {
    'main.ts': [
      '/* import "./bait.ts"; */',
      'import "./present.ts";',
      'import ignored from "https://example.invalid/secret";',
      'import "./present";',
      'import "./missing.ts";',
      'import "../outside.ts";',
      'const template = \`',
      'import "./bait.ts";',
      '\`;',
      'import "./after.ts";',
      'throw new Error("fixture must never execute");'
    ].join('\n'),
    'present.ts': '',
    'bait.ts': '',
    'after.ts': ''
  });
  const report = await buildRepositoryMap(root);
  assert.deepEqual(report.imports, [{ from: 'main.ts', to: 'present.ts', kind: 'import' }]);
  assert.doesNotMatch(JSON.stringify(report), /example\.invalid|fixture must never execute/);
});

test('omits sensitive names, excluded directories, links and over-limit source contents', async t => {
  const root = await fixture(t, {
    'main.ts': 'import "./src/lib.ts";\nimport "./myApiKeys.ts";\nimport "./linked.ts";',
    'myApiKeys.ts': 'private fixture',
    '.env.ts': '',
    'backups/hidden.ts': '',
    'projects/private.ts': '',
    'node_modules/hidden.ts': '',
    'src/lib.ts': '',
    'big.ts': 'import "./src/lib.ts";\n' + ' '.repeat(128 * 1024)
  });
  const outside = await fixture(t, { 'outside.ts': 'import "./src/lib.ts";' });
  await symlink(outside, path.join(root, 'external'), process.platform === 'win32' ? 'junction' : 'dir');
  await link(path.join(outside, 'outside.ts'), path.join(root, 'linked.ts'));
  const original = await readFile(path.join(root, 'main.ts'));
  const before = (await readdir(root)).sort();
  const report = await buildRepositoryMap(root);
  assert.doesNotMatch(JSON.stringify(report), /myApiKeys|\.env|backups|projects|node_modules|linked|outside|private fixture/);
  assert.equal(report.scan.sourcesRead, 2);
  assert.deepEqual(report.imports, [{ from: 'main.ts', to: 'src/lib.ts', kind: 'import' }]);
  assert.deepEqual(await readFile(path.join(root, 'main.ts')), original);
  assert.deepEqual((await readdir(root)).sort(), before);
});

test('enforces byte and depth bounds and keeps repeatable high-priority entries', async t => {
  const files = {
    'package.json': '{invalid',
    'main.ts': 'import "./z.ts";',
    'z.ts': '',
    'a/b/c/d/e/deep.ts': ''
  };
  for (let i = 0; i < 32; i++) files['file-' + i + '.ts'] = '';
  const root = await fixture(t, files);
  const run = (...extra) => spawnSync(process.execPath, [cli, 'map', root, ...extra], { encoding: 'utf8' });
  const first = run('--max-bytes', '512');
  assert.equal(first.status, 0, first.stderr);
  assert.ok(Buffer.byteLength(first.stdout) <= 512);
  assert.equal(first.stdout, run('--max-bytes', '512').stdout);
  const report = JSON.parse(first.stdout);
  assert.equal(report.scan.inventoryLimited, true);
  assert.equal(report.outputLimited, true);
  assert.doesNotMatch(first.stdout, /deep\.ts/);
  assert.ok(report.files.some(file => file.path === 'package.json'));
  assert.ok(report.imports.some(edge => edge.from === 'main.ts' && edge.to === 'z.ts'));
  assert.equal(run('--max-bytes', '511').status, 2);
  assert.equal(run('--max-bytes', 'not-a-number').status, 2);
});

test('uses root exports as evidence and identifies tsd tests', async t => {
  const root = await fixture(t, {
    'package.json': '{"exports":{"types":"./public.d.ts","default":"./entry.js"}}',
    'entry.js': '',
    'public.d.ts': '',
    'index.test-d.ts': 'import "./entry.js";',
    'helper.js': ''
  });
  const first = await buildRepositoryMap(root);
  assert.deepEqual(first.files.find(file => file.path === 'entry.js'), {
    path: 'entry.js', role: 'entrypoint', basis: 'package.json#exports.default'
  });
  assert.deepEqual(first.files.find(file => file.path === 'public.d.ts'), {
    path: 'public.d.ts', role: 'types', basis: 'package.json#exports.types'
  });
  assert.deepEqual(first.files.find(file => file.path === 'index.test-d.ts'), {
    path: 'index.test-d.ts', role: 'test', basis: 'filename'
  });

  const manifest = path.join(root, 'package.json');
  for (const [exports, basis] of [
    ['./entry.js', 'package.json#exports'],
    [{ '.': './entry.js', './helper': './helper.js' }, 'package.json#exports["."]'],
    [{ './helper': './helper.js' }, 'extension'],
    [{ default: './sub/../entry.js', types: '../public.d.ts' }, 'extension']
  ]) {
    await writeFile(manifest, JSON.stringify({ exports }));
    const report = await buildRepositoryMap(root);
    assert.equal(report.files.find(file => file.path === 'entry.js').basis, basis);
    assert.equal(report.files.find(file => file.path === 'helper.js').role, 'module');
    assert.equal(report.files.find(file => file.path === 'public.d.ts').role, 'module');
  }
});
