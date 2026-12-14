import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, cp, link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBackup, restoreBackup, verifyBackup } from '../core/local-backup.mjs';
import { checkAgent, probeOllama } from '../core/doctor.mjs';

const cli = fileURLToPath(new URL('../core/cli.mjs', import.meta.url));
const config = { name: 'personal-agent', version: '1.0.0', type: 'module', engines: { node: '>=22' } };

async function fixture(t) {
  const base = await mkdtemp(path.join(await realpath(os.tmpdir()), 'pa-v09-'));
  t.after(() => rm(base, { force: true, recursive: true }));
  const root = path.join(base, 'Dự án thử');
  await mkdir(path.join(root, 'core'), { recursive: true });
  await writeFile(path.join(root, 'core', 'cli.mjs'), '');
  await writeFile(path.join(root, 'package.json'), JSON.stringify(config));
  await writeFile(path.join(root, 'README.md'), 'Tài liệu thử nghiệm.\r\n');
  return { base, root, destination: path.join(base, 'Gói sao lưu') };
}

test('CMD-style arguments with spaces and Vietnamese preserve default JSON and opt-in text', async t => {
  const { root } = await fixture(t);
  const invoke = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  const machine = invoke('task', root, '--kind', 'manifest');
  assert.equal(machine.status, 0, machine.stderr);
  assert.deepEqual(JSON.parse(machine.stdout).facts.manifest, { status: 'ok', moduleType: 'module', nodeEngine: '>=22' });
  const readable = invoke('task', root, '--kind', 'manifest', '--format', 'text');
  assert.equal(readable.status, 0, readable.stderr);
  assert.match(readable.stdout, /Báo cáo host.*\nManifest.*\n.*\nDải Node.js khai báo · >=22/u);
  assert.match(readable.stdout, /Tính nhất quán toàn repository · chưa xác định/u);
  const installed = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(invoke('--version').stdout.trim(), installed.version);
  assert.equal(invoke('doctor', '--backend', 'cloud').status, 2);
});

test('doctor leaves absent memory untouched and distinguishes mock, invalid config and bad memory', async t => {
  const { root } = await fixture(t);
  const result = await checkAgent(root, 'mock', () => assert.fail('mock must stay offline'));
  assert.equal(result.version, config.version);
  assert.equal(result.memory, 'missing');
  assert.equal(result.ollama, 'not-enabled');
  await assert.rejects(access(path.join(root, 'memory')), { code: 'ENOENT' });
  await writeFile(path.join(root, 'package.json'), '{}');
  await mkdir(path.join(root, 'memory', 'knowledge'), { recursive: true });
  await writeFile(path.join(root, 'memory', 'knowledge', 'records.json'), '{bad');
  const invalid = await checkAgent(root, 'mock');
  assert.equal(invalid.config, 'invalid');
  assert.equal(invalid.memory, 'invalid');
});

