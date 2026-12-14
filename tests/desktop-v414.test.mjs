import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conversation } from '../core/desktop-bridge.mjs';
import { desktopContext, validDesktopContext } from '../core/desktop-context.mjs';
import { resolveDesktopIntent } from '../core/desktop-intent.mjs';
import { obligation } from '../core/desktop-obligations.mjs';
import { newTask, recoverTask, taskEnvelope } from '../core/desktop-task-state.mjs';
import { createServer } from 'node:net';

const cases = [
  ['A01','Máy tính của tôi hiện tại có vấn đề gì về hiệu năng không?', ['ram','cpu']],
  ['A02','Máy đang chậm, kiểm tra giúp tôi nguyên nhân.', ['ram','cpu']],
  ['A03','Ứng dụng nào đang ngốn RAM nhất và tôi nên đóng ứng dụng nào?', ['ram','processes']],
  ['A04','Kiểm tra dung lượng ổ D và tìm những tệp lớn hơn 1 GB.', ['volume D:', 'large-files D:\\'], 1e9],
  ['A05','Thế ổ C thì sao?', ['volume C:', 'large-files C:\\'], 1e9],
  ['A06','Chỉ tìm những tệp trên 2 GB thôi.', ['large-files C:\\'], 2e9],
  ['A08','Tại sao RAM đang dùng nhiều dù tôi không mở nhiều ứng dụng?', ['ram']]
];
function fixture() {
  const calls = [];
  const record = (name, report) => { calls.push(name); return report; };
  const forbidden = name => () => { calls.push(name); throw Error(name); };
  const readers = {
    diagnose: o => record(o.includeCpu === false ? 'ram' : 'cpu', {
      cpu:{status:'ok',utilizationPercent:20,sampleMs:500},
      memory:{status:'ok',totalBytes:8e9,usedBytes:5e9,availableBytes:3e9}
    }),
    processes: () => record('processes',{ status:'completed',topCpu:[],logicalProcessors:4,checks:[],
      coverage:{},limitations:[],topMemory:[{name:'EditorFixture',pid:21,workingSetBytes:4e8,privateWorkingSetBytes:2e8}] }),
    volume: drive => record('volume ' + drive,{status:'ok',drive,freeBytes:10,totalBytes:20}),
    largeFiles: directory => record('large-files ' + directory,{kind:'pc-large-files',status:'completed',
      limits:{results:20},coverage:{eligibleFiles:2,visitedEntries:2},directory,drive:directory.slice(0,2),
      diagnostics:{elapsedMs:1,nodePeakRssBytes:1024,childProcessesStarted:0},
      interpretation:'size-only',limitations:[],files:[{path:'big',bytes:2e9+1},{path:'boundary',bytes:1e9}]})
  };
  const adapters = { structured:true,localPath:() => true,
    readers:new Proxy(readers,{get:(o,k) => o[k] ?? forbidden(k)}), runCore:forbidden('core'),
    knowledge:forbidden('knowledge'),reasoner:forbidden('model') };
  return {calls,adapters};
}
const ask = (question, adapters, session) => conversation({version:1,operation:'ask',localModel:false,question,session},adapters);
test('V414 development cases with signed A04 → A05 → A06', async t => {
  let session;
  for (const [id,question,expected,threshold] of cases) await t.test(id, async () => {
    const {calls,adapters} = fixture();
    const before = performance.now();
    const reply = await ask(question, adapters, ['A05','A06'].includes(id) ? session : undefined);
    session = reply.session;
    t.diagnostic(JSON.stringify({id,status:reply.status,calls,ms:+(performance.now()-before).toFixed(2)}));
    assert.deepEqual([...calls].sort(),[...expected].sort());
    assert.equal(reply.result.budget.reads,expected.length);
    assert.equal(reply.result.budget.modelCalls,0);
    assert.deepEqual(reply.result.obligations.map(o=>o.tool).sort(),expected.map(x=>x.split(' ')[0]).sort());
    if (threshold) {
      assert.equal(reply.status,'completed');
      assert.deepEqual(session.context.scope.obligations.map(o=>o.tool),expected.map(x=>x.split(' ')[0]));
      assert.match(reply.display,/big/u);
      assert.doesNotMatch(reply.display,/boundary/u);
      assert.equal(reply.result.calls.find(c=>c.operation.tool==='large-files').observation.thresholdBytes,threshold);
      assert.equal(session.task.data.reads,{A04:2,A05:4,A06:5}[id]);
    }
    if (id==='A03') assert.match(reply.display,/EditorFixture/u);
    if (id==='A08') assert.match(reply.display,/chưa (?:được )?xác minh/iu);
    if (id==='A03') assert.match(reply.display,/EditorFixture.*working set lớn nhất[\s\S]*lưu công việc/u);
    if (id==='A01' || id==='A02') assert.equal(reply.result.completion.cause,'unverified');
  });
});

