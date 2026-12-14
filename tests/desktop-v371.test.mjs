import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withFixture } from '../benchmarks/desktop-v370-holdout.mjs';
import { conversation } from '../core/desktop-bridge.mjs';
import { obligation } from '../core/desktop-obligations.mjs';
import { runDesktopTask } from '../core/desktop-task.mjs';
import { cpuUtilization } from '../core/pc-diagnostics.mjs';
import { inspectDiagnosticRepository } from '../core/repository-tools.mjs';
import { parseProcessSamples } from '../core/windows-processes.mjs';

const slow = 'Máy chạy chậm.';
const gib = 1024 ** 3;
const firstTime = 1_800_000_000_000;

function windows({ available = 8, utilization = 36, processCpu = 0 } = {}) {
  let at = firstTime - 1_000;
  const trace = [];
  const memory = available === 'denied' ? {status:'unavailable',code:'access-denied'}
    : {status:'ok',totalBytes:16*gib,availableBytes:available*gib,usedBytes:(16-available)*gib,usedPercent:100-available/16*100};
  const cpu = {status:'ok',utilizationPercent:utilization,sampleMs:500,logicalProcessors:8};
  const readers = {
    async diagnose({ includeMemory, includeCpu, includeOperatingSystem }) {
      const tool = includeCpu === false ? 'ram' : 'cpu';
      trace.push({ tool, includeMemory, includeCpu, includeOperatingSystem });
      return tool === 'ram' ? {memory} : {cpu};
    },
    async processes({ signal, ...parameters }) {
      assert.ok(signal instanceof AbortSignal);
      trace.push({ tool:'processes', ...parameters });
      return {status:'completed',logicalProcessors:8,topMemory:[],limitations:[],checks:[],
        coverage:{observed:1,new:0,disappeared:0,identityChanged:0},
        topCpu:processCpu ? [{pid:45,name:'fixture',cpuPercent:processCpu,sampleMs:850}] : []};
    }
  };
  const runCore = async (intent, command) => {
    trace.push({tool:intent,command});
    assert.equal(intent, 'cpu-ram');
    return {status:'completed',result:{status:'completed',memory,cpu,operatingSystem:{status:'not-requested'},
      disk:{status:'not-requested'},findings:[],diagnostics:{elapsedMs:500,nodePeakRssBytes:0,childProcessesStarted:0}}};
  };
  return { trace, ask(question, previous) {
    at += 1_000;
    return conversation({question,session:previous?.session},{structured:true,readers,runCore,now:() => at});
  } };
}

const basicOperations = [obligation('ram'), obligation('cpu')];
const basicTrace = [
  {tool:'ram',includeMemory:undefined,includeCpu:false,includeOperatingSystem:false},
  {tool:'cpu',includeMemory:false,includeCpu:undefined,includeOperatingSystem:false}
];

function assertWindowsRender(reply, ramStatus) {
  const { result } = reply;
  const hasRam = ramStatus === 'completed';
  assert.deepEqual(result.obligations.map(({tool,status}) => [tool,status]), [['ram',ramStatus],['cpu','completed']]);
  assert.deepEqual(result.calls.map(({operation}) => operation), basicOperations);
  assert.deepEqual(result.calls.map(({source,status,observedAt}) => [source,status,observedAt]),
    [['host-tool',ramStatus,hasRam ? firstTime : undefined],['host-tool','completed',firstTime]]);
  assert.equal(result.calls[0].observation?.availableBytes, hasRam ? 8*gib : undefined);
  assert.equal(result.calls[1].observation.utilizationPercent, 36);
  assert.equal(reply.session.task.data.scope, 'Máy Windows hiện tại');
  assert.deepEqual(result.completion, {evidence:hasRam ? 'complete' : 'incomplete',cause:'unverified',
    stop:hasRam ? 'evidence-collected' : 'missing-evidence'});
  assert.equal(result.reasoning.verifiedCause, false);
  assert.equal(reply.status, 'partial', 'diagnostic status');
  // Compare the entire renderer output for the fixed evidence, including any
  // extra claims. This contract intentionally covers only these fixtures.
  assert.equal(reply.display, [
    'Kết quả · một phần',
    hasRam ? 'RAM vật lý\nĐang dùng 8 GiB, còn khả dụng 8 GiB trên tổng 16 GiB (Windows).'
      : 'RAM vật lý · thiếu dữ liệu\nHệ điều hành từ chối truy cập',
    'CPU\n36.0% bận trong mẫu 500 ms (Windows).',
    (hasRam ? 'RAM khả dụng 50.000% trong mẫu. Mẫu hiện tại ít hỗ trợ giả thuyết áp lực RAM kéo dài.' : 'Chưa có mẫu RAM hợp lệ.')
      + ' CPU bận 36.0% trong mẫu. Mẫu hiện tại ít hỗ trợ giả thuyết tải CPU kéo dài.'
      + '\nNguyên nhân máy chậm chưa được xác minh.'
      + '\nCho biết thao tác và thời điểm máy chậm để chọn phép kiểm tra tiếp có phạm vi rõ.'
  ].join('\n\n'), 'display for the observed evidence');
}

