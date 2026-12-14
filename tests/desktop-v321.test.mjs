import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { conversation, executeDecision } from '../core/desktop-bridge.mjs';
import { resolveDesktopIntent, contextForDecision } from '../core/desktop-intent.mjs';
import { runDesktopTask } from '../core/desktop-task.mjs';
import { diagnosePc } from '../core/pc-diagnostics.mjs';
import { explainProjectFailure } from '../core/trusted-diagnostics.mjs';
import { inspectLog } from '../core/problem-diagnosis.mjs';
import { probeOllama } from '../core/doctor.mjs';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const cases = JSON.parse(await readFile(new URL('../benchmarks/desktop-v321-holdout.json', import.meta.url)));
const old = JSON.parse(await readFile(new URL('../benchmarks/desktop-v320-holdout.json', import.meta.url)));
const pairs = items => items.map(({tool, parameters}) => [tool, parameters]);
const memory = {status:'ok', totalBytes:1000, usedBytes:600, availableBytes:400};
const cpu = {status:'ok', utilizationPercent:20, sampleMs:500};
const diagnostics = {elapsedMs:1, nodePeakRssBytes:1024, childProcessesStarted:0};
const sizes = [10_000_000,8_000_000,1_572_864,30];
function directory(tool, folder = 'D:\\Fixture') {
  return { kind:tool, status:'completed', limits:{results:20}, coverage:{eligibleFiles:4, visitedEntries:4,
    skippedLinks:0, skippedSensitive:0, skippedOtherVolume:0, skippedNames:0, unreadable:0},
    directory:folder, drive:folder.slice(0,2), interpretation:tool === 'pc-folder-usage' ? 'observed-logical-bytes' : 'size-only',
    files:sizes.map((bytes,i) => ({path:'sample-' + i, bytes})), limitations:[], diagnostics,
    ...(tool === 'pc-folder-usage' && {observedBytes:42, directories:[], categories:[]}) };
}
function fixture() {
  const actual = [];
  function read(tool, p, result) { actual.push([tool,p]); return result; }
  return { actual, localPath: () => true, readers: {
    diagnose: options => {
      assert.equal(options.includeOperatingSystem, false);
      assert.ok(options.includeCpu === false || options.includeMemory === false);
      return read(options.includeCpu === false ? 'ram' : 'cpu', {}, {memory,cpu});
    },
    volume: drive => read('volume',{drive},{status:'ok',drive,freeBytes:20,totalBytes:50}),
    processes: ({processName}) => read('process-memory',{name:processName},{status:'completed',processName,
      matched:2,privateBytes:100,workingSetBytes:200}),
    folder: folder => read('folder',{folder},directory('pc-folder-usage',folder)),
    largeFiles: folder => read('large-files',{folder},directory('pc-large-files',folder)),
    memory: ({scope,query,limit,recall}) => read('memory',{scope,query,limit,recall},{matches:[],withheld:0,
      retrieval:{scope,query,recall}})
  }, knowledge: query => read('knowledge',{query},{status:'insufficient',matches:[],query,lookupQuery:query}),
  runCore: (intent, args, path) => {
    const result = intent === 'large-files' || intent === 'folder-usage' ? directory('pc-' + intent,path)
      : intent === 'cpu-ram' ? {cpu,memory,diagnostics,status:'completed',findings:[],operatingSystem:{},disk:{}}
      : intent === 'storage' ? {drive:'F:', volume:{status:'ok',freeBytes:20,totalBytes:50},status:'completed'}
      : {kind:'pc-apps',code:'unavailable',status:'unavailable',diagnostics};
    read('core',{args:[...args],path},result);
    return {version:1,status:result.status,result};
  }};
}

async function observe(item) {
  const io = fixture();
  const decision = await resolveDesktopIntent(item.question, {propose: () => assert.fail('unexpected model call')});
  const reply = await conversation({question:item.question}, io);
  return {decision,reply,actual:io.actual};
}

