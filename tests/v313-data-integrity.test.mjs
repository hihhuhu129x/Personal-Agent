import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sensitiveKnowledge } from '../core/knowledge/sensitive.mjs';
import { indexDocuments } from '../core/knowledge/documents.mjs';
import { createBackup } from '../core/local-backup.mjs';

const token = '10000000-0000-4000-8000-000000000001';
const pid = 2100338;
const birth = process.platform === 'win32' ? 'windows:630000000000000000' : 'linux:00000000-0000-0000-0000-000000000000:100';

async function fixture(t) {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'pa-v313-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const script = String.raw`import fs from 'node:fs/promises';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import path from 'node:path';

const [mode, root, fakePid] = process.argv.slice(1);
const pid = Number(fakePid);
const dir = path.join(root, 'knowledge');
const lock = path.join(dir, '.write-lock');
const owner = path.join(lock, 'owner.json');
const start = performance.now.bind(performance);
const originalLstat = fs.lstat;
const originalRename = fs.rename;
const originalReadFile = fs.readFile;
const originalKill = process.kill;
let offset = 0;
let displaced = false;
let identityProbes = 0;
let acquisitionAttempts = 0;
const ticks = mode === 'restricted-same' ? '630000000000000000' : '630000000000000001';
Object.defineProperty(performance, 'now', { value: () => start() + offset });
process.kill = (target, signal) => {
  if (target !== pid || signal !== 0) return originalKill(target, signal);
  if (mode.startsWith('restricted')) throw Object.assign(new Error('fixture restricted'), { code: 'EPERM' });
  throw Object.assign(new Error('fixture ended'), { code: 'ESRCH' });
};
const fakeExec = () => {};
fakeExec[promisify.custom] = async (_binary, args) => {
  if (args.at(-1).includes('GetProcessById(' + pid + ')')) {
    identityProbes++;
    if (mode === 'restricted-unknown') throw Object.assign(new Error('fixture query denied'), { code: 'EPERM' });
  }
  return { stdout: ticks, stderr: '' };
};
cp.execFile = fakeExec;
fs.readFile = async (file, ...args) => {
  if (file === '/proc/sys/kernel/random/boot_id') return '00000000-0000-0000-0000-000000000000\n';
  if (typeof file === 'string' && /^\/proc\/\d+\/stat$/u.test(file)) {
    if (file.includes('/' + pid + '/')) {
      identityProbes++;
      if (mode === 'restricted-unknown') throw Object.assign(new Error('fixture query denied'), { code: 'EPERM' });
    }
    return '1 (fixture) ' + [...Array(19).fill('0'), mode === 'restricted-same' ? '100' : '101'].join(' ');
  }
  return originalReadFile(file, ...args);
};
fs.lstat = async (file, ...args) => {
  if (mode === 'release-between-observations' && file === owner && !displaced) {
    await originalRename(lock, path.join(dir, 'released-fixture'));
    displaced = true;
    offset += 1300;
  }
  if (mode === 'inaccessible-lock' && file === lock) {
    offset += 1300;
    throw Object.assign(new Error('fixture denied'), { code: 'EACCES' });
  }
  return originalLstat(file, ...args);
};
fs.rename = async (from, to) => {
  if (from === lock && path.basename(to).startsWith('.write-owner-') && mode.startsWith('release-fails')) {
    offset += 700;
    throw Object.assign(new Error('fixture release denied'), { code: 'EPERM' });
  }
  if (to === lock) acquisitionAttempts++;
  const result = await originalRename(from, to);
  if (path.basename(to).startsWith('.write-abandoned-') && mode === 'recovery-at-deadline') offset += 1300;
  return result;
};
syncBuiltinESMExports();

const { editKnowledge, readKnowledge } = await import(STORE_URL);
const { desktopMemory } = await import(DESKTOP_URL);
const config = { root, scope: 'personal' };
const safe = { title: 'Fixture', text: 'Synthetic note', source: 'fixture', kind: 'user-note', category: 'general' };
let outcome;
try {
  if (mode === 'release-fails-after-write') {
    outcome = await desktopMemory({ version: 1, operation: 'memory-save', record: safe }, root);
  } else {
    const change = mode === 'release-fails-on-rejection'
      ? { ...safe, text: 'password' + '=FixtureOnly' } : safe;
    const note = await editKnowledge({ ...config, change });
    outcome = { id: note.id };
  }
} catch (error) { outcome = { code: error.code }; }
const records = await readKnowledge(config);
console.log(JSON.stringify({ outcome, records, acquisitionAttempts, identityProbes }));
`;

const storeUrl = new URL('../core/knowledge/store.mjs', import.meta.url).href;
const desktopUrl = new URL('../core/knowledge/desktop-memory.mjs', import.meta.url).href;
async function simulate(t, mode, { owner = true } = {}) {
  const root = await fixture(t);
  const lock = path.join(root, 'knowledge', '.write-lock');
  if (owner) {
    await mkdir(lock, { recursive: true });
    await writeFile(path.join(lock, 'owner.json'), JSON.stringify({ version: 1, pid, birth, token }));
  }
  const program = script.replace('STORE_URL', JSON.stringify(storeUrl)).replace('DESKTOP_URL', JSON.stringify(desktopUrl));
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', program, mode, root, String(pid)],
    { encoding: 'utf8', windowsHide: true, timeout: 7500 });
  assert.equal(child.status, 0, child.error?.message ?? child.stderr);
  return { ...JSON.parse(child.stdout), lock };
}

test('release between lock observations permits a single write', async t => {
  const result = await simulate(t, 'release-between-observations');
  assert.ok(result.outcome.id);
  assert.equal(result.acquisitionAttempts, 1);
  assert.deepEqual(result.records.map(note => note.id), [result.outcome.id]);
});

test('an abandoned generation retired at the deadline permits exactly one acquisition', async t => {
  const result = await simulate(t, 'recovery-at-deadline');
  assert.ok(result.outcome.id);
  assert.equal(result.acquisitionAttempts, 1);
  assert.equal(result.records.length, 1);
  await access(path.join(path.dirname(result.lock), '.write-abandoned-' + token, 'owner.json'));
});

test('access denied is not evidence that a lock directory disappeared', async t => {
  const result = await simulate(t, 'inaccessible-lock');
  assert.equal(result.outcome.code, 'lock-unverified');
  assert.equal(result.acquisitionAttempts, 0);
  assert.equal(result.records.length, 0);
});

test('restricted PID is recovered only with verified different process birth', async t => {
  if (!['win32', 'linux'].includes(process.platform)) return;
  for (const mode of ['restricted-different', 'restricted-same', 'restricted-unknown']) {
    const result = await simulate(t, mode);
    assert.ok(result.identityProbes > 0, mode);
    if (mode === 'restricted-different') {
      assert.ok(result.outcome.id);
      assert.equal(result.records.length, 1);
    } else {
      assert.equal(result.outcome.code, mode === 'restricted-same' ? 'lock-active' : 'lock-unverified');
      assert.equal(result.records.length, 0);
      assert.equal(result.acquisitionAttempts, 0);
      await access(path.join(result.lock, 'owner.json'));
    }
  }
});

test('release failure preserves a business rejection and describes a committed partial save', async t => {
  const rejected = await simulate(t, 'release-fails-on-rejection', { owner: false });
  assert.equal(rejected.outcome.code, 'sensitive-value');
  assert.equal(rejected.records.length, 0);
  await access(path.join(rejected.lock, 'owner.json'));
  const saved = await simulate(t, 'release-fails-after-write', { owner: false });
  assert.equal(saved.outcome.status, 'partial');
  assert.equal(saved.outcome.code, 'lock-release-failed');
  assert.deepEqual(saved.outcome.result, { committed: true, id: saved.records[0].id, revision: saved.records[0].updatedAt });
  await access(path.join(saved.lock, 'owner.json'));
});

test('quoted, Vietnamese and prefixed credentials are caught without general type exemptions', () => {
  const quoted = 'password' + '=';
  const cases = [
    quoted + '"a secret"', quoted + "'a b c'", quoted + '"a \\" secret"', quoted + '"a secret',
    'mat khau: FixtureValue', 'mật khẩu: FixtureValue', 'CCCD ' + '0'.repeat(12),
    'can cuoc cong dan ' + '0'.repeat(12), 'github_pat_' + 'a'.repeat(24), 'glpat-' + 'a'.repeat(20),
    'npm_' + 'a'.repeat(24), 'ASIA' + 'A'.repeat(16), 'Authorization: Bearer ' + 'A+'.repeat(10),
    'password' + '=string', quoted + '"boolean"', 'password' + ': string', 'secret: undefined',
    'password' + ': required', 'interface Demo { token: boolean; password: "string"; }'
  ];
  for (const [i, candidate] of cases.entries()) assert.equal(sensitiveKnowledge(candidate), true, 'sample ' + i);
  for (const sample of ['interface Account {\n  password: string;\n  token: boolean;\n}',
    'type Input = { password: string; api_key: null }', 'API_KEY=<YOUR_API_KEY>',
    '{"properties":{"password":{"type":"string"}}}']) {
    assert.equal(sensitiveKnowledge(sample), false);
  }
});

test('all three bundled knowledge documents remain available', async () => {
  const { files, entries, withheld } = await indexDocuments({ collections: [{
    directory: fileURLToPath(new URL('../knowledge/problem-solving/', import.meta.url)),
    source: 'bundled', verification: 'observed'
  }] });
  assert.equal(files, 3);
  assert.equal(new Set(entries.map(entry => entry.source)).size, 3);
  assert.equal(withheld ?? 0, 0);
});

test('include-memory rejects parsed legacy and directly edited records before creating a package', async t => {
  const root = await fixture(t);
  const destination = path.join(path.dirname(root), path.basename(root) + '-package');
  t.after(() => rm(destination, { recursive: true, force: true }));
  const folder = path.join(root, 'memory', 'knowledge');
  await mkdir(folder, { recursive: true });
  await mkdir(path.join(root, 'core'));
  await writeFile(path.join(root, 'README.md'), 'Fixture documentation');
  await writeFile(path.join(root, 'package.json'), '{}');
  await writeFile(path.join(root, 'core', 'cli.mjs'), '');
  const time = '2026-01-01T00:00:00.000Z';
  const record = { id: token, scope: 'personal', title: 'Fixture', source: 'fixture', text: 'Synthetic note',
    verification: 'unverified', createdAt: time, updatedAt: time, expiresAt: null };
  for (const notes of [[{ ...record, text: 'password' + '="a secret"' }],
    [{ ...record, title: 'Authorization: Bearer ' + 'a'.repeat(20), kind: 'user-note', category: 'general' }]]) {
    const snapshot = JSON.stringify({ schemaVersion: 1, records: notes });
    const file = path.join(folder, 'records.json');
    await writeFile(file, snapshot);
    await assert.rejects(createBackup({ root, destination, includeMemory: true }), /dấu hiệu bí mật trong Bộ nhớ/u);
    await assert.rejects(access(destination), { code: 'ENOENT' });
    assert.equal(await readFile(file, 'utf8'), snapshot);
  }
});
