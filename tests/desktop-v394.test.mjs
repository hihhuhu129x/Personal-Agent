import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runRoutine } from '../core/desktop-routine.mjs';
import { conversation } from '../core/desktop-bridge.mjs';
import { readTasks } from '../core/personal-task-store.mjs';
import { createOllamaBackend } from '../models/ollama-backend.mjs';
import { cpu, memory, tasks, utcClock } from './fixtures/desktop-v394.mjs';
import { fixtureModel, fixtureRam, jsonReply, serveOllama, withOllamaMetadata } from './fixtures/ollama.mjs';

const packet = preset => ({ version:1, operation:'routine-run', preset });
const record = ([name,dueDate,status],index) => ({ id:'00000000-0000-4000-8000-' + String(index).padStart(12,'0'),
  title:'PrivateRoutineMarker ' + name, description:name === 'hidden' ? 'redis://:FAKE_CREDENTIAL_394@host.invalid' : 'Synthetic task.',
  dueDate,status,priority:'normal',checklist:[],createdAt:'2026-01-01T00:00:00.000Z',updatedAt:'2026-01-01T00:00:00.000Z' });
const now = () => utcClock;

async function stores(t) {
  const root = await mkdtemp(join(process.env.PA_TEST_FIXTURE_ROOT ?? tmpdir(),'pa-v394-'));
  t.after(() => rm(root,{ recursive:true,force:true }));
  const files = [join(root,'tasks','tasks.json'),join(root,'knowledge','records.json')];
  await mkdir(join(root,'tasks'));
  await mkdir(join(root,'knowledge'));
  const original = [JSON.stringify({ schemaVersion:1,tasks:tasks.map(record) }) + '\n', '{"schemaVersion":1,"records":[]}\n'];
  await Promise.all(files.map((file,i) => writeFile(file,original[i])));
  const verify = async () => assert.deepEqual(await Promise.all(files.map(file => readFile(file,'utf8'))),original,
    'Routine changed snapshot bytes');
  return { root,verify,read:options => readTasks({ ...options,root }) };
}

test('U11 · PC preset uses two independent bounded reads and retains valid partial evidence', async () => {
  const calls = [];
  const run = (diagnose,options) => runRoutine(packet('pc-resources'),{ now,readers:{ diagnose,
    tasks:() => assert.fail('PC read the task store'), memory:() => assert.fail('PC read knowledge') },...options });
  const full = await run(({ includeCpu,includeMemory,includeOperatingSystem,drive,signal }) => {
    calls.push([includeCpu,includeMemory,includeOperatingSystem,drive,signal instanceof AbortSignal]);
    return { cpu:{ ...cpu,model:'discard-host-name' },memory,untrusted:'ignore' };
  });
  assert.deepEqual(calls,[[true,false,false,undefined,true],[false,true,false,undefined,true]]);
  const at = new Date(utcClock).toISOString();
  assert.deepEqual(full,{ version:1,status:'completed',result:{ preset:'pc-resources',at,
    cpu:{ utilizationPercent:37.5,sampleMs:502 },memory:{ totalBytes:8192,availableBytes:3072,usedBytes:5120 } } });
  const partial = await run(({ includeCpu }) => {
    if (includeCpu) throw new Error('PRIVATE_PC_ERROR');
    return { memory };
  });
  assert.equal(partial.status,'partial');
  assert.equal(partial.result.cpu,null);
  assert.equal(partial.result.memory.availableBytes,3072);
  assert.equal((await run(() => ({ cpu:{ ...cpu,utilizationPercent:102 },memory:{ ...memory,usedBytes:1 } }))).status,'unavailable');
  const timeout = await run(({ includeCpu }) => includeCpu ? new Promise(() => {}) : { memory },{ deadlineMs:15 });
  assert.deepEqual(timeout,partial);
  const controller = new AbortController();
  const cancelled = await run(({ includeCpu }) => { if (includeCpu) controller.abort(); return { memory }; },{ signal:controller.signal });
  assert.deepEqual(cancelled,{ version:1,status:'cancelled',result:{ preset:'pc-resources',at } });
});

test('U12 · reminder groups respect local calendar and filter closed and sensitive records', () => {
  const source = `import { runRoutine } from './core/desktop-routine.mjs';
    const { tasks, utcClock } = await import('./tests/fixtures/desktop-v394.mjs');
    const record = ${record.toString()};
    const reply = await runRoutine(${JSON.stringify(packet('task-reminders'))}, { now:() => utcClock,
      readers:{ tasks:() => ({ tasks:tasks.map(record),withheld:0 }), diagnose:() => { throw Error('wrong preset'); } } });
    console.log(JSON.stringify(reply));`;
  const child = spawnSync(process.execPath,['--input-type=module','-e',source],{ encoding:'utf8',windowsHide:true,
    env:{ ...process.env,TZ:'Asia/Bangkok' } });
  assert.equal(child.status,0,child.stderr);
  const reply = JSON.parse(child.stdout);
  assert.equal(reply.status,'completed');
  assert.deepEqual(reply.result.counts,{ overdue:1,today:1,upcoming:1 });
  assert.deepEqual(reply.result.items.map(({ title,bucket }) => [title,bucket]),
    [['PrivateRoutineMarker overdue','overdue'],['PrivateRoutineMarker today','today'],['PrivateRoutineMarker upcoming','upcoming']]);
  assert.ok(!child.stdout.includes('FAKE_CREDENTIAL_394'));
});

