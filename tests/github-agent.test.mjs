import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeRepository, createRepositoryScope } from '../tools/github-agent.mjs';
import { buildRepositoryMap } from '../tools/repository-map.mjs';

const cli = fileURLToPath(new URL('../core/cli.mjs', import.meta.url));

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'personal agent '));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('CLI inventories a Node repository and never runs fixture scripts', async t => {
  const root = await fixture(t);
  for (const dir of ['src', '.git', '.github/workflows', 'node_modules']) {
    await mkdir(path.join(root, dir), { recursive: true });
  }
  await writeFile(path.join(root, 'src', 'main.ts'), '');
  await writeFile(path.join(root, 'node_modules', 'ignored.py'), '');
  await writeFile(path.join(root, 'package-lock.json'), '{}');
  await writeFile(path.join(root, 'Dockerfile'), '');
  await writeFile(path.join(root, 'package.json'), JSON.stringify({
    dependencies: { sample: '^1.2.3', elsewhere: 'https://example.invalid/fixture' },
    scripts: {
      postinstall: 'node -e "require(\'fs\').writeFileSync(\'ran.txt\', \'\')"',
      start: 'node local.mjs', test: 'node --test'
    }
  }));
  const result = spawnSync(process.execPath, [cli, 'analyze', root], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.structure.directories, ['.github', 'src']);
  assert.deepEqual(report.languages, [{ name: 'TypeScript', files: 1 }]);
  assert.deepEqual(report.technologies, ['Docker', 'Git', 'GitHub Actions', 'Node.js']);
  assert.deepEqual(report.commands, {
    manager: 'npm', basis: 'lockfile', install: 'npm ci', run: 'npm run start', test: 'npm run test'
  });
  assert.deepEqual(report.manifest.dependencies.dependencies, [
    { name: 'elsewhere', kind: 'unclassified' }, { name: 'sample', version: '^1.2.3' }
  ]);
  for (const code of ['unusual-dependency-source', 'lifecycle-script', 'shell-or-evaluation',
    'container-configuration', 'workflow-present']) {
    assert.ok(report.risks.some(risk => risk.code === code), code);
  }
  assert.ok(!result.stdout.includes('example.invalid'));
  assert.ok(!existsSync(path.join(root, 'ran.txt')));
  assert.deepEqual(report, await analyzeRepository(root));
});

test('reports missing manifest while recognizing Python', async t => {
  const root = await fixture(t);
  await writeFile(path.join(root, 'pyproject.toml'), '[project]');
  await writeFile(path.join(root, 'main.py'), '');
  const report = await analyzeRepository(root);
  assert.deepEqual(report.manifest, { status: 'missing' });
  assert.deepEqual(report.technologies, ['Python']);
  assert.equal(report.commands, null);
});

test('handles malformed, non-object and oversized manifests', async t => {
  const root = await fixture(t);
  for (const [contents, expected] of [
    ['{"bad":', 'invalid'], ['[]', 'invalid'], [' '.repeat(256 * 1024 + 1), 'too-large']
  ]) {
    await writeFile(path.join(root, 'package.json'), contents);
    const report = await analyzeRepository(root);
    assert.equal(report.manifest.status, expected);
    assert.equal(report.commands, null);
    assert.ok(report.risks.some(risk => risk.code === 'manifest-' + expected));
  }
});

test('flags conflicting managers and omits the npm placeholder test', async t => {
  const root = await fixture(t);
  const manifest = path.join(root, 'package.json');
  const scripts = { dev: 'node app.mjs', test: 'echo "Error: no test specified" && exit 1' };
  await writeFile(manifest, JSON.stringify({ scripts }));
  const report = await analyzeRepository(root);
  assert.equal(report.commands.run, 'npm run dev');
  assert.equal(report.commands.test, null);
  await writeFile(manifest, JSON.stringify({ packageManager: 'pnpm@10.0.0', scripts }));
  await writeFile(path.join(root, 'yarn.lock'), '');
  assert.equal((await analyzeRepository(root)).commands, null);
});

test('skips linked directories and hard-linked manifests', async t => {
  const root = await fixture(t);
  const other = await fixture(t);
  const source = path.join(other, 'sample.json');
  await writeFile(source, '{}');
  await writeFile(path.join(other, 'outside.py'), '');
  await symlink(other, path.join(root, 'external'), process.platform === 'win32' ? 'junction' : 'dir');
  await link(source, path.join(root, 'package.json'));
  const report = await analyzeRepository(root);
  assert.equal(report.manifest.status, 'skipped');
  assert.deepEqual(report.languages, []);
  assert.ok(report.risks.some(risk => risk.code === 'links-skipped'));
});

