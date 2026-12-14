import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repository = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const supplemental = ['k2-debugging', 'k3-security', 'k4-evidence', 'k5-personal-agent']
  .map(name => 'benchmarks/' + name + '.test.mjs');

function command(cwd, executable, args) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = spawnSync(executable, args, { cwd, env, maxBuffer: 4 * 1024 * 1024, timeout: 120_000 });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, child.stderr.toString('utf8') || child.stdout.toString('utf8'));
  return child.stdout;
}

async function listFiles(directory, prefix = '') {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const relative = prefix + entry.name;
    if (entry.isDirectory()) files.push(...await listFiles(path.join(directory, entry.name), relative + '/'));
    else {
      assert.ok(entry.isFile(), relative);
      files.push(relative);
    }
  }
  return files;
}

test('clean indexed source installation backs up, verifies and restores all tracked bytes', async t => {
  const base = await mkdtemp(path.join(await realpath(os.tmpdir()), 'personal-agent-v091-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const source = path.join(base, 'Source installation');
  const backup = path.join(base, 'Trial backup');
  const restored = path.join(base, 'Trial restore');
  const paths = [];
  const git = (...args) => command(repository, 'git', ['-c', 'safe.directory=' + repository, ...args]);

  // Read only stage-zero blobs. This keeps untracked files and personal runtime data out
  // and allows validation of an explicitly staged release candidate before committing.
  for (const entry of git('ls-files', '--stage', '-z').toString('utf8').split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const [mode, objectId, stage] = entry.slice(0, tab).split(' ');
    const relative = entry.slice(tab + 1);
    assert.ok(['100644', '100755'].includes(mode) && stage === '0' && /^[a-f0-9]{40,64}$/.test(objectId));
    assert.ok(relative.split('/').every(part => part && part !== '..' && part !== '.' && /^[\w. -]+$/u.test(part)));
    const destination = path.join(source, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, git('cat-file', 'blob', objectId), { flag: 'wx' });
    paths.push(relative);
  }
  assert.ok(paths.includes('tests/github-agent.test.mjs'));
  assert.ok(paths.includes('benchmarks/v091-backup.test.mjs'));

  const cli = (installation, ...args) => JSON.parse(command(base, process.execPath,
    [path.join(installation, 'core', 'cli.mjs'), ...args]).toString('utf8'));
  assert.equal(cli(source, 'backup', 'create', backup).files, paths.length);
  const verified = cli(source, 'backup', 'verify', backup);
  assert.equal(verified.status, 'verified');
  assert.equal(verified.files, paths.length);
  assert.equal(verified.history, false);
  assert.equal(verified.memory, false);
  assert.equal(cli(source, 'backup', 'restore', backup, restored).files, paths.length);
  assert.deepEqual((await listFiles(restored)).sort(), paths.toSorted());
  for (const relative of paths) {
    assert.deepEqual(await readFile(path.join(restored, relative)), await readFile(path.join(source, relative)), relative);
  }
  const doctor = cli(restored, 'doctor', '--format', 'json');
  const { version } = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8'));
  assert.equal(doctor.version, version);
  assert.equal(doctor.config, 'ready');
  assert.equal(doctor.memory, 'missing');
  assert.equal(doctor.ollama, 'not-enabled');

  const output = command(restored, process.execPath,
    ['--test', '--test-reporter=tap', 'tests/*.test.mjs', ...supplemental]).toString('utf8');
  const counts = Object.fromEntries([...output.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)\s*$/gm)]
    .map(([, key, value]) => [key, Number(value)]));
  assert.ok(counts.tests > 0);
  assert.equal(counts.pass, counts.tests);
  for (const key of ['fail', 'cancelled', 'skipped', 'todo']) assert.equal(counts[key], 0, key);
  t.diagnostic(JSON.stringify({ filesMatched: paths.length, restoredTests: counts.tests, version }));
});