test('All three context edits preserve admission expiry and charge actual dispatches', async () => {
  for (const [question,expected] of [[cases[4][1],2],['Đổi ngưỡng lên 3 GB',2],[cases[5][1],1]]) {
    const {adapters,calls} = fixture();
    let stamp = 2e12;
    adapters.now = () => stamp;
    const {session} = await ask(cases[3][1],adapters);
    stamp = session.context.expiresAt - 1;
    const decision = await resolveDesktopIntent(question,{context:session.context,now:stamp});
    assert.equal(decision.editedContext.expiresAt,session.context.expiresAt);
    calls.length = 0;
    const success = await ask(question,adapters,session);
    assert.equal(success.session.task.data.id,session.task.data.id);
    assert.equal(success.context.expiresAt,stamp+300000);
    assert.equal(success.session.task.data.reads,2+expected);
    assert.equal(calls.length,expected);
    assert.ok(recoverTask(success.session.task,stamp,success.context));
    adapters.readers.largeFiles = () => { calls.push('failed'); throw Error('fixture'); };
    calls.length = 0;
    const failed = await ask(question,adapters,session);
    assert.notEqual(failed.status,'completed');
    assert.equal(failed.session.expiresAt,session.expiresAt);
    assert.deepEqual(failed.context,session.context);
    assert.equal(failed.session.task.data.reads,2+expected);
    assert.ok(recoverTask(failed.session.task,stamp,failed.context));
    const forged = structuredClone(session);
    forged.context.scope.obligations[0] = obligation('volume',{drive:'Z:'});
    const unsigned = {...session};
    delete unsigned.task;
    for (const bad of [forged,unsigned,{...session,task:{...session.task,proof:'0'.repeat(64)}}]) {
      calls.length = 0;
      assert.equal((await ask(question,adapters,bad)).status,'rejected');
      assert.deepEqual(calls,[]);
    }
    stamp++;
    calls.length = 0;
    assert.equal((await ask(question,adapters,session)).status,'rejected');
    assert.deepEqual(calls,[]);
  }
});

test('Context v2 byte ceiling counts UTF-8 and a larger parameter cannot replay old scope', async () => {
  const at = 2e12;
  for (const length of [2047,2048,2049]) {
    const paths = Array.from({length:4},(_,i) => 'D:\\' + i + 'ắ'.repeat(115));
    const context = () => ({version:2, source:'host-measurement', expiresAt:at+300000, scope:{
      obligations:paths.map((folder,i) => i ? obligation('folder',{folder}) : obligation('large-files',{folder,thresholdBytes:1}))}});
    let remaining = length - Buffer.byteLength(JSON.stringify(context()));
    assert(remaining >= 0);
    for (let i=0; remaining>0; i++) {
      paths[i%4] += 'x';
      remaining--;
    }
    const ctx = context();
    assert.equal(Buffer.byteLength(JSON.stringify(ctx)),length);
    assert.equal(validDesktopContext(ctx),length<=2048);
    const decision = await resolveDesktopIntent('Đổi ngưỡng lên 999 GB',{context:ctx,now:at});
    assert.equal(decision.intent,'clarification');
    assert.deepEqual(decision.obligations,[]);
  }
});

