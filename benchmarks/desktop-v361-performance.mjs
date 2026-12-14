import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const bridge = (source, request) => run(['core/desktop-bridge.mjs'], source, request);
const ask = question => ({version:1,operation:'ask',question});
function run(args, cwd, input) {
  const child = spawnSync(process.execPath,args,{
    cwd, input:input && JSON.stringify(input), encoding:'utf8', windowsHide:true,
    env:{...process.env, PA_DESKTOP_TASK_KEY:'91'.repeat(32)}, timeout:60_000
  });
  assert.equal(child.status,0,child.error?.message ?? child.stderr);
  return JSON.parse(child.stdout);
}

const [prior, candidate = '.'] = process.argv.slice(2);
assert.ok(prior,'Pass the archive of the baseline as the first argument.');
assert.equal(process.platform,'win32','This benchmark measures Windows resources.');
const base = await realpath(process.cwd());
const temporary = await mkdtemp(join(base,'pa-v361-perf-'));
try {
  const project = join(temporary,'root');
  await mkdir(project);
  await writeFile(join(project,'package.json'),'{"engines":{"node":">=22"}}');
  const sources = [resolve(prior),resolve(candidate)];
  const operations = {
    ram(source) {
      return bridge(source,ask('Máy chạy chậm. Chỉ đo RAM.'));
    },
    windows(source) {
      return bridge(source,ask('Máy chạy chậm.'));
    },
    repository(source) {
      const selected = bridge(source,ask('Chẩn đoán dự án "' + project + '" bị lỗi.'));
      return bridge(source,{...ask('npm warn EBADENGINE, required Node >=22, current Node v18.8.0'),session:selected.session});
    },
    note(source, index, version) {
      const root = join(temporary,'memory-' + index + '-' + version);
      const entry = pathToFileURL(join(source,'core','knowledge','store.mjs')).href;
      const script = [
        'const [entry, root] = process.argv.slice(1);',
        'const { editKnowledge } = await import(entry);',
        'const note = await editKnowledge({ root, scope:"personal", change:{ title:"Timing fixture", text:"Synthetic note", source:"test" } });',
        'console.log(JSON.stringify({ status: note.id ? "completed" : "failed" }));'
      ].join('\n');
      return run(['--input-type=module','-e',script,entry,root], source);
    }
  };
  const results = {};
  for (const [name, measure] of Object.entries(operations)) {
    const samples = [[],[]];
    for (let index = 0; index < 5; index++) {
      // Alternate which version goes first to reduce bias from process startup and cache.
      for (const version of index % 2 ? [1,0] : [0,1]) {
        const start = performance.now();
        const reply = measure(sources[version],index,version);
        const milliseconds = Number((performance.now() - start).toFixed(1));
        const calls = reply.result?.calls?.map(call => [call.operation.tool,call.status]) ?? [];
        assert.equal(reply.status, name === 'note' || name === 'ram' ? 'completed' : 'partial',reply.display);
        if (name === 'repository') assert.equal(reply.result.reasoning.finding,'engine-mismatch');
        samples[version].push({milliseconds,calls});
      }
    }
    results[name] = samples.map(rows => {
      const sorted = rows.map(row => row.milliseconds).sort((a,b)=>a-b);
      return {medianMs:sorted[2],maxMs:sorted.at(-1),samples:rows};
    });
  }
  console.log(JSON.stringify(results,null,2));
} finally {
  await rm(temporary,{recursive:true,force:true});
}