test('rejects remote and invalid CLI arguments', async () => {
  await assert.rejects(analyzeRepository('//example.invalid/share'), /local directory/);
  await assert.rejects(analyzeRepository('https://example.invalid/repo'), /local directory/);
  const invalid = spawnSync(process.execPath, [cli, 'analyze'], { encoding: 'utf8' });
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stdout, '');
});

test('reports declared Node version and module type without leaking arbitrary manifest values', async t => {
  const root = await fixture(t);
  const manifest = path.join(root, 'package.json');
  await writeFile(manifest, JSON.stringify({ type: 'module', engines: { node: '>=20' } }));
  assert.deepEqual((await analyzeRepository(root)).manifest.runtime, {
    moduleType: 'module', nodeEngine: '>=20'
  });
  await writeFile(manifest, JSON.stringify({
    type: 'commonjs', engines: { node: 'https://example.invalid/opaque' }
  }));
  assert.deepEqual((await analyzeRepository(root)).manifest.runtime, { moduleType: 'commonjs' });
});

test('limits pretty-printed analyze JSON while preserving commands and reporting exact omissions', async t => {
  const root = await fixture(t);
  const scripts = { dev: 'node main.js', predev: 'node setup.js' };
  for (let i = 0; i < 4998; i++) scripts['job-' + i] = 'echo sample';
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ scripts }));
  const cliResult = spawnSync(process.execPath, [cli, 'analyze', root], { encoding: 'utf8' });
  assert.equal(cliResult.status, 0, cliResult.stderr);
  const report = JSON.parse(cliResult.stdout);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.maxBytes, 65536);
  assert.equal(report.outputLimited, true);
  assert.ok(Buffer.byteLength(cliResult.stdout) <= report.maxBytes);
  assert.equal(report.manifest.scripts.length + report.omitted['manifest.scripts'], 5000);
  assert.equal(report.commands.run, 'npm run dev');
  assert.ok(report.manifest.scripts.some(script => script.name === 'predev'));
  assert.ok(report.risks.some(risk => risk.code === 'lifecycle-script' && risk.script === 'predev'));
  assert.deepEqual(report, await analyzeRepository(root));
});

test('applies the analyze byte limit even when root markers dominate the report', async t => {
  const root = await fixture(t);
  for (let i = 0; i < 700; i++) {
    await writeFile(path.join(root, 'marker-' + i + '-' + 'x'.repeat(80) + '.csproj'), '');
  }
  const report = await analyzeRepository(root);
  assert.ok(Buffer.byteLength(JSON.stringify(report, null, 2) + '\n') <= report.maxBytes);
  assert.equal(report.outputLimited, true);
  assert.equal(report.rootMarkers.length + report.omitted.rootMarkers, 700);
  assert.equal(report.structure.rootListingTruncated, true);
});

test('both tools suppress sensitive path names and skip nested projects and other data directories', async t => {
  const root = await fixture(t);
  for (const dir of ['projects/child', 'backups', 'memory', 'models', 'api-key-staging']) {
    await mkdir(path.join(root, dir), { recursive: true });
    await writeFile(path.join(root, dir, 'nested.py'), '');
  }
  await writeFile(path.join(root, 'myApiKey.js'), '');
  const fixtureToken = 'sk-test-' + 'fake123456789012345678';
  await writeFile(path.join(root, fixtureToken + '.js'), '');
  await writeFile(path.join(root, 'main.js'), '');
  await writeFile(path.join(root, 'projects/child/package.json'), '{}');
  await writeFile(path.join(root, 'package.json'), JSON.stringify({
    scripts: { 'build:web': 'echo fixture', 'print:apiKey': 'curl ignored', 'do%untrusted': 'echo fixture' },
    dependencies: { '@scope/pkg': '^1.2.3', '@api-keys/fake': {}, 'https://example.invalid/opaque': '*' }
  }));
  const report = await analyzeRepository(root);
  const map = await buildRepositoryMap(root);
  for (const result of [report, map]) {
    assert.doesNotMatch(JSON.stringify(result),
      /api.?key|sk-test|projects|backups|memory|models|nested\.py|do%untrusted|example\.invalid/i);
  }
  assert.deepEqual(report.languages, [{ name: 'JavaScript', files: 1 }]);
  assert.deepEqual(map.files.map(file => file.path), ['package.json', 'main.js']);
  assert.deepEqual(report.manifest.dependencies.dependencies, [{ name: '@scope/pkg', version: '^1.2.3' }]);
  assert.deepEqual(report.manifest.scripts.map(script => script.name), ['build:web']);
  assert.ok(report.risks.some(risk => risk.code === 'manifest-names-filtered' && risk.count === 4));
  assert.equal((await analyzeRepository(path.join(root, 'projects/child'))).manifest.status, 'ok');
});