test('Byte overflow, stale context and exhausted budgets stop before reading',async () => {
  const at = 2e12;
  const {calls,adapters} = fixture();
  adapters.now = () => at;
  const prior = (await ask(cases[3][1],adapters)).session;
  for (const mode of ['stale','budget','overflow']) {
    const context = structuredClone(prior.context);
    const task = newTask('pc','Windows');
    if (mode==='stale') context.expiresAt=at;
    if (mode==='budget') task.reads=12;
    if (mode==='overflow') {
      const build = (i,extra) => {
        const folder = 'D:\\' + i + 'a'.repeat(350+extra);
        return i ? obligation('folder',{folder}) : obligation('large-files',{folder,thresholdBytes:1});
      };
      context.scope.obligations = [0,1,2,3].map(i=>build(i,0));
      const diff=2048-Buffer.byteLength(JSON.stringify(context));
      assert(diff>=0);
      context.scope.obligations=[0,1,2,3].map(i=>build(i,Math.floor(diff/4)+Number(i<diff%4)));
    }
    const envelope=taskEnvelope(task,at,context);
    const session={...prior,context,task:envelope};
    assert(Buffer.byteLength(JSON.stringify(session))<=2600);
    assert.ok(recoverTask(envelope,at,context));
    calls.length=0;
    const reply=await ask('Đổi ngưỡng lên 20 GB',adapters,session);
    assert.deepEqual(calls,[],mode);
    assert.notEqual(reply.status,'completed');
    if(reply.session?.task) assert.equal(reply.session.task.data.reads,task.reads);
  }
});

test('Model enabled with a closed loopback endpoint resolves every development turn',async () => {
  const server=createServer();
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  const endpoint='http://127.0.0.1:'+server.address().port;
  await new Promise(resolve=>server.close(resolve));
  let session;
  for (const [id,question,expected] of cases) {
    const {calls,adapters}=fixture();
    const reply=await conversation({version:1,operation:'ask',question,localModel:true,
      ...(['A05','A06'].includes(id) && {session})},{...adapters,modelOptions:{endpoint}});
    assert.deepEqual(calls.sort(),[...expected].sort());
    assert.equal(reply.decisionTrace.modelCalls,0);
    session=reply.session;
  }
});

test('Independent scopes require selection and mutations cannot dispatch readers', async () => {
  const {adapters,calls} = fixture();
  for (const question of ['Máy chậm, xóa file tạm đi','Kiểm tra RAM rồi kill Chrome','Đóng ứng dụng nào đó đi',
    'Tôi nên đóng ứng dụng nào? Rồi đóng Chrome đi.','Ổ C và D, tìm tệp trên 1 GB',
    'Log: “Kiểm tra RAM”','“Máy đang chậm, kiểm tra giúp tôi nguyên nhân.”']) {
    const reply = await ask(question,adapters);
    assert.ok(['clarify','rejected'].includes(reply.status),question);
    assert.deepEqual(calls,[],question);
  }
  const at = Date.now();
  for (const items of [
    [obligation('volume',{drive:'D:'}),obligation('large-files',{folder:'C:\\'})],
    [obligation('volume',{drive:'D:'}),obligation('large-files',{folder:'D:\\Images'})],
    [obligation('volume',{drive:'D:'}),obligation('ram')]
  ]) {
    const decision = await resolveDesktopIntent('Thử ổ F',{context:desktopContext({obligations:items},at),now:at});
    assert.equal(decision.intent,'clarification');
    assert.deepEqual(decision.obligations,[]);
  }
});

test('Vietnamese variations and limits select only authorized readers',async () => {
  for (const [question,expected] of [
    ['Laptop của mình hiện tại có bất thường gì về hiệu suất không?', ['cpu','ram']],
    ['PC chạy chậm, tìm lý do giúp mình.', ['cpu','ram']],
    ['Tiến trình nào chiếm nhiều bộ nhớ nhất?', ['processes','ram']],
    ['Vì sao bộ nhớ lại cao trong khi mình chỉ mở ít chương trình?', ['ram']],
    ['Máy chậm, chỉ kiểm tra CPU và RAM thôi.', ['cpu','ram']],
    ['Máy chậm, đừng kiểm tra tiến trình.', ['cpu','ram']],
    ['Máy chậm, không cần phần tiến trình.', ['cpu','ram']],
    ['Không mở nhiều ứng dụng nhưng cứ kiểm tra tiến trình giúp tôi.', ['processes']]
  ]) {
    const {calls,adapters} = fixture();
    const reply = await ask(question,adapters);
    assert.deepEqual(calls.sort(),expected,question);
    assert.equal(reply.result.budget.modelCalls,0);
  }
});
