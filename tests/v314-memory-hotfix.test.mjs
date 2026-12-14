import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { desktopMemory } from '../core/knowledge/desktop-memory.mjs';
import { editKnowledge, readKnowledge } from '../core/knowledge/store.mjs';

const store = new URL('../core/knowledge/store.mjs', import.meta.url).href;
const desktop = new URL('../core/knowledge/desktop-memory.mjs', import.meta.url).href;
const change = title => ({ title, text: 'Synthetic note ' + title, source: 'fixture', kind: 'user-note', category: 'general' });
const save = (root, title) => editKnowledge({ root, scope: 'personal', change: change(title) });
const records = root => readKnowledge({ root, scope: 'personal' });
const lock = root => path.join(root, 'knowledge', '.write-lock');
const snapshot = root => path.join(root, 'knowledge', 'records.json');
const owner = root => readFile(path.join(lock(root), 'owner.json'), 'utf8');
const moveLock = root => rename(lock(root), lock(root) + '.fixture-moved');

async function fixture(t) {
  const base = await realpath(process.env.PA_TEST_FIXTURE_ROOT || os.tmpdir());
  const root = await mkdtemp(path.join(base, 'pa-v314-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const worker = String.raw`
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

const [desktop, root, title, mode] = process.argv.slice(1);
const directory = path.join(root, 'knowledge');
const lock = path.join(directory, '.write-lock');
const open = fs.open;
const rename = fs.rename;
const pause = () => new Promise(resolve => {
  process.once('message', resolve);
  process.send({ phase: 'paused' });
});
let publishes = 0;
let releases = 0;
const denied = () => Object.assign(new Error('Fixture rename denied'), { code: 'EPERM' });
const otherOwner = JSON.stringify({ version: 1, pid: process.pid, birth: null, token: '10000000-0000-4000-8000-000000000001' });
async function replaceLock() {
  await rename(lock, lock + '.fixture-moved');
  await fs.mkdir(lock);
  await fs.writeFile(path.join(lock, 'owner.json'), otherOwner);
}

if (mode === 'persistent') {
  // Each failed rename moves the retry clock forward, independently of CPU load.
  let clock = 0;
  Object.defineProperty(performance, 'now', { value: () => clock });
  fs.rename = async (from, to) => {
    if (path.basename(to) !== 'records.json') return rename(from, to);
    publishes++;
    clock += 125;
    throw denied();
  };
} else {
  fs.open = async (file, ...options) => {
    const handle = await open(file, ...options);
    if (mode === 'before-check' && file.endsWith('.tmp')) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => { await sync(); await pause(); };
    }
    return handle;
  };
  fs.rename = async (from, to) => {
    if (path.basename(to) === 'records.json') {
      publishes++;
      if (publishes === 1 && mode === 'transient') throw denied();
      if (publishes === 1 && mode === 'conflict-on-retry') {
        await fs.appendFile(to, ' \n');
        throw denied();
      }
      if (publishes === 1 && mode === 'replace-on-snapshot-retry') {
        await replaceLock();
        throw denied();
      }
      const result = await rename(from, to);
      if (mode === 'after-commit') await pause();
      return result;
    }
    if (from === lock && path.basename(to).startsWith('.write-owner-')) {
      releases++;
      if (mode === 'replace-on-release-retry' && releases === 1) {
        await replaceLock();
        throw denied();
      }
    }
    return rename(from, to);
  };
}

syncBuiltinESMExports();
const { desktopMemory } = await import(desktop);
const record = { title, text: 'Synthetic note ' + title, source: 'fixture', kind: 'user-note', category: 'general' };
const response = await desktopMemory({ version: 1, operation: 'memory-save', record }, root);
process.send({ phase: 'done', response, publishes, releases }, () => process.disconnect());
`;

function writer(t, root, title, mode = 'normal') {
  const child = spawn(process.execPath, ['--input-type=module', '-e', worker, desktop, root, title, mode], {
    windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc']
  });
  const paused = Promise.withResolvers();
  const done = Promise.withResolvers();
  const closed = once(child, 'close').then(([code, signal]) => ({ phase: 'closed', code, signal }));
  child.on('message', message => (message.phase === 'paused' ? paused : done).resolve(message));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  });
  const outcome = Promise.race([done.promise, closed]);
  return {
    async pause() { assert.equal((await Promise.race([paused.promise, closed])).phase, 'paused'); },
    done: outcome,
    async resume() { child.send('continue'); return outcome; }
  };
}

async function assertSaved(root, expected) {
  const actual = (await records(root)).map(note => [note.title, note.id]);
  assert.deepEqual(actual.sort(), expected.sort());
}

test('C01 three writers preserve acknowledged records after the first writer loses its lock', { timeout: 20000 }, async t => {
  const root = await fixture(t);
  const seed = await save(root, 'Seed');
  const a = writer(t, root, 'A', 'before-check');
  await a.pause();
  const ownA = await owner(root);
  await moveLock(root);
  const b = writer(t, root, 'B', 'before-check');
  await b.pause();
  const ownB = await owner(root);
  assert.notEqual(ownB, ownA);
  const rejected = await a.resume();
  assert.equal(rejected.response.status, 'rejected');
  assert.equal(rejected.response.code, 'lock-ownership-lost');
  assert.equal(rejected.publishes, 0);
  assert.equal(rejected.releases, 0);
  assert.equal(await owner(root), ownB);
  assert.equal(await readFile(path.join(lock(root) + '.fixture-moved', 'owner.json'), 'utf8'), ownA);
  await assertSaved(root, [['Seed', seed.id]]);

  const blocked = await writer(t, root, 'C').done;
  assert.equal(blocked.response.status, 'rejected');
  assert.equal(blocked.publishes, 0);
  assert.equal(await owner(root), ownB);
  const bSaved = (await b.resume()).response;
  assert.equal(bSaved.status, 'completed');
  const cSaved = (await writer(t, root, 'C').done).response;
  assert.equal(cSaved.status, 'completed');
  await assertSaved(root, [['Seed', seed.id], ['B', bSaved.result.id], ['C', cSaved.result.id]]);
  assert.equal((await readdir(path.dirname(lock(root)))).some(name => name.endsWith('.tmp')), false);
});

test('C01 missing or unreadable owner metadata prevents publishing or releasing', { timeout: 18000 }, async t => {
  for (const metadata of [null, '{bad']) {
    const root = await fixture(t);
    const seed = await save(root, 'Seed');
    const interrupted = writer(t, root, 'Interrupted', 'before-check');
    await interrupted.pause();
    await moveLock(root);
    if (metadata !== null) {
      await mkdir(lock(root));
      await writeFile(path.join(lock(root), 'owner.json'), metadata);
    }
    const rejected = await interrupted.resume();
    assert.equal(rejected.response.code, 'lock-ownership-lost');
    assert.equal(rejected.publishes, 0);
    assert.equal(rejected.releases, 0);
    if (metadata !== null) assert.equal(await owner(root), metadata);
    await assertSaved(root, [['Seed', seed.id]]);
  }
});

test('C01 post-commit lock loss returns a receipt and keeps the next writer lock', { timeout: 18000 }, async t => {
  const root = await fixture(t);
  const seed = await save(root, 'Seed');
  const a = writer(t, root, 'A', 'after-commit');
  await a.pause();
  const stagedA = (await records(root)).find(note => note.title === 'A');
  await moveLock(root);
  const b = writer(t, root, 'B', 'before-check');
  await b.pause();
  const ownB = await owner(root);
  const warning = await a.resume();
  assert.equal(warning.response.status, 'partial');
  assert.equal(warning.response.code, 'lock-release-failed');
  assert.match(warning.response.display, /đã được công bố.*không còn xác minh/u);
  assert.deepEqual(warning.response.result, { committed: true, id: stagedA.id, revision: stagedA.updatedAt });
  assert.equal(warning.releases, 0);
  assert.equal(await owner(root), ownB);
  const bSaved = (await b.resume()).response;
  assert.equal(bSaved.status, 'completed');
  await assertSaved(root, [['Seed', seed.id], ['A', stagedA.id], ['B', bSaved.result.id]]);
});

test('C01 a release retry rechecks ownership after the first rename fails', { timeout: 9000 }, async t => {
  const root = await fixture(t);
  const warning = await writer(t, root, 'A', 'replace-on-release-retry').done;
  assert.equal(warning.response.status, 'partial');
  assert.equal(warning.response.result.committed, true);
  assert.equal(warning.releases, 1);
  assert.equal(JSON.parse(await owner(root)).token, '10000000-0000-4000-8000-000000000001');
  await assertSaved(root, [['A', warning.response.result.id]]);
});

test('C01 snapshot fingerprint prevents publishing stale bytes even if the lock token matches', { timeout: 10000 }, async t => {
  const root = await fixture(t);
  const seed = await save(root, 'Seed');
  const a = writer(t, root, 'A', 'before-check');
  await a.pause();
  const changed = (await readFile(snapshot(root), 'utf8')) + ' \n';
  await writeFile(snapshot(root), changed);
  const rejected = await a.resume();
  assert.equal(rejected.response.code, 'snapshot-conflict');
  assert.equal(rejected.publishes, 0);
  assert.equal(await readFile(snapshot(root), 'utf8'), changed);
  await assertSaved(root, [['Seed', seed.id]]);
});

test('C02 one transient EPERM retries and commits once', { timeout: 10000 }, async t => {
  const root = await fixture(t);
  const result = await writer(t, root, 'A', 'transient').done;
  assert.equal(result.response.status, 'completed');
  assert.equal(result.publishes, 2);
  assert.deepEqual(await readdir(path.dirname(lock(root))), ['records.json']);
  await assertSaved(root, [['A', result.response.result.id]]);
});

test('C02 persistent EPERM stops at the deadline and leaves the old snapshot', { timeout: 10000 }, async t => {
  const root = await fixture(t);
  const seed = await save(root, 'Seed');
  const old = await readFile(snapshot(root));
  const result = await writer(t, root, 'A', 'persistent').done;
  assert.equal(result.response.status, 'rejected');
  assert.equal(result.response.code, 'snapshot-write-blocked');
  assert.equal(result.publishes, 3);
  assert.deepEqual(await readFile(snapshot(root)), old);
  assert.deepEqual(await readdir(path.dirname(lock(root))), ['records.json']);
  await assertSaved(root, [['Seed', seed.id]]);
});

test('C02 the retry refuses to overwrite a snapshot updated after the first failure', { timeout: 10000 }, async t => {
  const root = await fixture(t);
  const seed = await save(root, 'Seed');
  const original = await readFile(snapshot(root), 'utf8');
  const result = await writer(t, root, 'A', 'conflict-on-retry').done;
  assert.equal(result.response.code, 'snapshot-conflict');
  assert.equal(result.publishes, 1);
  assert.equal(await readFile(snapshot(root), 'utf8'), original + ' \n');
  await assertSaved(root, [['Seed', seed.id]]);
});

test('C02 the retry refuses a rename after ownership changes', { timeout: 10000 }, async t => {
  const root = await fixture(t);
  const seed = await save(root, 'Seed');
  const result = await writer(t, root, 'A', 'replace-on-snapshot-retry').done;
  assert.equal(result.response.code, 'lock-ownership-lost');
  assert.equal(result.publishes, 1);
  assert.equal(result.releases, 0);
  assert.equal(JSON.parse(await owner(root)).token, '10000000-0000-4000-8000-000000000001');
  await assertSaved(root, [['Seed', seed.id]]);
});

test('C03 a rejected placeholder gets safe guidance and supported placeholders still work', async t => {
  const root = await fixture(t);
  const assignment = 'password' + '=';
  const rejected = await desktopMemory({ version: 1, operation: 'memory-save',
    record: { ...change('Wrong placeholder'), text: assignment + '<YOUR_API_KEY>' } }, root);
  assert.equal(rejected.status, 'rejected');
  assert.match(rejected.display, /Nội dung.*Hãy bỏ giá trị đó/u);
  assert.doesNotMatch(rejected.display, /YOUR_API_KEY|YOUR_PASSWORD/u);
  const allowed = await desktopMemory({ version: 1, operation: 'memory-save',
    record: { ...change('Supported placeholder'), text: assignment + '<YOUR_PASSWORD>' } }, root);
  assert.equal(allowed.status, 'completed');
  await assertSaved(root, [['Supported placeholder', allowed.result.id]]);
});
