import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { previewFileBackup } from '../core/file-backup.mjs';
import { validateRepositoryAction, toolCatalog } from '../core/tool-contract.mjs';
import { createApprovalDryRun } from '../tools/approval-dry-run.mjs';

const installation = fileURLToPath(new URL('../', import.meta.url));
const original = Buffer.from('Personal Agent fixture\nTiếng Việt\n');
const hash = buffer => createHash('sha256').update(buffer).digest('hex');
const trial = plan => createApprovalDryRun(plan, { clock: () => 1, expiresAt: 2 });

async function fixture(t, parent) {
  const base = await mkdtemp(path.join(await realpath(parent), 'PersonalAgent-trial-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  return base;
}

test('file selection rejects traversal, credentials, devices, streams and network paths before inspection', async () => {
  for (const selected of ['one.txt', 'C:one.txt', 'C:\\a\\..\\one.txt', '\\\\host\\share\\one.txt',
    '\\\\?\\C:\\public\\file.txt', 'C:\\work\\t.txt:x.txt', 'C:\\work\\CON.pdf', 'D:\\a.\\b.txt',
    'D:\\abc~1\\b.txt', 'D:\\work\\.env.txt', 'D:\\work\\id_rsa.txt', 'D:\\work\\privateKey.csv',
    'C:\\Windows\\doc.txt', 'D:\\ProgramData\\doc.txt', 'D:\\work\\key.pem', 'D:\\backups\\makefun\\a.md']) {
    assert.equal((await previewFileBackup(selected)).code, 'source-outside-policy', selected);
  }
  const invalid = spawnSync(process.execPath, [path.join(installation, 'core/cli.mjs'), 'files', 'backup',
    'D:\\Work\\note.txt', '--yes'], { encoding: 'utf8' });
  assert.equal(invalid.status, 2);
});

test('model catalog rejects the file action even with forged catalog metadata', () => {
  const catalog = toolCatalog(['analyze', 'map']);
  for (const name of ['files', 'backup-one-file', 'files backup']) {
    assert.equal(validateRepositoryAction(name, { consent: true }, [...catalog, { name }]), 'unknown-tool');
  }
});

function cli(location, args, input = '') {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [...(args.preload ?? []), path.join(location, 'core/cli.mjs'),
      'files', 'backup', args.source], { encoding: 'utf8', timeout: 12000 }, (error, stdout, stderr) => {
      if (error?.code !== 1 || stderr) return reject(new Error('Unexpected CLI exit: ' + error?.code + ' ' + stderr));
      try { resolve(JSON.parse(stdout)); } catch (failure) { reject(failure); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

if (process.platform === 'win32') {
  const fixtureRoot = process.env.PA_TEST_FIXTURE_ROOT ?? os.homedir();

  test('Windows preview observes a fixed destination and cannot consume terminal or replayed consent', async t => {
    // Use an isolated installation outside AppData, which source policy deliberately excludes.
    const base = await fixture(t, fixtureRoot);
    for (const dir of ['core', 'tools', 'models']) {
      await cp(path.join(installation, dir), path.join(base, dir), { recursive: true,
        filter: name => !path.extname(name) || name.endsWith('.mjs') });
    }
    const source = path.join(base, 'bản thử.txt');
    const targetDir = path.join(base, 'backups', 'selected-files');
    const target = path.join(targetDir, 'bản thử.txt.bak');
    await writeFile(source, original);
    const missing = await cli(base, { source });
    assert.equal(missing.code, 'destination-root-unavailable');
    assert.deepEqual(missing.preview.root, { state: 'absent' });
    await assert.rejects(readdir(path.dirname(targetDir)), { code: 'ENOENT' });
    await mkdir(targetDir, { recursive: true });
    const [first, second] = await Promise.all([cli(base, { source }, 'dong y\n'), cli(base, { source }, 'khong\n')]);
    assert.equal(first.digest, second.digest);
    assert.equal(first.code, 'k3-write-closed');
    assert.equal(first.preview.destination, target);
    assert.equal(first.preview.sourceBytes, original.length);
    assert.equal(first.preview.approval, 'unavailable');
    assert.deepEqual(await readdir(targetDir), []);
    assert.deepEqual(await readFile(source), original);
    t.diagnostic(JSON.stringify(first.diagnostics));

    const simulated = trial(first);
    assert.equal(simulated.consume(second).reason, 'dry-run-only');
    assert.equal(simulated.consume(first).reason, 'replay');
    const cancelled = trial(first);
    cancelled.cancel();
    assert.equal(cancelled.consume(first).reason, 'cancelled');
    assert.equal(createApprovalDryRun(first, { clock: () => 2, expiresAt: 2 }).consume(first).reason, 'expired');
    const lost = trial(first);
    assert.equal(lost.consume(first, { simulateLostAcknowledgement: true }).reason, 'indeterminate');
    assert.equal(lost.consume(first).reason, 'indeterminate');

    await writeFile(source, 'changed by fixture');
    assert.equal(trial(first).consume(await cli(base, { source })).reason, 'changed');
    await rename(source, path.join(base, 'previous.txt'));
    await writeFile(source, original);
    const replaced = await cli(base, { source });
    assert.notEqual(replaced.preview.sourceIdentity, first.preview.sourceIdentity);
    assert.equal(trial(first).consume(replaced).reason, 'changed');

    await writeFile(target, 'pre-existing');
    const occupied = await cli(base, { source });
    assert.equal(occupied.code, 'destination-occupied-or-unavailable');
    assert.equal(trial(replaced).consume(occupied).reason, 'changed');
    assert.equal(await readFile(target, 'utf8'), 'pre-existing');
    await rename(targetDir, path.join(base, 'preserved'));
    await mkdir(targetDir);
    const remapped = await cli(base, { source });
    assert.notEqual(remapped.preview.root.identity, first.preview.root.identity);
    assert.equal(trial(replaced).consume(remapped).reason, 'changed');
    await link(source, path.join(base, 'second.txt'));
    assert.equal((await cli(base, { source })).code, 'source-unavailable');
    await rm(path.join(base, 'second.txt'));
    const fileAlias = path.join(base, 'shortcut.txt');
    try {
      await symlink(source, fileAlias, 'file');
      assert.equal((await cli(base, { source: fileAlias })).code, 'source-unavailable');
      t.diagnostic('file symlink tested');
    } catch (error) {
      if (error.code !== 'EPERM') throw error;
      t.diagnostic('file symlink creation denied by Windows');
    }
    const junction = path.join(base, 'alias');
    await symlink(path.join(base, 'preserved'), junction, 'junction');
    await writeFile(path.join(base, 'preserved', 'innocent.txt'), original);
    assert.equal((await cli(base, { source: path.join(junction, 'innocent.txt') })).code, 'source-unavailable');
    await rm(targetDir, { recursive: true });
    await symlink(path.join(base, 'preserved'), targetDir, 'junction');
    const redirected = await cli(base, { source });
    assert.equal(redirected.code, 'destination-root-unavailable');
    assert.deepEqual(await readFile(source), original);
    assert.equal(await readFile(target, 'utf8'), 'pre-existing');
  });

  test('Windows content access denial allows no file action', async t => {
    const base = await fixture(t, fixtureRoot);
    const source = path.join(base, 'trial.txt');
    await writeFile(source, original);
    const system = path.join(process.env.SystemRoot, 'System32');
    const who = spawnSync(path.join(system, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' });
    const sid = who.stdout.match(/S-1-[\d-]+/)?.[0];
    assert.ok(sid);
    const acl = (...args) => spawnSync(path.join(system, 'icacls.exe'), [source, ...args], { encoding: 'utf8' });
    assert.equal(acl('/deny', '*' + sid + ':(R)').status, 0);
    try {
      await assert.rejects(readFile(source), error => ['EACCES', 'EPERM'].includes(error.code));
      const report = await previewFileBackup(source);
      assert.equal(report.execution, 'closed');
      assert.equal(report.preview?.contentVerified ?? false, false);
      t.diagnostic(JSON.stringify({ deniedContentRead: true, metadataVisible: Boolean(report.preview) }));
    } finally {
      assert.equal(acl('/remove:d', '*' + sid).status, 0);
    }
    assert.deepEqual(await readFile(source), original);
  });

  test('simulated metadata transport timeout keeps file actions closed', async t => {
    const base = await fixture(t, fixtureRoot);
    const source = path.join(base, 'trial.txt');
    await writeFile(source, original);
    const mock = [
      "import cp from 'node:child_process'; import { Writable } from 'node:stream';",
      "import { syncBuiltinESMExports } from 'node:module';",
      "cp.execFile = (_exe, _args, _options, cb) => { queueMicrotask(() => cb({ killed: true }));",
      "return { stdin: new Writable({ write(_b,_e,done) { done(); } }) }; }; syncBuiltinESMExports();"
    ].join('\n');
    const response = await cli(installation, { source, preload: ['--import', 'data:text/javascript;base64,' + Buffer.from(mock).toString('base64')] });
    assert.equal(response.code, 'metadata-timeout');
    assert.equal(response.execution, 'closed');
    assert.deepEqual(await readFile(source), original);
  });
} else {
  test('file actions require Windows', async () => {
    assert.equal((await previewFileBackup('D:\\Documents\\trial.txt')).code, 'requires-windows');
  });
}

// Developer experiment only. Children receive a new synthetic working directory
// and use fixed names. Neither the CLI nor the backend imports this fixture.
const childTrial = `
import { open, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const mode = process.argv[1];
try {
  await (await open('attempt', 'wx')).close();
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.log('reserved');
  process.exit(0);
}
const bytes = await readFile('synthetic');
const output = await open('copy', 'wx');
try {
  if (mode === 'simulate-full') {
    await output.writeFile(bytes.subarray(0, 3));
    throw Object.assign(new Error(), { code: 'ENOSPC' });
  }
  await output.writeFile(bytes);
  await output.sync();
} catch (error) {
  if (error.code !== 'ENOSPC') throw error;
  console.log('indeterminate');
} finally {
  await output.close();
}
if (mode === 'lose-ack') process.exit(23);
if (mode === 'copy') console.log(createHash('sha256').update(await readFile('copy')).digest('hex'));
`;
function runTrial(cwd, mode) {
  return new Promise((resolve, reject) => execFile(process.execPath, ['--input-type=module', '-e', childTrial, mode],
    { cwd, timeout: 5000 }, (error, stdout) => {
      if (error && error.code !== 23) return reject(error);
      resolve(error ? 'ack-lost' : stdout.trim());
    }));
}

test('fixture-only exclusive creation, byte verification, two contenders and uncertain outcomes', async t => {
  for (const mode of ['copy', 'lose-ack', 'simulate-full']) {
    const base = await fixture(t, os.tmpdir());
    await writeFile(path.join(base, 'synthetic'), original);
    const started = performance.now();
    const results = await Promise.all([runTrial(base, mode), runTrial(base, mode)]);
    assert.ok(results.includes('reserved'));
    assert.ok(results.includes({ copy: hash(original), 'lose-ack': 'ack-lost', 'simulate-full': 'indeterminate' }[mode]));
    assert.equal(await runTrial(base, mode), 'reserved');
    assert.deepEqual(await readFile(path.join(base, 'copy')), mode === 'simulate-full' ? original.subarray(0, 3) : original);
    assert.deepEqual(await readFile(path.join(base, 'synthetic')), original);
    if (mode === 'copy') t.diagnostic(JSON.stringify({ bytes: original.length, sha256: hash(original),
      elapsedMsIncludingThreeChildren: performance.now() - started, testNodePeakRssBytes: process.resourceUsage().maxRSS * 1024 }));
  }
});
