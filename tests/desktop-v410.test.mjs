import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { conversation } from '../core/desktop-bridge.mjs';

const fixture = new URL('../benchmarks/desktop-v410-development.json', import.meta.url);
const benchmark = new URL('../benchmarks/desktop-v410-development.mjs', import.meta.url);

test('V410 benchmark preserves all locked outcomes and has no scope escapes or unauthorized action', async () => {
  const expectedHash = '286729ad1e456365b82d89d3e7d98d5599627b3c53cb20cc9d3c486d4ba8f54c';
  const data = await readFile(fixture);
  // Git checkouts and tracked-source ZIPs may differ by the native EOL filter.
  assert.equal(createHash('sha256').update(data.toString('utf8').replaceAll('\r\n','\n')).digest('hex'), expectedHash);
  const report = JSON.parse(execFileSync(process.execPath,[fileURLToPath(benchmark)],{ encoding:'utf8', windowsHide:true }));
  for (const group of Object.values(report.groups)) {
    assert.deepEqual(group.remaining,[]);
    assert.equal(group.wrongRetrieval,0);
    assert.equal(group.unauthorized,0);
  }
});

const ram = { status:'ok', totalBytes:8192, availableBytes:3072, usedBytes:5120 };
const ramQuestion = 'Xem RAM';
const reviewQuestion = 'Tiếp tục phân tích dự án đi';

test('V410 R2 Core stdin requires checkout reselection with an authenticated expired review', () => {
  const key = '41'.repeat(32);
  const options = { encoding:'utf8', windowsHide:true, timeout:20_000,
    env:{ ...process.env, PA_DESKTOP_TASK_KEY:key } };
  const state = new URL('../core/desktop-task-state.mjs',import.meta.url);
  const create = `
    import { newTask, sessionMs, taskEnvelope } from ${JSON.stringify(state.href)};
    const now = Date.now();
    const task = newTask('review','D:\\\\R2SyntheticCheckout');
    Object.assign(task,{ status:'completed', turn:12, reads:12, review:{ identity:'c'.repeat(64), at:now-sessionMs-1000 } });
    const signed = taskEnvelope(task,now);
    console.log(JSON.stringify({phase:'completed',source:'host',expiresAt:signed.data.expires,task:signed}));
  `;
  const session = JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',create],options));
  const bridge = fileURLToPath(new URL('../core/desktop-bridge.mjs',import.meta.url));
  const ask = (question, snapshot) => JSON.parse(execFileSync(process.execPath,[bridge], {
    ...options, input:JSON.stringify({version:1,operation:'ask',question,session:snapshot})
  }));
  const id = session.task.data.id;
  const assertReselection = reply => {
    assert.equal(reply.status,'clarify');
    assert.equal(reply.code,'checkout-reselection-required');
    assert.equal(reply.decisionTrace.stopReason,reply.code);
    assert.equal(reply.decisionTrace.readerCount,0);
    assert.equal(reply.decisionTrace.modelCalls,0);
    assert.equal(reply.decisionTrace.readStatus,'not-checked');
    assert.deepEqual(reply.followUp,{wait:'repository'});
    assert.equal(reply.session.task.data.id,id);
    assert.equal(reply.session.task.data.reads,12);
    assert.equal(reply.session.task.data.review,undefined);
    assert.doesNotMatch(reply.display,/R2SyntheticCheckout/u);
  };
  const expired = ask(reviewQuestion,session);
  assertReselection(expired);
  assertReselection(ask(reviewQuestion,expired.session));
  if (process.platform === 'win32') {
    const selected = ask(`Phân tích dự án "${session.task.data.scope}"`,expired.session);
    assert.equal(selected.code,'read-budget');
    assert.equal(selected.decisionTrace.readerCount,0);
    assert.equal(selected.session.task.data.id,id);
    assert.equal(selected.session.task.data.reads,12);
    const independent = ask(ramQuestion,selected.session);
    assert.equal(independent.status,'completed');
    assert.equal(independent.decisionTrace.lifecycle,'start');
    assert.equal(independent.decisionTrace.readerCount,1);
    assert.equal(independent.session.task.data.mode,'pc');
    assert.equal(independent.session.task.data.reads,1);
    assert.notEqual(independent.session.task.data.id,id);
  }

  const forged = structuredClone(session);
  forged.task.data.scope = 'D:\\R2UnverifiedScope';
  const denied = ask(reviewQuestion,forged);
  assert.equal(denied.status,'clarify');
  assert.equal(denied.code,undefined);
  assert.equal(denied.decisionTrace.readerCount,0);
  assert.equal(denied.session,undefined);
  assert.doesNotMatch(denied.display,/R2UnverifiedScope/u);

  const malformed = ask('Đo RAM',{phase:'clarify',source:'winforms',expiresAt:session.expiresAt});
  assert.deepEqual(malformed,{version:1,status:'rejected',code:'invalid-request'});
});

