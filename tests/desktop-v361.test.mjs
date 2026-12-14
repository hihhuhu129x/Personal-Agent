import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkHoldout } from '../benchmarks/desktop-v361-holdout.mjs';
import { conversation } from '../core/desktop-bridge.mjs';
import { windowsTriage } from '../core/task-findings.mjs';
import { projects, project, windows } from './fixtures/desktop-v360.mjs';

const state = reply => reply.session?.task?.data;
const ask = (question, previous, adapters) => conversation({ question, session:previous?.session }, adapters);

test('V3.6.1 fixed holdout H01–H11 passes all four criteria per case', async t => {
  for (const row of await checkHoldout('.')) {
    await t.test(row.id, () => {
      assert.deepEqual(Object.values(row.score).map(item => item.point), [1,1,1,1],
        JSON.stringify({ score:row.score, calls:row.calls, actual:row.actual.at(-1) }));
    });
  }
});

test('an explicit verification revisits eligible events and counts every dispatch over the verified session', async () => {
  await projects(async ({ declared }) => {
    const initial = await ask(project(declared));
    const diagnostic = await ask('npm error code EBADENGINE\nnpm error connect ECONNREFUSED localhost:4317', initial);
    const engine = state(diagnostic).events[0].id;
    assert.deepEqual(diagnostic.result.calls.map(call => call.operation.parameters.event), [engine]);
    let reply = await ask('npm error connect ECONNREFUSED localhost:4317', diagnostic);
    assert.equal(reply.result.budget.reads, 0);
    for (let read = 2; read <= 12; read++) {
      reply = await ask('Xác minh EBADENGINE.', reply);
      assert.deepEqual(reply.result.calls.map(call => call.operation.parameters.event), [engine]);
      assert.equal(state(reply).reads, read);
    }
    const stop = await ask('Kiểm tra manifest.', reply);
    assert.equal(stop.code, 'read-budget');
    assert.deepEqual(stop.result.calls ?? [], []);
    assert.equal(state(stop).reads, 12);
    assert.deepEqual(state(stop).events, state(reply).events);
    assert.deepEqual(state(stop).repository, state(reply).repository);
  });
});

test('a correction in an identified workspace keeps its original scope provenance', async () => {
  await projects(async ({ declared }) => {
    let reply = await ask(project(declared));
    reply = await ask('npm error code EACCES; workspace apps/desk', reply);
    const prior = state(reply).events[0];
    reply = await ask('Mã thực tế là EBADENGINE, không phải EACCES.', reply);
    const [corrected, replacement] = state(reply).events;
    assert.equal(corrected.id, prior.id);
    assert.equal(corrected.status, 'corrected');
    assert.deepEqual(corrected.change, ['user', state(reply).turn]);
    assert.deepEqual(replacement.facts, prior.facts);
    assert.equal(reply.result.budget.reads, 0);
    assert.match(reply.display, /workspace.*root/isu);
    reply = await ask('Xác minh EBADENGINE.', reply);
    assert.equal(reply.result.budget.reads, 0);
    assert.deepEqual(state(reply).events, [corrected,replacement]);
  });
});

test('independent PC measurement changes scope while a project symptom leaves it intact', async () => {
  const named = await ask('Dự án Sycamore360 bị npm error code EAI_AGAIN');
  const calls = [];
  const adapters = windows('normal',calls);
  const symptom = await ask('The registry timed out during installation.', named, adapters);
  assert.equal(state(symptom).id, state(named).id);
  assert.equal(symptom.status, 'clarify');
  assert.deepEqual(calls, []);
  const measurement = await ask('Chỉ đo RAM.', symptom, adapters);
  assert.equal(state(measurement).mode, 'pc');
  assert.notEqual(state(measurement).id, state(symptom).id);
  assert.deepEqual(calls, ['ram']);
});

test('inconsistent process samples do not overrule independent system measurements', () => {
  const sample = (tool, report) => ({operation:{tool},step:tool,status:'completed',report});
  const result = windowsTriage([
    sample('ram',{status:'ok',availableBytes:8,totalBytes:100}),
    sample('cpu',{status:'ok',utilizationPercent:96,logicalProcessors:8}),
    sample('processes',{logicalProcessors:16,topCpu:[{pid:45,cpuPercent:52}],
      topMemory:[{pid:46,privateWorkingSetBytes:120,workingSetBytes:130}]})
  ]);
  assert.deepEqual(result.hypotheses.map(h => h.state), ['supported','supported']);
  assert.equal(result.processObservations,undefined);
  assert.equal(result.next,'ram-verification');
  assert.match(result.observed,/khác nhau.*không nhất quán/su);
  assert.equal(result.verifiedCause,false);
});