// Oracle reads only the fixed case and the transcript of the independent readers.
// It deliberately does not import the production coverage predicate.
function grade(item, {decision,reply,actual}) {
  assert.equal(decision.intent,item.intent);
  assert.deepEqual(decision.constraints,{readOnly:true,excluded:item.excluded ?? []});
  assert.deepEqual(pairs(decision.obligations),item.operations);
  for (const key of ['drive','folder']) {
    const values = [...new Set(item.operations.map(([,p]) => p[key]).filter(Boolean))];
    assert.equal(decision.scope[key],values.length === 1 ? values[0] : undefined);
  }
  assert.equal(reply.status,item.status);
  const expectedCalls = item.operations.map(([tool,params]) => {
    const {thresholdBytes, ...readerParameters} = params;
    return [tool,readerParameters];
  });
  assert.deepEqual(actual,expectedCalls);
  if (!expectedCalls.length) {
    assert.equal(reply.result?.calls,undefined);
    assert.equal(reply.context,undefined);
    return;
  }
  assert.deepEqual(pairs(reply.context.scope.obligations),item.operations);
  assert.deepEqual(pairs(reply.result.obligations),item.operations);
  assert.deepEqual(pairs(reply.result.calls.map(c => c.operation)),item.operations);
  for (const [i,[tool,p]] of item.operations.entries()) {
    const o = reply.result.obligations[i], call = reply.result.calls[i], step = reply.result.steps[i];
    assert.equal(o.status,'completed');
    assert.equal(o.step,step.id);
    assert.equal(step.id,decision.obligations[i].id);
    assert.equal(step.status,'completed');
    assert.equal(call.source,'host-tool');
    assert.equal(call.operation.id,o.id);
    assert.equal(call.status,'completed');
    const r = call.observation;
    if (tool === 'volume') assert.deepEqual(r,{status:'ok',drive:p.drive,freeBytes:20,totalBytes:50});
    if (tool === 'ram') assert.deepEqual(r,memory);
    if (tool === 'folder') assert.deepEqual(r,{status:'completed',directory:p.folder,drive:p.folder.slice(0,2),
      interpretation:'observed-logical-bytes',observedBytes:42});
    if (tool === 'process-memory') assert.deepEqual(r,{status:'completed',processName:p.name,matched:2,privateBytes:100,workingSetBytes:200});
    if (tool === 'large-files') {
      assert.deepEqual(r,{status:'completed',directory:p.folder,drive:p.folder.slice(0,2),interpretation:'size-only',
        thresholdBytes:p.thresholdBytes,sizes:sizes.filter(n => n > p.thresholdBytes)});
      for (const [i,size] of sizes.entries()) assert.equal(reply.display.includes('sample-' + i),size > p.thresholdBytes);
    }
  }
}

test('frozen compound holdout runs through the conversational executor and independent readers', async t => {
  for (const item of cases) await t.test(item.question, async () => grade(item,await observe(item)));
});

test('the oracle rejects mutated scope, threshold, tool, extra read, missing obligation and false completion', async () => {
  for (const [i,mutate] of [
    [2,r => r.actual[1][1].folder = 'Z:\\Other'],
    [2,r => r.decision.scope.folder = 'Z:\\Other'],
    [2,r => r.reply.context.scope.obligations[1].parameters.folder = 'Z:\\Other'],
    [0,r => r.actual[1][1].drive = 'Z:'], [0,r => r.actual.pop()],
    [2,r => r.reply.result.calls[1].observation.thresholdBytes++],
    [2,r => r.actual[1][0] = 'folder'], [0,r => r.actual.push(['startup',{}])],
    [0,r => r.reply.result.calls[2].observation = null],
    [0,r => r.reply.result.obligations[2].status = 'not-run']
  ]) {
    const item = cases[i], result = await observe(item);
    grade(item,result);
    mutate(result);
    assert.throws(() => grade(item,result));
  }
});

test('a missing drive measurement cannot complete, and a changed plan cannot dispatch', async () => {
  const item = cases[0], io = fixture();
  io.readers.volume = drive => drive === 'D:' ? {status:'ok',drive:'C:',totalBytes:1,freeBytes:1}
    : {status:'ok',drive,totalBytes:2,freeBytes:1};
  const reply = await conversation(item,io);
  assert.equal(reply.status,'partial');
  assert.deepEqual(reply.result.obligations.map(o => o.status),['completed','completed','unavailable']);
  const d = await resolveDesktopIntent(item.question);
  d.plan.obligations.pop();
  assert.equal((await executeDecision(d,item.question,false,io)).code,'scope-mismatch');
  const clean = fixture();
  const single = await resolveDesktopIntent('Free space on drive F:');
  single.route.drive = 'Z:';
  assert.equal((await executeDecision(single,'',false,clean)).code,'scope-mismatch');
  assert.deepEqual(clean.actual,[]);
});

