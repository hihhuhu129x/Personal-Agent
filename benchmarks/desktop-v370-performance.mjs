import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { withFixture } from './desktop-v370-holdout.mjs';

const [baseline, candidate = '.'] = process.argv.slice(2);
assert.ok(baseline);
assert.equal(process.platform,'win32');
const sources = [baseline,candidate].map(path => resolve(path));
const ask = (question, session) => ({version:1,operation:'ask',question,...(session && {session})});
const script = [
  'const { editKnowledge } = await import("./core/knowledge/store.mjs");',
  'const { searchKnowledge } = await import("./core/knowledge/search.mjs");',
  'const root = process.argv[1];',
  'await editKnowledge({root,scope:"personal",change:{title:"Timing Amber Compass",text:"Synthetic note",source:"test"}});',
  'const match = await searchKnowledge({root,scope:"personal",query:"Amber Compass",limit:3,recall:true});',
  'console.log(JSON.stringify({status:match.matches.length === 1 ? "completed" : "failed", reads:1}));'
].join('\n');
function run(source, args, input) {
  const child = spawnSync(process.execPath,args,{cwd:source,input:input && JSON.stringify(input),
    encoding:'utf8',windowsHide:true,timeout:60_000,env:{...process.env,PA_DESKTOP_TASK_KEY:'91'.repeat(32)}});
  assert.equal(child.status,0,child.error?.message ?? child.stderr);
  return JSON.parse(child.stdout);
}
const bridge = (source, request) => run(source,['core/desktop-bridge.mjs'],request);

await withFixture(async root => {
  const sessions = sources.map(source => {
    const selected = bridge(source,ask('Chẩn đoán dự án "' + root + '" bị lỗi.'));
    return bridge(source,ask('npm warn EBADENGINE, required Node >=22, current Node v18.8.0\nError: Cannot find module "sharp"',
      selected.session)).session;
  });
  const operations = {
    ram: source => bridge(source,ask('Máy chạy chậm. Chỉ đo RAM.')),
    cpuRam: source => bridge(source,ask('Đo CPU và RAM.')),
    adaptive: source => bridge(source,ask('Máy chạy chậm.')),
    repository: (source, version) => bridge(source,ask('Xác minh các lỗi đang mở.',sessions[version])),
    memory: (source, version, index) => run(source,['--input-type=module','-e',script,resolve(root,'notes-' + version + '-' + index)])
  };
  const results = {};
  for (const [name, measure] of Object.entries(operations)) {
    const samples = [[],[]];
    for (let index = -1; index < 5; index++) {
      for (const version of index % 2 ? [1,0] : [0,1]) {
        const start = performance.now();
        const reply = measure(sources[version],version,index);
        const ms = Number((performance.now()-start).toFixed(1));
        const calls = reply.result?.calls?.map(call => call.operation.tool) ?? [];
        const reads = reply.result?.budget?.reads ?? reply.reads;
        assert.equal(reply.status, ['adaptive','repository'].includes(name) ? 'partial' : 'completed', reply.display);
        assert.ok(Number.isSafeInteger(reads));
        if (name === 'repository') assert.equal(calls.filter(tool => tool === 'analyze').length,2,reply.display);
        if (index >= 0) samples[version].push({ms,reads,calls});
      }
    }
    results[name] = samples.map(rows => {
      const times = rows.map(row => row.ms).sort((a,b)=>a-b);
      return {medianMs:times[2],minMs:times[0],maxMs:times[4],samples:rows};
    });
  }
  console.log(JSON.stringify({platform:process.platform,node:process.version,results},null,2));
});
