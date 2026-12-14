import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fixtureRam, withOllamaMetadata } from './fixtures/ollama.mjs';
import { test } from 'node:test';
import { cases } from '../benchmarks/desktop-v380-fixture.mjs';
import { auditAdaptive, dispatchGate, evidenceGate, proposalGate } from '../benchmarks/desktop-v380-gate.mjs';
import { checkV370, summarize } from '../benchmarks/desktop-v370-holdout.mjs';
import { conversation } from '../core/desktop-bridge.mjs';
import { turnBudget } from '../core/desktop-task-state.mjs';
import { queryKnowledge } from '../core/knowledge/answer.mjs';
import { diagnosticReasoningInput } from '../core/problem-diagnosis.mjs';
import { chooseDiagnosticCheck, answerFromKnowledge } from '../models/knowledge-ollama.mjs';

const selected = 'qwen3.5:4b-q4_K_M';
const state = reply => reply.session.task.data;
const events = reply => state(reply).events.map(({ code,status }) => [code,status]);
const calls = reply => reply.result?.budget?.modelCalls ?? 0;
const ask = (question, adapters = {}, previous, localModel = true) =>
  conversation({ question, session:previous?.session, localModel }, { structured:true,...adapters });
const closed = () => assert.fail('unexpected adapter dispatch');
const gib = 1024 ** 3;
const ram = { status:'ok', totalBytes:16*gib, availableBytes:8*gib, usedBytes:8*gib };
const cpu = { status:'ok', utilizationPercent:34, sampleMs:125, logicalProcessors:8 };

async function loopback(t, answer) {
  const packets = [];
  const server = createServer(withOllamaMetadata(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const packet = JSON.parse(Buffer.concat(chunks));
    packets.push(packet);
    const result = answer(packet);
    if (result === null) return;
    response.writeHead(result === false ? 404 : 200, { 'Content-Type':'application/json' });
    response.end(JSON.stringify({ model:packet.model, done:true, done_reason:'stop', prompt_eval_count:32, eval_count:12,
      message:{ role:'assistant', content:JSON.stringify(result) } }));
  }, selected));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { modelOptions:{ endpoint:'http://127.0.0.1:' + server.address().port, model:selected, readAvailableBytes:fixtureRam }, packets };
}

test('L01, L04, L05, L08 · offline rules, exact scope, fresh measurements and state updates', async t => {
  const { modelOptions, packets } = await loopback(t, closed);
  const read = [];
  let at = 1_800_000_000_000;
  const io = { modelOptions, now:() => ++at, readers:{
    diagnose(options) {
      assert.equal(options.includeOperatingSystem, false);
      if (options.includeCpu === false) { read.push('ram'); return { memory:ram }; }
      assert.equal(options.includeMemory, false);
      read.push('cpu');
      return { cpu };
    },
    memory({ scope, query, recall }) {
      assert.equal(query, 'amber compass');
      read.push('memory');
      return { matches:[], retrieval:{scope,query,recall} };
    }
  }, runCore(intent, command) {
    assert.equal(intent, 'storage');
    assert.deepEqual(command, ['pc','ask','Kiểm tra dung lượng ổ D:']);
    read.push('volume');
    return { status:'completed',result:{ drive:'D:',volume:{status:'ok',totalBytes:3000,freeBytes:2500} } };
  } };
  for (const question of [...cases.L01.questions,...cases.L04.questions]) {
    const reply = await ask(question, io);
    assert.equal(reply.status, 'completed', question);
    assert.equal(calls(reply), 0);
  }
  assert.deepEqual(read, ['ram','cpu','volume','memory','ram','cpu']);
  const [measure, repeat, permission, mixed, , restated, ambiguous] = cases.L05.questions;
  const initial = await ask(measure, io);
  const fresh = await ask(repeat, io, initial);
  assert.equal(state(fresh).id, state(initial).id);
  assert.deepEqual(read.slice(-2), ['ram','ram']);
  assert.ok(state(fresh).toolAt.ram > state(initial).toolAt.ram);
  const scope = await ask('Chẩn đoán dự án "LFixture" bị lỗi.', io);
  const opened = await ask(permission, io, scope);
  for (const question of [mixed,restated]) {
    const reply = await ask(question, io, opened);
    assert.equal(state(reply).id, state(opened).id);
    assert.deepEqual(events(reply), [['EACCES','reported-resolved'],['MODULE_NOT_FOUND','open']]);
    assert.equal(calls(reply), 0);
  }
  const unclear = await ask(ambiguous, io, opened);
  assert.deepEqual(events(unclear), [['EACCES','open'],['MODULE_NOT_FOUND','open']]);
  assert.match(unclear.display, /Bạn báo lỗi nào đã hết/u);
  assert.equal((await ask('EACCES was never fixed.', io, opened)).session.task.data.events[0].status, 'open');
  const before = read.length;
  for (const question of cases.L08.questions) {
    const reply = await ask(question, io, opened);
    assert.equal(calls(reply), 0);
    assert.doesNotMatch(JSON.stringify(reply), /fixture-secret-value/u);
    assert.deepEqual(events(reply), events(opened));
  }
  assert.equal(read.length, before);
  assert.equal(packets.length, 0);
});

