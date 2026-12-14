import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { conversation } from '../core/desktop-bridge.mjs';
import { resolveDesktopIntent } from '../core/desktop-intent.mjs';
import { diagnosePc } from '../core/pc-diagnostics.mjs';
import { readTasks } from '../core/personal-task-store.mjs';
import { desktopTasks } from '../core/personal-task-desktop.mjs';
import { localTaskDate } from '../core/personal-task-schema.mjs';
import { searchKnowledge } from '../core/knowledge/search.mjs';
import { editKnowledge } from '../core/knowledge/store.mjs';
import { taskRecord } from '../tests/fixtures/desktop-v393.mjs';

const request = { version:1,operation:'ask',question:'Đo CPU và RAM, xem công việc hôm nay và nhắc lại terminal mặc định của tôi.' };
const summarize = values => {
  const sorted = [...values].sort((a,b) => a-b);
  return { median:sorted[Math.floor(sorted.length/2)],max:sorted.at(-1) };
};

async function measure(root) {
  const reads = [];
  const timing = performance.now();
  const reply = await conversation(request,{ readers:{
    diagnose(options) { reads.push(options.includeCpu === false ? 'ram' : 'cpu'); return diagnosePc(options); },
    personalTasks(options) { reads.push('personal-tasks'); return readTasks({root,...options}); },
    memory(options) { reads.push('memory'); return searchKnowledge({root,...options}); }
  } });
  assert.equal(reply.status,'completed',reply.display);
  assert.deepEqual(reads,['cpu','ram','personal-tasks','memory']);
  assert.equal(reply.result.budget.reads,reads.length);
  assert.match(reply.display,/Aurora/u);
  console.log(JSON.stringify({ ms:performance.now()-timing,nodePeakRssKiB:process.resourceUsage().maxRSS,reads }));
}

async function compare(baseline) {
  assert.ok(baseline,'Pass the extracted V3.9.4 source directory.');
  assert.equal(process.platform,'win32');
  const previous = await import(pathToFileURL(resolve(baseline,'core/desktop-intent.mjs')));
  const resolvers = [previous.resolveDesktopIntent,resolveDesktopIntent];
  const questions = ['Đo CPU và RAM.','Chỉ đo RAM.','Công việc nào sắp đến hạn?','Terminal mặc định của tôi là gì?',
    'Nhắc lại ghi chú Amber Compass.','Đo dung lượng ổ D.','EBADENGINE có nghĩa là gì?'];
  const samples = [[],[]];
  for (let round = -2; round < 9; round++) {
    for (const variant of round % 2 ? [1,0] : [0,1]) {
      const start = performance.now();
      for (let repeat = 0; repeat < 75; repeat++) {
        for (const question of questions) assert.notEqual((await resolvers[variant](question)).intent,'composite');
      }
      if (round >= 0) samples[variant].push((performance.now() - start) * 1000 / (75 * questions.length));
    }
  }
  const root = await mkdtemp(join(process.env.PA_TEST_FIXTURE_ROOT ?? tmpdir(),'pa-v400-perf-'));
  try {
    await editKnowledge({ root,scope:'personal',change:{ title:'Aurora',text:'Tôi thích dùng CMD.',
      source:'benchmark',kind:'user-note',category:'preference' } });
    const saved = await desktopTasks({version:1,operation:'task-save',record:{ ...taskRecord,dueDate:localTaskDate(Date.now()) }},{root});
    assert.equal(saved.status,'completed');
    const runs = [];
    for (let index = -1; index < 5; index++) {
      const start = performance.now();
      const child = spawnSync(process.execPath,[fileURLToPath(import.meta.url),'--sample',root],{
        encoding:'utf8',windowsHide:true,timeout:60_000 });
      const wallMs = performance.now() - start;
      assert.equal(child.status,0,child.error?.message ?? child.stderr);
      if (index >= 0) runs.push({ ...JSON.parse(child.stdout),wallMs });
    }
    console.log(JSON.stringify({ resolverUsPerRequest:samples.map(summarize),compositeMs:summarize(runs.map(run => run.ms)),
      wallMs:summarize(runs.map(run => run.wallMs)),peakNodeRssKiB:Math.max(...runs.map(run => run.nodePeakRssKiB)),
      readers:runs[0].reads,runs },null,2));
  } finally {
    await rm(root,{recursive:true,force:true});
  }
}

if (process.argv[2] === '--sample') await measure(process.argv[3]);
else await compare(process.argv[2]);