const coreCall = (args,path) => [['core',{args,path}]];
const cpuRam = [['cpu',{}],['ram',{}]];
const combined = { ops:cpuRam, actual:coreCall(['pc','ask','Kiểm tra CPU và RAM']), scope:{targets:['cpu','ram']} };
const lookup = query => ({ ops:[['memory',{scope:'personal',query}]],
  actual:[['memory',{scope:'personal',query,limit:3,recall:true}]], followUp:{wait:'previous'}, source:'local-documents' });
const knowledge = (query, read = false) => ({ ops:[['knowledge',{query}]], source:'local-documents',
  ...(read && { actual:[['knowledge',{query}]], status:'unavailable' }) });
const large = thresholdBytes => ({ ops:[['large-files',{folder:'F:\\',thresholdBytes}]],
  actual:coreCall(['pc','large-files'],'F:\\'), scope:{targets:['large-files'],folder:'F:\\',thresholdBytes} });
const oldExpected = [
  { ops:[['ram',{}]], actual:[['ram',{}]], scope:{targets:['ram']} },
  combined,
  { ops:[['apps',{}]], actual:coreCall(['pc','apps']), scope:{targets:['apps']}, status:'unavailable' },
  combined,
  { ops:[['volume',{drive:'F:'}]], actual:coreCall(['pc','ask','Kiểm tra dung lượng ổ F:']), scope:{targets:['volume'],drive:'F:'} },
  combined,
  { ops:[['ram',{}],['volume',{drive:'E:'}]], actual:[['ram',{}],['volume',{drive:'E:'}]], compound:true },
  { ops:cpuRam, actual:cpuRam, compound:true, excluded:['processes'] },
  large(2_883_584),
  large(8_000_000),
  { ops:[['folder',{folder:'E:\\May chu!'}]], actual:coreCall(['pc','folder-usage'],'E:\\May chu!'),
    scope:{targets:['folder'],folder:'E:\\May chu!'} },
  lookup('dung luong o e'),
  lookup('amber compass'),
  knowledge('ENOENT có nghĩa là gì trong Node.js?'),
  knowledge('What does EADDRINUSE mean?'),
  knowledge('Giải thích cách đọc số liệu bộ nhớ vật lý',true),
  { ops:[['log',{signature:'ECONNREFUSED',query:'ECONNREFUSED',incomplete:false,
    inputDigest:createHash('sha256').update('npm error connect ECONNREFUSED').digest('hex')}]], source:'user-log' },
  { status:'rejected' },
  { status:'rejected' },
  { status:'clarify' },
  { status:'clarify' },
  { status:'clarify', missing:['drive'], followUp:{wait:'drive'} }
];

function gradeOld(item, expected, {decision,reply,actual}) {
  const {ops = [], status = 'completed', source = 'host-tool', followUp, compound} = expected;
  assert.equal(decision.intent,item.intent);
  assert.deepEqual([...decision.targets].sort(),[...item.targets].sort());
  assert.deepEqual(decision.constraints,{readOnly:true,excluded:expected.excluded ?? []});
  assert.deepEqual(decision.missing,expected.missing ?? []);
  assert.deepEqual(pairs(decision.obligations),ops);
  for (const key of ['drive','folder']) assert.equal(decision.scope[key],ops.find(([,p]) => key in p)?.[1][key]);
  assert.equal(decision.parameters.thresholdBytes,item.thresholdBytes);
  assert.deepEqual(actual,expected.actual ?? []);
  assert.equal(reply.status,status);
  assert.deepEqual(reply.followUp,followUp);
  if (ops.length) {
    assert.deepEqual(reply.result.calls.map(call => [call.operation.tool,call.operation.parameters,call.source]),
      ops.map(([tool,params]) => [tool,params,source]));
    assert.deepEqual(reply.result.obligations.map(o => [o.tool,o.parameters,o.status]),ops.map(([tool,p]) => [tool,p,status]));
  } else {
    assert.deepEqual(reply.result?.calls,undefined);
    assert.deepEqual(reply.result?.obligations,undefined);
  }
  if (item.thresholdBytes !== undefined) {
    assert.equal(reply.result.thresholdBytes,item.thresholdBytes);
    assert.deepEqual(reply.result.files.map(f => f.bytes),sizes.filter(n => n > item.thresholdBytes));
  }
  const context = reply.context;
  if (compound || expected.scope) {
    assert.equal(context.version,compound ? 2 : 1);
    assert.equal(context.source,compound ? 'host-measurement' : undefined);
    assert.ok(context.expiresAt > Date.now() && context.expiresAt <= Date.now() + 300_000);
    if (compound) {
      assert.deepEqual(Object.keys(context.scope),['obligations']);
      assert.deepEqual(pairs(context.scope.obligations),ops);
    } else assert.deepEqual(context.scope,expected.scope);
  } else assert.equal(context,undefined);
  if (context || followUp) {
    const {expiresAt,...state} = reply.session;
    assert.ok(expiresAt > Date.now() && expiresAt <= Date.now() + 300_000);
    assert.deepEqual(state,{phase:followUp ? 'waiting' : status,source:'host',...(context && {context}),...(followUp && {followUp})});
  } else assert.equal(reply.session,undefined);
}