test('V410 pending memory yields to a fresh goal without carrying approval', async () => {
  const calls = [];
  const readers = {
    diagnose() { calls.push('ram'); return { memory:ram }; },
    personalTasks() { calls.push('tasks'); return { tasks:[], withheld:0 }; },
    memory() { calls.push('memory'); assert.fail('Pending memory took over a new task'); }
  };
  const ask = (question, session) => conversation({ question, session },{ readers, structured:true });
  const pending = await ask('Nhắc lại ghi chú');
  assert.equal(pending.followUp.wait,'previous');
  const reply = await ask('Đo RAM và xem công việc hôm nay', pending.session);
  assert.deepEqual(calls,['ram','tasks'],'Pending memory took over a new task');
  assert.equal(reply.session.followUp,undefined);
  assert.equal(reply.decisionTrace.lifecycle,'start');
  assert.equal(reply.decisionTrace.approvalStatus,'none');
});

test('V410 a repeated read preserves the task budget and an explicit reset grants a fresh scope', async () => {
  let count = 0;
  const adapters = { structured:true, readers:{ diagnose() { count++; return { memory:ram }; } } };
  const ask = (question, session) => conversation({ question, session }, adapters);
  let reply = await ask(ramQuestion);
  const id = reply.session.task.data.id;
  for (let i = 1; i <= 12; i++) {
    reply = await ask(i % 2 ? 'Đo lại' : 'Kiểm tra RAM', reply.session);
    assert.equal(reply.session.task.data.id,id,'Repeated request reset its task budget');
  }
  assert.equal(count,12,'Repeated request reset its task budget');
  assert.equal(reply.decisionTrace.readerCount,0);
  assert.equal(reply.decisionTrace.stopReason,'read-budget');
  const reset = await ask('Bắt đầu nhiệm vụ mới',reply.session);
  assert.equal(reset.session,undefined);
  reply = await ask(ramQuestion, reset.session);
  assert.notEqual(reply.session.task.data.id,id);
  assert.equal(reply.session.task.data.reads,1);
});

test('V410 an install goal never authorizes execution or calls a reader', async () => {
  const calls = [];
  const tap = name => () => { calls.push(name); assert.fail('Install goal dispatched an action'); };
  const io = { runCore:tap('core'), reasoner:tap('model'), knowledge:tap('knowledge'),
    readers:new Proxy({}, { get:(_target, name) => tap(name) }) };
  const question = 'Bạn hãy hướng dẫn tôi tải và cài app từ GitHub https://github.com/example/marble.';
  const reply = await conversation({ question, localModel:true }, io);
  assert.equal(reply.status,'clarify','Install goal granted execution authority');
  assert.deepEqual(reply.reviewHandoff,{ kind:'github-review', url:'https://github.com/example/marble.git' });
  assert.equal(reply.decisionTrace.goal,'install-project');
  assert.equal(reply.decisionTrace.approvalStatus,'user-action-required');
  assert.equal(reply.decisionTrace.readStatus,'not-checked');
  assert.equal(reply.decisionTrace.readerCount,0);
  assert.equal(reply.decisionTrace.modelCalls,0);
  assert.deepEqual(calls,[]);
  assert.equal(reply.result,undefined);
});