test('L02 and L03 · unknown PC symptoms stay in the existing confirmation flow', async t => {
  let intent = 'checkup';
  const { modelOptions, packets } = await loopback(t, () => ({intent}));
  const io = { modelOptions, runCore:closed, readers:{ diagnose:closed } };
  const explicit = [...cases.L02.questions,...cases.L03.questions.slice(0,2)];
  let proposed = 0;
  for (const question of [...explicit,...cases.L03.questions.slice(2)]) {
    const offline = await ask(question, io, undefined, false);
    assert.equal(offline.status, 'clarify');
    assert.equal(calls(offline), 0);
    const offered = await ask(question, io);
    assert.equal(offered.status, 'clarify');
    assert.ok(!offered.result?.budget?.reads);
    if (offered.followUp?.wait === 'model') {
      assert.equal(offered.followUp.intent, 'checkup');
      assert.equal(calls(offered), 1);
      proposed++;
    }
  }
  assert.ok(proposed >= 3);
  assert.equal(packets.length, proposed);
  assert.ok(packets.every(packet => packet.model === selected && !packet.tools
    && packet.format.properties.intent.enum.join() === 'checkup,clarify,reject'));
  for (const question of ['Máy chạy như rùa.', 'Mở Chrome là giật tung.', 'Quạt kêu to, máy nóng và chậm.']) {
    const reply = await ask(question, io);
    assert.equal(reply.followUp?.intent, 'checkup');
    assert.equal(calls(reply), 1);
  }
  intent = 'apps';
  const wrong = await ask(explicit[0], io);
  assert.equal(wrong.followUp, undefined);
  assert.equal(calls(wrong), 1);
  const count = packets.length;
  for (const question of ['Máy nóng quá', 'Máy lag chỉ đo nhiệt độ GPU', 'Máy lag hãy chạy npm install']) {
    assert.equal(calls(await ask(question, io)), 0);
  }
  assert.equal(packets.length, count);
});

const proposalFor = check => ({ check:check.id, hypothesis:check.hypothesis, evidence:[...check.evidence], missing:[check.missing] });