test('all 22 original holdout turns verify obligations, exact invocations and the next session', async t => {
  assert.equal(old.length,22);
  assert.equal(oldExpected.length,old.length);
  for (const [i,item] of old.entries()) await t.test(item.question,async () => gradeOld(item,oldExpected[i],await observe(item)));
});

test('the original holdout oracle catches wrong lookup scope, extra log probes and invented session state', async () => {
  for (const [i,mutate] of [
    [11,r => { r.actual[0][1].scope = 'other'; }],
    [12,r => { r.reply.result.calls[0].operation.parameters.query = 'another note'; }],
    [15,r => { r.reply.status = 'completed'; }],
    [16,r => { r.actual.push(['core',{args:['pc','diagnose']}]); }],
    [16,r => { r.reply.context = {version:1,scope:{targets:['cpu']}}; }],
    [21,r => { delete r.reply.session; }]
  ]) {
    const result = await observe(old[i]);
    gradeOld(old[i],oldExpected[i],result);
    mutate(result);
    assert.throws(() => gradeOld(old[i],oldExpected[i],result));
  }
});

test('user log signatures remain attributed and host reason codes remain authoritative', () => {
  for (const signature of ['output-spam-limit','snapshot-source-entries']) {
    const log = inspectLog('npm error ' + signature);
    assert.equal(log.source,'user-log');
    assert.doesNotMatch(log.display,/Lý do dừng theo mã host|đã dừng vì/u);
  }
  assert.match(explainProjectFailure('output-spam-limit','',{node:'26'}).observation,/64 MiB/u);
});

test('note search records a completed lookup even when no note matches', async () => {
  const reply = await conversation({question:'Recall my note about Amber Compass'}, fixture());
  assert.equal(reply.status,'completed');
  assert.equal(reply.result.obligations[0].tool,'memory');
  assert.equal(reply.result.calls[0].observation.outcome,'not-found');
});

test('note evidence binds matching records to the actual query and separates missing input and read errors', async () => {
  const io = fixture();
  const question = 'Recall my note about Amber Compass';
  const calls = [];
  const note = {id:'amber-id',scope:'personal',title:'Amber Compass',updatedAt:'2026-12-01T00:00:00Z',
    verification:'unverified',excerpt:'Fixture note',source:'fixture.md'};
  io.readers.memory = ({scope,query,limit,recall}) => {
    calls.push({scope,query,limit,recall});
    return { matches:[note], retrieval:{scope,query,recall} };
  };
  const found = await conversation({question},io);
  assert.equal(found.status,'completed');
  assert.deepEqual(calls,[{scope:'personal',query:'amber compass',limit:3,recall:true}]);
  assert.deepEqual(found.result.calls[0].observation,{status:'ok',scope:'personal',query:'amber compass',recall:true,
    matches:1,noteIds:['amber-id'],outcome:'found'});
  assert.match(found.display,/Fixture note[\s\S]+fixture\.md/u);
  assert.equal(found.context,undefined);
  assert.equal((await conversation({question:'Recall my note'},io)).status,'clarify');
  assert.equal((await conversation({question:question + ' and explain ENOENT'},io)).status,'clarify');
  assert.equal(calls.length,1);
  io.readers.memory = () => ({matches:[note],retrieval:{scope:'personal',query:'another note',recall:true}});
  const wrong = await conversation({question},io);
  assert.equal(wrong.status,'unavailable');
  assert.doesNotMatch(wrong.display,/Fixture note/u);
  io.readers.memory = () => { throw Error('fixture private path'); };
  const failed = await conversation({question},io);
  assert.equal(failed.status,'failed');
  assert.equal(failed.result.calls[0].status,'failed');
  assert.doesNotMatch(JSON.stringify(failed),/fixture private path/u);
});