test('GitHub legacy omits cookie names from inventory and npm metadata without reading their content', async t => {
  const root = await fixture(t);
  await writeFile(path.join(root, 'cookies.js'), 'SYNTHETIC_PRIVATE_ENTRY');
  await writeFile(path.join(root, 'cookiecutter.js'), '');
  await writeFile(path.join(root, 'package.json'), JSON.stringify({
    scripts: { 'export:cookies': 'echo synthetic', test: 'node cookiecutter.js' },
    dependencies: { '@local/cookie': '1.0.0', '@local/cookiecutter': '1.0.0' },
  }));
  const report = await analyzeRepository(root);
  const map = await buildRepositoryMap(root);
  assert.deepEqual(map.files.map(file => file.path).sort(), ['cookiecutter.js', 'package.json']);
  assert.deepEqual(report.manifest.scripts.map(script => script.name), ['test']);
  assert.deepEqual(report.manifest.dependencies.dependencies.map(item => item.name), ['@local/cookiecutter']);
  assert.doesNotMatch(JSON.stringify([report, map]), /cookies\.js|export:cookies|SYNTHETIC_PRIVATE_ENTRY/u);
});

test('warns about standard lifecycle events and paired pre/post names without guessing orphan hooks', async t => {
  const root = await fixture(t);
  const hooks = ['predev', 'postdev', 'prepack', 'postpack', 'prepublishOnly', 'dependencies', 'postversion', 'prerestart'];
  const scripts = Object.fromEntries([...hooks, 'dev', 'preview', 'preorphan', 'prepareSomething']
    .map(name => [name, 'echo fixture']));
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ scripts }));
  const report = await analyzeRepository(root);
  assert.deepEqual(report.risks.filter(risk => risk.code === 'lifecycle-script').map(risk => risk.script), hooks.sort());
});

test('a trusted scope rejects prefix siblings and parent symlinks or junctions for both tools', async t => {
  const base = await fixture(t);
  const allowed = path.join(base, 'approved');
  const outside = path.join(base, 'approved-other');
  await mkdir(path.join(allowed, 'repo'), { recursive: true });
  await mkdir(path.join(outside, 'nested'), { recursive: true });
  await writeFile(path.join(allowed, 'repo', 'package.json'), '{}');
  const alias = path.join(allowed, 'alias');
  await symlink(outside, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const scope = await createRepositoryScope(allowed);
  for (const tool of [analyzeRepository, buildRepositoryMap]) {
    const valid = await tool('repo', { scope });
    assert.ok(valid.manifest?.status === 'ok' || valid.files.some(file => file.path === 'package.json'));
    await assert.rejects(tool(outside, { scope }), /outside the allowed root/);
    await assert.rejects(tool('../approved-other', { scope }), /outside the allowed root/);
    await assert.rejects(tool('alias/nested', { scope }), /symlink or junction/);
    await assert.rejects(tool(path.join(alias, 'nested')), /symlink or junction/);
    await assert.rejects(tool(outside, { scope: { root: outside } }), /trusted repository scope/);
  }
  await assert.rejects(createRepositoryScope(path.join(alias, 'nested')), /symlink or junction/);
  const denied = spawnSync(process.execPath, [cli, 'map', 'alias/nested', '--allowed-root', allowed], { encoding: 'utf8' });
  assert.equal(denied.status, 1);
  assert.equal(denied.stdout, '');
  const accepted = spawnSync(process.execPath,
    [cli, 'map', 'repo', '--allowed-root', allowed, '--max-bytes', '512'], { encoding: 'utf8' });
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(JSON.parse(accepted.stdout).maxBytes, 512);
});