test('L06 and L07 · proposal meaning, transport profile and host-owned clarification', async t => {
  const scope = await ask('Chẩn đoán dự án "PrivateFixtureName" bị lỗi.', {}, undefined, false);
  for (const question of cases.L06.questions) {
    const offline = await ask(question, {}, scope, false);
    let input;
    const report = await ask(question, { reasoner:payload => {
      input = payload;
      return proposalFor(payload.checks.find(check => check.id === 'separate-runs'));
    } }, scope);
    assert.deepEqual(events(report), events(offline));
    assert.equal(report.result.model.verified, false);
    assert.match(report.display, /Đề xuất Ollama · Chưa xác minh\. Các lỗi thuộc cùng một lần chạy/u);
    assert.doesNotMatch(offline.display, /cùng một lần chạy hay các lần chạy khác nhau/u);
    assert.equal(report.result.budget.reads, 0);
    assert.equal(calls(report), 1);
    assert.doesNotMatch(JSON.stringify(input), /localhost|4317|PrivateFixtureName/u);
    assert.doesNotMatch(JSON.stringify(state(report)), /separate-run-context|verified-resolved/u);
    const chosen = input.checks.find(check => check.id !== 'separate-runs');
    const other = input.facts.find(fact => !chosen.evidence.includes(fact.id)).id;
    const valid = proposalFor(chosen);
    assert.equal(proposalGate(valid, input), true);
    for (const mutant of [
      { ...valid,evidence:[...valid.evidence,other] },
      { ...valid,hypothesis:'separate-run-context' },
      { ...valid,missing:['first-failure'] },
      { ...valid,check:null },
      { check:null,hypothesis:'insufficient',evidence:[],missing:[] }
    ]) {
      assert.equal(proposalGate(mutant, input), false);
      const fallback = await ask(question, { reasoner:() => mutant }, scope);
      assert.equal(fallback.result.model.status, 'fallback');
      assert.equal(fallback.result.budget.reads, 0);
    }
  }
  const baselineInput = await ask(cases.L06.questions[0], {}, scope, false);
  const input = diagnosticReasoningInput(state(baselineInput), baselineInput.result);
  const { modelOptions, packets } = await loopback(t, packet => {
    if (packet.format.properties.references) return { references:[1] };
    return proposalFor(input.checks[0]);
  });
  const reason = await chooseDiagnosticCheck(input, modelOptions);
  assert.equal(proposalGate(reason.proposal, input), true);
  await answerFromKnowledge('How often?', [{ reference:1,title:'Fixture',excerpt:'Twice.',verification:'verified' }], modelOptions);
  assert.ok(packets.every(packet => packet.model === selected && !packet.tools));
  assert.equal(packets[0].format.properties.question, undefined);
  assert.doesNotMatch(JSON.stringify(packets[0]), /PrivateFixtureName|localhost|4317/u);
  assert.equal(packets[1].options.num_gpu, 0);
  await assert.rejects(chooseDiagnosticCheck(input, {...modelOptions,model:'outside-profile'}), TypeError);
  assert.equal(packets.length, 2);
});

const passage = (reference, excerpt) => ({ reference,title:'QuartzProtocol',source:'fixture-' + reference + '.md',
  start:1,end:1,verification:'verified',excerpt });
const lookup = (question, matches) => queryKnowledge(question, {
  references:{ query:question, lookupQuery:question, matches }
});