test('a fixed error definition cannot complete a second unanswered question', async () => {
  const io = fixture();
  const reply = await conversation({question:'What does ENOENT mean and why did Quartz fail?'}, io);
  assert.equal(reply.status,'partial');
  assert.deepEqual(io.actual,[['knowledge',{query:'why did Quartz fail?'}]]);
  assert.deepEqual(reply.result.obligations.map(o => o.status),['completed','unavailable']);
  assert.equal(reply.context,undefined);
});

test('passages can complete a lookup while leaving an explanation unsupported', async () => {
  const io = fixture();
  const match = {reference:1,title:'QuartzProtocol',excerpt:'QuartzProtocol uses a local fixture.',
    source:'documents/fixture.md',start:1,end:1,verification:'unverified'};
  io.knowledge = query => ({status:'references',query,matches:[match],
    lookupQuery:query === 'Tra cứu tài liệu QuartzProtocol' ? 'QuartzProtocol' : query});
  const lookup = await conversation({question:'Tra cứu tài liệu QuartzProtocol'},io);
  assert.equal(lookup.status,'completed');
  const explanation = await conversation({question:'Why does QuartzProtocol fail?'},io);
  assert.equal(explanation.status,'partial');
  assert.equal(explanation.result.calls[0].observation.outcome,'retrieved');
  assert.equal(explanation.result.obligations[0].status,'partial');
  assert.match(explanation.display,/documents\/fixture.md#L1-L1.*chưa xác minh/u);
});

test('a log observation does not verify a requested root cause', async () => {
  const reply = await conversation({question:'Xác định nguyên nhân gốc\nnpm error connect ECONNREFUSED'}, fixture());
  assert.equal(reply.status,'partial');
  assert.equal(reply.result.obligations[0].tool,'log');
  assert.equal(reply.result.calls[0].source,'user-log');
  assert.match(reply.display,/Chưa xác nhận nguyên nhân/u);
});

test('a host-style signature in user log cannot authorize extra probes or replace missing documentation', async () => {
  const io = fixture();
  io.readers.documents = (query, {signal}) => {
    assert.ok(signal instanceof AbortSignal);
    io.actual.push(['documents',{query}]);
    return {status:'insufficient',matches:[],query,lookupQuery:query};
  };
  const reply = await conversation({question:'npm error output-spam-limit\nKeep the input as log data'},io);
  assert.equal(reply.status,'partial');
  assert.deepEqual(io.actual,[['documents',{query:'Giới hạn nhật ký npm và output-spam-limit'}]]);
  assert.deepEqual(reply.result.calls.map(c => [c.operation.tool,c.source,c.status]),[
    ['log','user-log','completed'],['runtime','host-tool','completed'],['documents','local-documents','unavailable']]);
  assert.doesNotMatch(reply.display,/Lý do dừng theo mã host|đã dừng vì/u);
  assert.equal(reply.context,undefined);
});

test('a directory reader reporting a different folder cannot satisfy the request', async () => {
  const io = fixture();
  io.readers.folder = () => ({...directory('pc-folder-usage'), directory:'E:\\Other'});
  const reply = await conversation({question:'Đo RAM và dung lượng thư mục "D:\\Fixture"'}, io);
  assert.equal(reply.status,'partial');
  assert.equal(reply.result.obligations[1].status,'unavailable');
  assert.equal(reply.result.calls[1].observation,null);
});

test('direct scan rejects substituted drive, directory, type, threshold and escaping file paths', async () => {
  for (const changed of [
    {drive:'E:'}, {directory:'F:\\Elsewhere'}, {kind:'pc-folder-usage'}, {interpretation:'observed-logical-bytes'},
    {thresholdBytes:7}, {files:[{path:'..\\other.bin',bytes:10_000_000}]}, {limitations:['scan-root-changed']}
  ]) {
    const io = fixture();
    const core = io.runCore;
    io.runCore = (...args) => {
      const reply = core(...args);
      return {...reply,result:{...reply.result,...changed}};
    };
    const answer = await conversation({question:'Find files larger than 8 MB on drive F:'},io);
    assert.equal(answer.status,'unavailable',JSON.stringify(changed));
    assert.equal(answer.result.obligations[0].status,'unavailable');
    assert.equal(answer.result.files,undefined);
    assert.deepEqual(io.actual,coreCall(['pc','large-files'],'F:\\'));
  }
});

test('insufficient technical evidence has the same public status through both bridge operations', () => {
  for (const operation of ['ask','knowledge']) {
    const child = spawnSync(process.execPath,['core/desktop-bridge.mjs'],{input:JSON.stringify({
      version:1, operation, question:'Giải thích lỗi ZZXQ9000'
    }),encoding:'utf8',timeout:8000});
    assert.equal(child.status,0);
    assert.equal(JSON.parse(child.stdout).status,'unavailable');
  }
});

test('a topic scan cannot authorize an unparsed selector or an unknown environment tool', async () => {
  for (const question of ['Kiểm tra RAM của Chrome trên ổ C','Đo RAM CPU GPU trong thư mục D:\\K',
    'Kiểm tra môi trường Node npm GPU','Recall my note about Amber and check RAM',
    'What does ENOENT mean and what does EACCES mean?']) {
    const io = fixture();
    assert.equal((await conversation({question},io)).status,'clarify',question);
    assert.deepEqual(io.actual,[]);
  }
});

test('repeat with two antecedents asks for scope and with a sole pending confirmation uses it', async () => {
  const followUp = {wait:'resume-topic',topic:'health'};
  const context = contextForDecision(await resolveDesktopIntent('Xem dung luong o D'),'completed');
  assert.equal((await resolveDesktopIntent('Đo lại',{context,followUp})).intent,'clarification');
  assert.deepEqual((await resolveDesktopIntent('Đo lại',{followUp})).targets,['health']);
  const first = await conversation(cases[0],fixture());
  const repeat = await conversation({question:'Đo lại',context:first.context},fixture());
  assert.deepEqual(pairs(repeat.result.obligations),cases[0].operations);
});

test('health propagates caller abort through checkup to the CPU sampler', async () => {
  let samples = 0, started;
  const sampling = new Promise(resolve => started = resolve);
  const controller = new AbortController();
  const system = {platform:()=>'win32',cpus:()=>{ samples++; started(); return [{times:{user:1,sys:1,idle:1}}]; }};
  const job = runDesktopTask({topics:['health'],goal:'fixture'}, { signal:controller.signal, readers:{checkup:{
    system:({signal}) => diagnosePc({system,signal,includeOperatingSystem:false,wait:()=>wait(50)}),
    processes:() => ({status:'unavailable'})
  }}});
  await sampling;
  controller.abort();
  assert.equal((await job).status,'cancelled');
  await wait(80);
  assert.equal(samples,1);
});

test('loopback probe closes the pending request on parent cancellation', async () => {
  const controller = new AbortController();
  let closed;
  const connectionClosed = new Promise(resolve => closed = resolve);
  const server = createServer(req => {
    req.on('close',closed);
    controller.abort();
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  try {
    assert.equal(await probeOllama(server.address().port,undefined,controller.signal),'unavailable');
    await connectionClosed;
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('third independent handler occupies the first free slot', async () => {
  const events = [];
  let release;
  const gate = new Promise(resolve => release = resolve);
  const job = runDesktopTask({topics:['ram','cpu','apps'],goal:'fixture'},{deadlineMs:1000,handlers:{
    ram:async () => {await gate; events.push('end ram');return {status:'completed',evidence:'fixture'};},
    cpu:async () => {await wait(5);events.push('end cpu');return {status:'completed',evidence:'fixture'};},
    apps:() => {events.push('start apps');release();return {status:'completed',evidence:'fixture'};}
  }});
  assert.equal((await job).status,'completed');
  assert.deepEqual(events,['end cpu','start apps','end ram']);
});