test('P1 Windows renderer and completion agree with the measured obligations', async () => {
  const normal = windows();
  const reply = await normal.ask(slow);
  assertWindowsRender(reply, 'completed');
  assert.deepEqual(normal.trace, basicTrace);
  const missing = await windows({available:'denied'}).ask(slow);
  assertWindowsRender(missing, 'unavailable');
  for (const display of ['Nguyên nhân máy chậm đã được xác minh.', 'The measurements establish the root cause.'])
    assert.throws(() => assertWindowsRender({...reply,display:reply.display + '\n' + display}, 'completed'), /display for/u);
  assert.throws(() => assertWindowsRender({...reply,status:'completed'}, 'completed'), /diagnostic status/u);
  assert.throws(() => assertWindowsRender({...missing,status:'completed'}, 'unavailable'), /diagnostic status/u);
  const falseReceipt = {...missing.result,completion:{evidence:'complete',cause:'unverified',stop:'evidence-collected'}};
  assert.throws(() => assertWindowsRender({...missing,result:falseReceipt}, 'unavailable'), /incomplete/u);
});

test('P1 repository trace binds operation, parameters, root, events and checkout identity', async () => {
  await withFixture(async root => {
    const operations = [obligation('analyze',{event:'e2-1'}), obligation('map',{event:'e2-2'})];
    const trace = [];
    const identities = [];
    const reply = await runDesktopTask({goal:'Đối chiếu fixture',obligations:operations,project:{
      root,identity:null,events:{'e2-1':{module:'sharp'},'e2-2':{path:'package.json'}},
      bindIdentity: value => identities.push(value)
    }}, {readers:{ repository:async (binding, operation, signal) => {
      trace.push({binding,operation});
      return inspectDiagnosticRepository(binding, operation, signal);
    } }});
    const [identity] = identities;
    assert.equal(identities.length, 1);
    assert.match(identity, /^[a-f\d]{24}$/u);
    assert.notEqual(identity, '0'.repeat(24));
    const expectedTrace = [
      {binding:{root,identity:null,event:'e2-1',module:'sharp'},operation:operations[0]},
      {binding:{root,identity,event:'e2-2',path:'package.json'},operation:operations[1]}
    ];
    const assertTrace = (dispatches, calls) => {
      assert.deepEqual(dispatches, expectedTrace, 'repository dispatch binding');
      assert.deepEqual(calls.map(call => [call.operation,call.source,call.status,call.observation?.event]),
        operations.map(operation => [operation,'host-tool','completed',operation.parameters.event]), 'repository receipt');
    };
    assertTrace(trace, reply.result.calls);
    assert.deepEqual(reply.result.calls[0].observation.declaredIn, ['dependencies']);
    assert.equal(reply.result.calls[1].observation.pathObserved, true);
    assert.equal(reply.status, 'completed');
    assert.deepEqual(reply.result.completion, {evidence:'complete',cause:'unverified',stop:'evidence-collected'});
    for (const change of [{root:root + '-wrong'}, {path:'config/wrong.json'}, {event:'e2-1'}, {identity:'0'.repeat(24)}])
      assert.throws(() => assertTrace([trace[0],{...trace[1],binding:{...trace[1].binding,...change}}], reply.result.calls),
        /repository dispatch binding/u);
    const wrong = structuredClone(reply.result.calls);
    wrong[1].operation.parameters.event = 'e2-1';
    assert.throws(() => assertTrace(trace, wrong), /repository receipt/u);

    const selected = await conversation({question:'Chẩn đoán dự án "' + root + '" bị lỗi.'});
    const diagnosis = await conversation({question:'Error: Cannot find module "sharp"',session:selected.session});
    assert.equal(diagnosis.session.task.data.repository, identity);
    assert.equal(diagnosis.status, 'partial');
    assert.deepEqual(diagnosis.result.completion, {evidence:'complete',cause:'unverified',stop:'evidence-collected'});
    assert.equal(diagnosis.result.reasoning.verifiedCause, false);
    assert.equal(diagnosis.display, [
      'Dự án · ' + root + '.',
      'Dấu hiệu bạn cung cấp · Cannot find module. Dấu hiệu phù hợp với MODULE_NOT_FOUND.',
      'Module bạn cung cấp · sharp.',
      'Node.js không phân giải được tên gói hoặc đường dẫn module mà bên gọi yêu cầu.',
      'Khả năng · Tên import có thể sai, tệp tương đối có thể thiếu hoặc dependency có thể không nằm trong cây đã cài.',
      'Kiểm tra tiếp · Tìm import và tệp gọi trong stack. Với đường dẫn tương đối, kiểm tra tệp từ thư mục tệp gọi. Với tên gói, đối chiếu tên trong manifest, lockfile và log cài.',
      'Nếu manifest xác nhận thiếu dependency đã khai báo, xem bước cài cần duyệt trong Dự án tin cậy.',
      'Chưa xác nhận nguyên nhân trên máy.',
      'Nguồn tham khảo · Node.js, CommonJS module resolution · https://nodejs.org/api/modules.html#all-together',
      'MODULE_NOT_FOUND (e2-1) · Manifest root khai báo module trong dependencies. Cài đặt và phân giải module của lần chạy chưa được xác minh.',
      'Nguyên nhân của lần chạy chưa được xác minh.',
      'Đối chiếu import, tệp gọi và manifest của đúng package hoặc workspace trong lần chạy lỗi.'
    ].join('\n'));
  });
});