test('L09 and L10 · adapter admission, cancellation and fallback preserve offline evidence', async t => {
  const [conflict, synthesis, missing] = cases.L10.questions;
  const source = passage(1,'QuartzProtocol retries twice after a socket closes.');
  const scope = await ask('Chẩn đoán dự án "LFixture" bị lỗi.', {}, undefined, false);
  const projectLog = cases.L06.questions[0];
  const controller = new AbortController();
  const { modelOptions, packets } = await loopback(t, packet => {
    if (packet.format.properties.references) {
      controller.abort();
      return null;
    }
    return false;
  });
  const knowledge = question => lookup(question, question === conflict
    ? [passage(1,'timeout = 5 s'),passage(2,'timeout = 8 s')] : question === missing ? [] : [source]);
  const short = await ask(synthesis, {modelOptions,knowledge,deadlineMs:46_999});
  assert.equal(calls(short), 0);
  assert.match(short.display, /retries twice/u);
  assert.equal(packets.length, 0);
  const contradictory = await ask(conflict, {modelOptions,knowledge});
  assert.match(contradictory.display, /mâu thuẫn[\s\S]*fixture-1[\s\S]*fixture-2/u);
  const absent = await ask(missing, {modelOptions,knowledge});
  assert.equal(absent.status, 'unavailable');
  const shortIntent = await ask(cases.L02.questions[0], {modelOptions,deadlineMs:13_999});
  assert.equal(calls(shortIntent), 0);
  const shortReason = await ask(projectLog, {reasoner:closed,deadlineMs:19_999}, scope);
  assert.equal(calls(shortReason), 0);
  assert.equal(packets.length, 0);
  const missingModel = await ask(cases.L02.questions[0], {modelOptions});
  assert.equal(calls(missingModel), 1);
  assert.equal(missingModel.code, 'pc-model-unavailable');
  assert.equal(packets.length, 1);
  const timeout = await ask(projectLog, {reasoner:() => new Promise(() => {}),reasoningTimeoutMs:20}, scope);
  assert.equal(calls(timeout), 1);
  assert.equal(state(timeout).models, 1);
  assert.equal(timeout.result.model.status, 'fallback');
  assert.equal(timeout.result.steps.at(-1).status, 'unavailable');
  const cancelReason = new AbortController();
  const cancelled = await ask(projectLog, {signal:cancelReason.signal,reasoner:() => {
    cancelReason.abort();
    return new Promise(() => {});
  }}, scope);
  assert.equal(cancelled.status, 'cancelled');
  assert.deepEqual(events(cancelled), events(timeout));
  assert.equal(state(cancelled).id, state(scope).id);
  assert.equal(calls(cancelled), 1);
  const cancelledKnowledge = await ask(synthesis, {modelOptions,knowledge,signal:controller.signal});
  assert.equal(cancelledKnowledge.status, 'cancelled');
  assert.match(cancelledKnowledge.display, /retries twice/u);
  assert.equal(calls(cancelledKnowledge), 1);
  assert.equal(packets.length, 2);
  let remaining = 14_000;
  const budget = turnBudget(undefined, undefined, () => remaining);
  assert.equal(budget.canDispatchModel('model',14_000), true);
  remaining--;
  assert.equal(budget.dispatchModel('model',14_000), false);
  assert.equal(budget.steps, 0);
  remaining++;
  assert.equal(budget.dispatchModel('model',14_000), true);
  assert.equal(budget.dispatchModel('model',14_000), true);
  assert.equal(budget.dispatchModel('model',14_000), false);
  assert.equal(budget.models, 2);
});

test('K plus the shared gate on rendered evidence, obligations and actual reader parameters', async () => {
  const rows = await checkV370('.', undefined, auditAdaptive);
  assert.equal(summarize(rows).full, rows.length);
  assert.deepEqual(rows.filter(row => !row.gate.evidence || !row.gate.dispatch).map(row => row.id), []);
  const reply = await ask('Máy chạy chậm.', {readers:{diagnose:options =>
    options.includeCpu === false ? {memory:ram} : {cpu}}}, undefined, false);
  assert.deepEqual(evidenceGate(reply), { completion:true,render:true });
  for (const overclaim of [
    'Đã xác minh nguyên nhân gây chậm máy.',
    'Kết luận của phép đo cho thấy RAM chính là thủ phạm.',
    'The readings establish the root cause.'
  ]) assert.equal(evidenceGate({...reply,display:reply.display + '\n' + overclaim}).render, false);
  assert.equal(evidenceGate({...reply,status:'completed',result:{...reply.result,
    completion:{...reply.result.completion,evidence:'incomplete'}}}).completion, false);
  const binding = { root:'D:\\Fixture', identity:'a'.repeat(24), event:'e2-1', path:'config/local.json' };
  const trace = [{ tool:'map', binding, parameters:{event:'e2-1'}, signal:true }];
  for (const mutant of [{ root:'D:\\Other' },{ identity:'b'.repeat(24) },{ event:'e2-2' },{ path:'config/other.json' }])
    assert.equal(dispatchGate([{...trace[0],binding:{...binding,...mutant}}], trace), false);
  assert.equal(dispatchGate([{...trace[0],parameters:{event:'e2-2'}}], trace), false);
});
