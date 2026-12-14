import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const moduleUrl = new URL('../core/knowledge/write-lock.mjs', import.meta.url).href;
const script = String.raw`
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
const [mode, root, moduleUrl] = process.argv.slice(1);
const rawRead = fs.readFile;
const invoke = promisify(cp.execFile);
const gate = Promise.withResolvers();
const started = Promise.withResolvers();
const clock = performance.now.bind(performance);
let elapsed = 0, attempts = 0;
Object.defineProperty(performance, 'now', {value: () => clock() + elapsed});
async function birth() {
  attempts++;
  if (attempts === 1 && mode === 'concurrent') {
    started.resolve();
    await gate.promise;
  }
  if (attempts === 1 || mode === 'persistent') {
    throw Object.assign(Error('fixture birth timeout'), {killed:true, signal:'SIGTERM'});
  }
  return '630000000000000000';
}
const mock = () => {};
mock[promisify.custom] = async (binary, args, options) => {
  if (!args?.at(-1)?.includes('GetProcessById(' + process.pid + ').StartTime')) return invoke(binary,args,options);
  assert.equal(options.timeout, 700);
  return {stdout:await birth()};
};
cp.execFile = mock;
fs.readFile = async (file, ...options) => {
  if (file === '/proc/sys/kernel/random/boot_id') return '00000000-0000-0000-0000-000000000000\n';
  if (file === '/proc/' + process.pid + '/stat') return '1 (fixture) ' + [...Array(19).fill('0'), await birth()].join(' ');
  return rawRead(file, ...options);
};
syncBuiltinESMExports();
const { withKnowledgeWriteLock } = await import(moduleUrl);
async function run(directory) {
  await fs.mkdir(directory, {recursive:true});
  return lock(directory);
}
const lock = directory => withKnowledgeWriteLock(directory, async (file, verify) => {
  await verify();
  return JSON.parse(await fs.readFile(path.join(directory,'.write-lock','owner.json'),'utf8')).birth;
}, state => Error(state));
const dirs = await Promise.all([0,1,2,3].map(async i => {
  const directory = path.join(root,String(i));
  await fs.mkdir(directory);
  return directory;
}));
const outcomes = [];
if (mode === 'concurrent') {
  const first = lock(dirs[0]);
  await started.promise;
  const rest = dirs.slice(1).map(lock);
  await new Promise(setImmediate);
  assert.equal(attempts,1);
  gate.resolve();
  outcomes.push(...await Promise.all([first,...rest]));
} else {
  outcomes.push(await run(dirs[0]), await run(dirs[1]));
}
assert.equal(attempts,1);
elapsed += 800;
outcomes.push(...await Promise.all(dirs.map(lock)));
assert.equal(attempts,2);
if (mode === 'persistent') elapsed += 800;
outcomes.push(await lock(dirs[0]));
console.log(JSON.stringify({attempts,outcomes}));
`;

for (const mode of ['recovery', 'persistent', 'concurrent']) {
  test('process birth lookup ' + mode + ' with bounded retries and shared concurrent probes',
    { skip: !['win32', 'linux'].includes(process.platform), timeout: 12000 }, async t => {
      const root = await mkdtemp(path.join(tmpdir(), 'pa-birth-v330-'));
      t.after(() => rm(root, { recursive: true, force: true }));
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, mode, root, moduleUrl],
        { encoding: 'utf8', windowsHide: true, timeout: 9000 });
      assert.equal(child.status, 0, child.error?.message ?? child.stderr);
      const { attempts, outcomes } = JSON.parse(child.stdout);
      const empty = mode === 'concurrent' ? 4 : 2;
      assert.deepEqual(outcomes.slice(0, empty), Array(empty).fill(null));
      if (mode === 'persistent') {
        assert.equal(attempts, 3);
        assert.deepEqual(outcomes, Array(outcomes.length).fill(null));
      } else {
        assert.equal(attempts, 2);
        assert.match(outcomes[empty], /^(?:windows:|linux:).*630000000000000000$/u);
        assert.deepEqual(outcomes.slice(empty), Array(5).fill(outcomes[empty]));
      }
    });
}