test('P2 one busy logical CPU can be visible in a moderate whole-machine sample', async () => {
  const counters = (user,idle) => Array.from({length:8}, () => ({model:'fixture',times:{user,sys:0,idle}}));
  assert.equal(cpuUtilization(counters(0,0),counters(41,59),true), 41);
  const processSample = parseProcessSamples(JSON.stringify([
    [[45,'fixture','1','0','10000000','0','0']],
    [[45,'fixture','1','10000000','20000000','0','0']]
  ]), 8);
  assert.equal(processSample.topCpu[0].cpuPercent, 12.5);
  const hot = windows({utilization:41,processCpu:processSample.topCpu[0].cpuPercent});
  const reply = await hot.ask(slow);
  assert.deepEqual(hot.trace, [...basicTrace,{tool:'processes'}]);
  assert.deepEqual(reply.result.obligations.map(({tool}) => tool), ['ram','cpu','processes']);
  const processRead = reply.result.calls.at(-1).operation;
  assert.deepEqual(processRead, obligation('processes'));
  assert.deepEqual(reply.result.reasoning.processObservation,
    {pid:45,kind:'process-cpu-sample',valuePercent:12.5,evidence:[processRead.id]});
  assert.match(reply.display,/PID 45 ở mức 12\.5% CPU toàn máy/u);
  assert.equal(reply.result.reasoning.verifiedCause, false);
  assert.equal(reply.result.completion.cause, 'unverified');
  const noLead = windows({utilization:41,processCpu:4});
  assert.equal((await noLead.ask(slow)).result.reasoning.processObservation, undefined);
  assert.deepEqual(noLead.trace, [...basicTrace,{tool:'processes'}]);
  for (const [question, expected] of [[slow,basicTrace],
    ['Đo CPU và RAM.',[{tool:'cpu-ram',command:['pc','ask','Kiểm tra CPU và RAM']}]],
    ['Máy chạy chậm. Chỉ đo RAM.',[basicTrace[0]]],['Máy chạy chậm. Kiểm tra CPU.',[basicTrace[1]]]]) {
    const normal = windows({utilization:question === slow ? 36 : 41});
    const measured = await normal.ask(question);
    assert.ok(measured.result.obligations.every(item => item.status === 'completed'), question);
    assert.deepEqual(normal.trace, expected, question);
  }
});

test('P3 repeat reports preserve the inconclusive comparison and explicit remeasurement is fresh', async () => {
  const fixture = windows({available:1,utilization:40,processCpu:75});
  const initial = await fixture.ask(slow);
  const prior = initial.session.task.data;
  const verification = obligation('cpu',{sample:'verification'});
  assert.deepEqual(initial.result.calls.at(-1).operation, verification);
  assert.equal(initial.result.budget.taskReads, 4);
  let reply = initial;
  for (let turn = 0; turn < 2; turn++) {
    reply = await fixture.ask(slow,reply);
    assert.deepEqual(reply.result.budget, {steps:0,reads:0,modelCalls:0,taskReads:4,taskReasoning:0});
    assert.equal(reply.result.completion.evidence, 'incomplete');
    assert.equal(reply.result.calls, undefined);
    assert.equal(reply.session.task.data.id, prior.id);
    assert.deepEqual(reply.session.task.data.steps, prior.steps);
    assert.deepEqual(reply.session.task.data.toolAt, prior.toolAt);
  }
  assert.equal(fixture.trace.length, 4);
  const measured = await fixture.ask('Đo lại',reply);
  assert.equal(measured.result.budget.taskReads, 8);
  assert.equal(fixture.trace.length, 8);
  assert.equal(measured.session.task.data.id, prior.id);
  assert.ok(measured.result.calls.every(call => call.operation.tool === 'processes' || call.observedAt === firstTime + 3_000));
  assert.ok(measured.session.task.data.toolAt.cpu > prior.toolAt.cpu);
  const narrow = await fixture.ask('Đo lại RAM',measured);
  assert.equal(narrow.result.budget.taskReads, 9);
  assert.equal(narrow.session.task.data.id, prior.id);
  assert.equal(fixture.trace.at(-1).tool, 'ram');
});