test('U13 · executing both presets leaves actual snapshot bytes intact', async t => {
  const { root,read,verify } = await stores(t);
  let taskReads = 0, pcReads = 0;
  const readers = { fixtureRoot:root, tasks:options => { taskReads++; return read(options); },
    diagnose:() => { pcReads++; return { cpu,memory }; } };
  for (const preset of ['task-reminders','pc-resources']) {
    assert.equal((await runRoutine(packet(preset),{ now,readers })).status,'completed');
    await verify();
  }
  assert.deepEqual([taskReads,pcReads],[1,2]);
});

test('U14 · offline routine and model payload capture', async t => {
  const { root,read } = await stores(t);
  const payloads = [];
  const endpoint = await serveOllama(t,withOllamaMetadata(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    payloads.push(Buffer.concat(chunks).toString('utf8'));
    jsonReply(res,{ model:fixtureModel,done:true,done_reason:'stop',prompt_eval_count:100,eval_count:10,eval_duration:1e6,
      message:{ role:'assistant',content:JSON.stringify({ type:'final',text:'Fixture reached the model.' }) } });
  }));
  const modelOptions = { endpoint,model:fixtureModel,readAvailableBytes:fixtureRam };
  const fixed = Date.parse('2026-12-05T09:00:00.000Z');
  const reminder = await runRoutine(packet('task-reminders'),{ now:() => fixed,readers:{ tasks:read, fixtureModel:modelOptions } });
  assert.equal(reminder.status,'completed');
  assert.ok(reminder.result.items.length > 0);
  await runRoutine(packet('pc-resources'),{ now,readers:{ diagnose:() => ({cpu,memory}), fixtureModel:modelOptions } });
  assert.ok(!JSON.stringify(payloads).includes('PrivateRoutineMarker'),'Private routine marker in model payload');
  assert.equal(payloads.length,0);
  await createOllamaBackend(modelOptions).next({ task:'Positive model packet control.',tools:[],observations:[] },
    { signal:new AbortController().signal });
  assert.equal(payloads.length,1,root);
});

test('U15 · preset, metadata and command are exact allowlist inputs', async () => {
  let reached = 0;
  const reader = () => { reached++; return { tasks:[],withheld:0 }; };
  for (const request of [packet('command'),packet('pc-resources; npm test'),{ ...packet('task-reminders'),command:'echo fixture' },
    { ...packet('pc-resources'),path:'fixture' },{ ...packet('task-reminders'),session:{} },{ ...packet('task-reminders'),version:2 },
    { ...packet('pc-resources'),localModel:true },{ ...packet('pc-resources'),grant:true },packet({ command:'fixture' })]) {
    assert.deepEqual(await runRoutine(request,{ readers:{ tasks:reader,diagnose:reader } }),
      { version:1,status:'rejected',code:'invalid-routine' });
    const processReply = spawnSync(process.execPath,['core/desktop-bridge.mjs'],{ input:JSON.stringify(request),encoding:'utf8',windowsHide:true });
    assert.deepEqual(JSON.parse(processReply.stdout),{ version:1,status:'rejected',code:'invalid-routine' });
  }
  assert.equal(reached,0);
});

test('U17 · finite reminder projection, unchanged frame and no routine dispatch through Ask', async () => {
  const rows = Array.from({ length:128 },(_,index) => record(['x'.repeat(130),'2000-01-01','pending'],index));
  const result = await runRoutine(packet('task-reminders'),{ now,readers:{ tasks:() => ({ tasks:rows,withheld:0 }) } });
  assert.equal(result.result.counts.overdue,128);
  assert.equal(result.result.items.length,8);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 2 * 1024);
  const call = request => JSON.parse(spawnSync(process.execPath,['core/desktop-bridge.mjs'],
    { input:request,encoding:'utf8',windowsHide:true }).stdout);
  assert.equal(call(JSON.stringify(packet('pc-resources')).padEnd(4097,' ')).code,'frame-input-limit');
  let measured = 0;
  const ask = await conversation({ question:'Máy chạy chậm. Chỉ đo RAM.' },{ readers:{
    diagnose:() => { measured++; return { memory }; },tasks:() => assert.fail('Unrelated Ask read reminders'),
    routine:() => assert.fail('Unrelated Ask fired a routine') } });
  assert.equal(measured,1);
  assert.equal(ask.result.budget.reads,1);
  assert.equal(ask.result?.preset,undefined);
});