test('maintenance CLI runs offline from a separate installation and restores a usable copy', async t => {
  const { base, root, destination } = await fixture(t);
  for (const component of ['core', 'models', 'tools']) {
    await cp(fileURLToPath(new URL('../' + component, import.meta.url)), path.join(root, component), {
      recursive: true,
      filter: async filename => (await lstat(filename)).isDirectory() || filename.endsWith('.mjs')
    });
  }
  const invoke = (installation, ...args) => {
    const result = spawnSync(process.execPath, [path.join(installation, 'core', 'cli.mjs'), ...args], {
      encoding: 'utf8', cwd: base
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.equal(invoke(root, 'doctor', '--format', 'json').ollama, 'not-enabled');
  assert.equal(invoke(root, 'backup', 'create', destination).status, 'created');
  assert.equal(invoke(root, 'backup', 'verify', destination).status, 'verified');
  const trial = path.join(base, 'Agent restore trial');
  assert.equal(invoke(root, 'backup', 'restore', destination, trial).status, 'restored');
  assert.equal(invoke(trial, 'doctor', '--format', 'json').version, config.version);
});

test('doctor probes only GET tags and distinguishes missing model, bad response and offline', async t => {
  let body = { models: [] };
  const server = createServer((request, response) => {
    assert.equal(request.method, 'GET');
    assert.equal(request.url, '/api/tags');
    response.end(JSON.stringify(body));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { if (server.listening) server.close(); });
  const { port } = server.address();
  assert.equal(await probeOllama(port), 'model-missing');
  body = { models: [{ name: 'qwen3:4b-instruct' }] };
  assert.equal(await probeOllama(port), 'ready');
  body = { models: [{}] };
  assert.equal(await probeOllama(port), 'unexpected-response');
  await new Promise(resolve => server.close(resolve));
  assert.equal(await probeOllama(port), 'unavailable');
});

test('default backup excludes private paths and restores bytes only into a new directory', async t => {
  const { base, root, destination } = await fixture(t);
  await mkdir(path.join(root, 'memory', 'knowledge'), { recursive: true });
  await writeFile(path.join(root, 'memory', 'knowledge', 'records.json'), 'private notes');
  await mkdir(path.join(root, 'models'));
  await writeFile(path.join(root, 'models', 'sample.gguf'), 'weights');
  await writeFile(path.join(root, '.env'), 'fixture credential');
  await mkdir(path.join(root, 'knowledge'));
  await writeFile(path.join(root, 'knowledge', 'Tiếng Việt.md'), 'Nội dung √');
  const releaseManifest = '0123456789abcdef'.repeat(4) + '  desktop/AgentWindow.cs\n';
  await mkdir(path.join(root, 'desktop'));
  await writeFile(path.join(root, 'desktop', 'trusted-release.sha256'), releaseManifest);
  const created = await createBackup({ root, destination });
  assert.equal(created.files, 5);
  assert.equal(created.memory, false);
  assert.equal((await verifyBackup(destination)).status, 'verified');
  await assert.rejects(restoreBackup({ root, directory: destination, destination: root }), /nằm ngoài/u);
  await assert.rejects(createBackup({ root, destination }), /đã tồn tại/u);
  const fresh = path.join(base, 'Bản thử');
  await restoreBackup({ root, directory: destination, destination: fresh });
  await assert.rejects(restoreBackup({ root, directory: destination, destination: fresh }), /đã tồn tại/u);
  assert.equal(await readFile(path.join(fresh, 'README.md'), 'utf8'), 'Tài liệu thử nghiệm.\r\n');
  assert.equal(await readFile(path.join(fresh, 'knowledge', 'Tiếng Việt.md'), 'utf8'), 'Nội dung √');
  assert.equal(await readFile(path.join(fresh, 'desktop', 'trusted-release.sha256'), 'utf8'), releaseManifest);
  for (const name of ['.env', 'models', 'memory']) await assert.rejects(access(path.join(fresh, name)), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(root, 'memory', 'knowledge', 'records.json'), 'utf8'), 'private notes');
});

test('explicit memory and pre-reviewed Git bundle round-trip in a full package', async t => {
  const { base, root, destination } = await fixture(t);
  const snapshot = '{"schemaVersion":1,"records":[]}\n';
  await mkdir(path.join(root, 'memory', 'knowledge'), { recursive: true });
  await writeFile(path.join(root, 'memory', 'knowledge', 'records.json'), snapshot);
  const git = (...args) => {
    const result = spawnSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + path.join(base, 'no-hooks'), ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q');
  git('add', '--', 'README.md');
  git('commit', '-qm', 'Fixture');
  const head = git('rev-parse', 'HEAD');
  const bundle = path.join(base, 'History.bundle');
  git('bundle', 'create', bundle, '--all');
  await createBackup({ root, destination, includeMemory: true, gitBundle: bundle });
  const verified = await verifyBackup(destination);
  assert.equal(verified.history, true);
  assert.equal(verified.memory, true);
  const restored = path.join(base, 'Recovered');
  await restoreBackup({ root, directory: destination, destination: restored });
  assert.equal(await readFile(path.join(restored, 'memory', 'knowledge', 'records.json'), 'utf8'), snapshot);
  const cloned = path.join(base, 'Restored history');
  git('clone', '--no-checkout', path.join(restored, 'history.bundle'), cloned);
  assert.equal(git('-C', cloned, 'rev-parse', 'HEAD'), head);
});

test('verify rejects modified or missing blobs, traversal, aliases and linked files before restore', async t => {
  const { base, root, destination } = await fixture(t);
  await createBackup({ root, destination });
  const manifest = path.join(destination, 'manifest.json');
  const original = await readFile(manifest, 'utf8');
  const blob = path.join(destination, 'data', '00000');
  const payload = await readFile(blob);
  const changed = Buffer.from(payload);
  changed[0] ^= 1;
  await writeFile(blob, changed);
  await assert.rejects(verifyBackup(destination), /checksum/u);
  await rm(blob);
  await assert.rejects(verifyBackup(destination), /thiếu dữ liệu/u);
  const other = path.join(base, 'external');
  await writeFile(other, payload);
  await link(other, blob);
  await assert.rejects(verifyBackup(destination), /liên kết/u);
  await rm(blob);
  await writeFile(blob, payload);
  for (const name of ['knowledge/../escape.md', 'knowledge/CON.md', 'knowledge/windows:stream.md', 'core/CLI.mjs']) {
    const modified = JSON.parse(original);
    modified.files.push({ ...modified.files[0], path: name });
    await writeFile(manifest, JSON.stringify(modified));
    const fresh = path.join(base, 'reject target');
    await assert.rejects(restoreBackup({ root, directory: destination, destination: fresh }), /đường dẫn|Đường dẫn/u);
    await assert.rejects(access(fresh), { code: 'ENOENT' });
  }
  await writeFile(manifest, original);
  const data = path.join(destination, 'data');
  const moved = path.join(base, 'moved');
  await rename(data, moved);
  await symlink(moved, data, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(verifyBackup(destination), /symlink or junction/u);
});

test('a credential marker stops backup publication and a linked destination parent is refused', async t => {
  const { base, root, destination } = await fixture(t);
  await writeFile(path.join(root, 'README.md'), ['password', ' = ', 'fixture-secret-value'].join(''));
  await assert.rejects(createBackup({ root, destination }), /dấu hiệu bí mật/u);
  await assert.rejects(access(path.join(destination, 'manifest.json')), { code: 'ENOENT' });
  const fixtureToken = 'sk-test-' + 'fake123456789012345678';
  const tokenDestination = path.join(base, 'Marker fixture backup');
  await writeFile(path.join(root, 'README.md'), 'Fixture token written at runtime: ' + fixtureToken);
  await assert.rejects(createBackup({ root, destination: tokenDestination }), /dấu hiệu bí mật/u);
  await assert.rejects(access(path.join(tokenDestination, 'manifest.json')), { code: 'ENOENT' });
  const alias = path.join(base, 'alias');
  await mkdir(path.join(base, 'parent'));
  await symlink(path.join(base, 'parent'), alias, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(createBackup({ root, destination: path.join(alias, 'escaped') }), /symlink or junction/u);
  await assert.rejects(access(path.join(base, 'parent', 'escaped')), { code: 'ENOENT' });
});