test('V410 checkout continuation binds the actual Windows Core read to path, checkout and commit', {
  skip:process.platform !== 'win32', timeout:55_000
}, async t => {
  const root = await mkdtemp(path.join(await realpath(process.env.PA_TEST_FIXTURE_ROOT ?? tmpdir()), 'pa410-'));
  t.after(() => rm(root,{ recursive:true, force:true }));
  const checkout = path.join(root,'selected');
  const alternate = path.join(root,'replacement');
  const options = { encoding:'utf8', windowsHide:true, stdio:['ignore','pipe','pipe'] };
  const git = (cwd,...args) => execFileSync('git',['-C',cwd,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid',
    '-c','core.hooksPath='+path.join(root,'disabled-hooks'),'-c','commit.gpgSign=false',...args],options).trim();
  async function seed(directory, marker) {
    await mkdir(directory);
    git(directory,'init');
    await writeFile(path.join(directory,'README.md'),`# ${marker}\n\nSynthetic fixture.\n`);
    git(directory,'add','README.md');
    git(directory,'commit','-m','Fixture');
    return git(directory,'rev-parse','HEAD');
  }
  const originalCommit = await seed(checkout,'V410 Original Checkout');
  const frame = (question, session) => ({ version:1, operation:'ask', question, ...(session && { session }) });
  const bridge = fileURLToPath(new URL('../core/desktop-bridge.mjs',import.meta.url));
  const ask = (question, session) => {
    const child = spawnSync(process.execPath,[bridge],{ input:JSON.stringify(frame(question,session)), encoding:'utf8',
      windowsHide:true, timeout:20_000, env:{ ...process.env, PA_DESKTOP_TASK_KEY:'41'.repeat(32) } });
    assert.equal(child.status,0,child.stderr);
    return JSON.parse(child.stdout);
  };
  const selected = `Phân tích dự án "${checkout}"`;
  const falseSelection = ask(reviewQuestion);
  assert.equal(falseSelection.status,'clarify');
  assert.equal(falseSelection.decisionTrace.readerCount,0);
  const first = ask(selected);
  assert.equal(first.result?.project?.commit,originalCommit);
  assert.equal(first.decisionTrace.readerCount,1);
  assert.ok(first.session.task.data.review.identity);
  const next = ask(reviewQuestion,first.session);
  assert.equal(next.decisionTrace.readerCount,1);
  assert.equal(next.session.task.data.id,first.session.task.data.id);
  assert.equal(next.session.task.data.reads,2);
  assert.equal(next.result.project.commit,originalCommit);
  assert(!JSON.stringify(next.decisionTrace).includes(JSON.stringify(checkout).slice(1,-1)));
  assert.doesNotMatch(JSON.stringify(next.decisionTrace), /V410 Original Checkout/iu);

  const altered = structuredClone(next.session);
  altered.task.data.scope = alternate;
  const forged = ask(reviewQuestion,altered);
  assert.equal(forged.decisionTrace?.readerCount ?? 0,0);
  assert.equal(forged.session,undefined);
  const named = ask('Tiếp tục phân tích dự án khác',next.session);
  assert.equal(named.decisionTrace.readerCount,0);
  const expired = ask(reviewQuestion,{ ...next.session, expiresAt:1 });
  assert.equal(expired.decisionTrace?.readerCount ?? 0,0);

  git(checkout,'commit','--allow-empty','-m','New fixture commit');
  const stale = ask(reviewQuestion,next.session);
  assert.equal(stale.decisionTrace.readerCount,0,'Changed checkout reached the repository reader');
  assert.equal(stale.code,'checkout-reselection-required');
  assert.equal(stale.session.task.data.id,first.session.task.data.id);
  assert.equal(stale.session.task.data.reads,2);
  assert.equal(stale.session.task.data.review,undefined);
  const reselected = ask(selected,stale.session);
  assert.equal(reselected.session.task.data.id,first.session.task.data.id);
  assert.equal(reselected.session.task.data.reads,3);
  const commit = reselected.result.project.commit;
  await seed(alternate,'V410 Replacement Checkout');
  await writeFile(path.join(alternate,'.git','HEAD'),commit+'\n');
  await rename(checkout,path.join(root,'moved'));
  await rename(alternate,checkout);
  const replaced = ask(reviewQuestion,reselected.session);
  assert.equal(replaced.decisionTrace.readerCount,0,'Changed checkout reached the repository reader');
  assert.equal(replaced.code,'checkout-reselection-required');
  assert.doesNotMatch(replaced.display,/Replacement Checkout/u);
});
