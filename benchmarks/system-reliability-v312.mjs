import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const roots = process.argv.slice(2);
if (roots.length !== 2) throw new Error('Pass the trusted V3.1.1 and V3.1.2 source directories.');

const worker = [
  "import assert from 'node:assert/strict';",
  'const [store,root,mode,title]=process.argv.slice(1);',
  'const {editKnowledge,readKnowledge}=await import(store);',
  "if (process.send) { process.send('ready'); await new Promise(resolve => process.once('message', resolve)); }",
  "try { if (mode==='read') { const records=await readKnowledge({root,scope:'personal'}); assert.ok(records.some(record=>record.title===title)); }",
  "else { const record=await editKnowledge({root,scope:'personal',change:{title,text:'Synthetic '+title,source:'fixture'}}); assert.ok(record.id); }",
  "console.log(JSON.stringify({title,ok:true})); }",
  "catch(error){ console.log(JSON.stringify({title,ok:false,code:error.code??error.message})); }",
  'if (process.send) process.disconnect();'
].join('\n');

function summarize(values) {
  values.sort((a, b) => a - b);
  return { medianMs: Math.round(values[Math.ceil(values.length / 2) - 1] * 10) / 10,
    maxMs: Math.round(values.at(-1) * 10) / 10 };
}

const temp = await realpath(os.tmpdir());
const fixture = await mkdtemp(path.join(temp, 'pa-v312-timing-'));
try {
  for (const argument of roots) {
    const checkout = path.resolve(argument);
    const { version } = JSON.parse(await readFile(path.join(checkout, 'package.json'), 'utf8'));
    assert.ok(['3.1.1', '3.1.2'].includes(version));
    const store = pathToFileURL(path.join(checkout, 'core/knowledge/store.mjs')).href;
    const { editKnowledge, readKnowledge } = await import(store);
    const root = path.join(fixture, version);
    const config = { root, scope: 'personal' };
    const save = title => editKnowledge({ ...config, change: { title, text: 'Synthetic ' + title, source: 'fixture' } });
    const measures = { writeInProcess: [], readInProcess: [], writeFreshProcess: [], readFreshProcess: [] };
    await save('Warmup');
    for (let i = 0; i < 24; i++) {
      const title = 'Serial ' + i;
      let start = performance.now();
      await save(title);
      measures.writeInProcess.push(performance.now() - start);
      start = performance.now();
      assert.ok((await readKnowledge(config)).some(record => record.title === title));
      measures.readInProcess.push(performance.now() - start);
    }
    for (let i = 0; i < 12; i++) {
      for (const mode of ['write', 'read']) {
        const start = performance.now();
        const child = spawnSync(process.execPath, ['--input-type=module', '-e', worker, store, root, mode, 'Fresh ' + i],
          { encoding: 'utf8', timeout: 8000, windowsHide: true });
        assert.equal(child.status, 0, child.error?.message ?? child.stderr);
        assert.equal(JSON.parse(child.stdout).ok, true);
        measures[mode + 'FreshProcess'].push(performance.now() - start);
      }
    }
    const parallel = [];
    for (let wave = 0; wave < 4; wave++) {
      const children = Array.from({ length: 6 }, (_, i) => {
        const title = 'Wave ' + wave + '-' + i;
        const child = spawn(process.execPath, ['--input-type=module', '-e', worker, store, root, 'write', title],
          { stdio: ['ignore', 'pipe', 'inherit', 'ipc'], windowsHide: true });
        const signal = AbortSignal.timeout(8000);
        const transfer = once(child, 'message', { signal });
        const closed = once(child, 'close');
        let stdout = '';
        child.stdout.setEncoding('utf8').on('data', text => { stdout += text; });
        return { ready: transfer, start: () => child.send('go'), closed: closed.then(([code]) => {
          assert.equal(code, 0);
          return JSON.parse(stdout);
        }), stop: () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); } };
      });
      const timer = setTimeout(() => children.forEach(child => child.stop()), 8500);
      try {
        await Promise.all(children.map(child => child.ready));
        children.forEach(child => child.start());
        parallel.push(...await Promise.all(children.map(child => child.closed)));
      } finally {
        clearTimeout(timer);
        children.forEach(child => child.stop());
        await Promise.allSettled(children.map(child => child.closed));
      }
    }
    const saved = (await readKnowledge(config)).map(record => record.title);
    const successful = parallel.filter(result => result.ok);
    for (const result of parallel) assert.equal(saved.includes(result.title), result.ok, JSON.stringify(result));
    assert.equal(saved.length, 37 + successful.length);
    assert.equal(saved.length, new Set(saved).size);
    console.log(JSON.stringify({ version, node: process.version,
      ...Object.fromEntries(Object.entries(measures).map(([key, values]) => [key, summarize(values)])),
      sequentialWrites: 36, concurrentSaved: successful.length, concurrentAttempts: parallel.length, totalVerified: saved.length }));
  }
} finally {
  assert.equal(path.dirname(fixture), temp);
  assert.match(path.basename(fixture), /^pa-v312-timing-/);
  await rm(fixture, { recursive: true, force: true });
}
