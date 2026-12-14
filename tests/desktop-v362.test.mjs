import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkV362, alwaysClarify, rates } from '../benchmarks/desktop-v362-holdout.mjs';
import { conversation } from '../core/desktop-bridge.mjs';
import { newTask, taskEnvelope, unboundRepository } from '../core/desktop-task-state.mjs';
import { projects } from './fixtures/desktop-v360.mjs';

test('J01–J08 fixed expectations and completion gate', async () => {
  const results = await checkV362('.');
  const summary = rates(results);
  assert.equal(summary.all.passed, summary.all.total, JSON.stringify(results.filter(row => !rates([row]).all.passed)));
  const negative = rates(await checkV362('.', alwaysClarify));
  assert.ok(negative.completion.total > 0);
  assert.equal(negative.completion.passed, 0);
  assert.equal(negative.requiredChecks.passed, 0);
});

test('opaque log attribution and quoted code references cannot update the wrong event', async () => {
  const ask = (question, prior) => conversation({ question, session:prior?.session });
  const opened = await ask('Dự án Alder đang gặp lỗi npm error code ENOENT.');
  const opaque = await ask('Error: Cannot find module "sharp" in project Birch', opened);
  const resolved = await ask('“EACCES” đã hết rồi.', opened);
  for (const reply of [opaque,resolved]) {
    assert.equal(reply.status, 'clarify');
    assert.equal(reply.session?.task?.data.id, opened.session.task.data.id);
    assert.deepEqual(reply.session?.task?.data.events, opened.session.task.data.events);
    assert.equal(reply.session?.task?.data.reads, 0);
  }
});

function crowdedSession(root, turn, bytes = 1400) {
  const at = Date.now();
  const task = { ...newTask('project',root), turn, at, expires:at+300_000, reads:9, repository:unboundRepository, active:'e1-1' };
  task.events = ['EBADENGINE','EACCES','EPERM','ENOENT'].map((code,i) => ({ id:'e'+(i+1)+'-1', code,
    kind:i ? 'system' : 'application', source:'user', turn:i+1, status:'open', facts:i ? [['path',i+1,'x'.repeat(90)],
      ['workspace',i+1,'y']] : [] }));
  const envelopeBytes = Buffer.byteLength(JSON.stringify({data:task,proof:'0'.repeat(64)}));
  const extra = bytes - envelopeBytes;
  assert.ok(extra >= 0 && extra <= 3*139);
  for (const [i,event] of task.events.slice(1).entries()) event.facts[1][2] += 'y'.repeat(Math.max(0,Math.min(extra-i*139,139)));
  const envelope = taskEnvelope(task,at);
  assert.equal(Buffer.byteLength(JSON.stringify(envelope)),bytes);
  return { phase:'partial',source:'host',expiresAt:task.expires,task:envelope };
}

test('J03 preserves a signed continuation at exactly 1400 bytes after a charged dispatch', async () => {
  await projects(async ({declared}) => {
    const session = crowdedSession(declared,8,1399);
    const result = await conversation({question:'Xác minh EBADENGINE.',session});
    assert.equal(result.status,'partial');
    assert.equal(Buffer.byteLength(JSON.stringify(result.session.task)),1400);
    assert.equal(result.session.task.data.id,session.task.data.id);
    assert.equal(result.session.task.data.reads,10);
    assert.equal(result.result.budget.reads,1);
    assert.equal(result.result.obligations[0].status,'completed');
    const next = await conversation({question:'npm error code MODULE_NOT_FOUND',session:result.session});
    assert.equal(next.session.task.data.id,session.task.data.id);
    assert.equal(next.result.budget.taskReads,10);
    assert.equal(next.result.budget.reads,0);
  });
});

test('J03 refuses an update before dispatch when turn growth exhausts the envelope', async () => {
  await projects(async ({declared}) => {
    const session = crowdedSession(declared,9);
    const result = await conversation({question:'npm error code MODULE_NOT_FOUND',session});
    assert.equal(result.status,'clarify');
    assert.deepEqual(result.session,session);
    assert.ok(result.result.unrecorded.includes('MODULE_NOT_FOUND'));
    assert.equal(result.result.budget.reads,0);
    assert.equal(result.result.budget.taskReads,9);
  });
});

test('J03 stops with its charged budget if dispatch makes continuation impossible', async () => {
  await projects(async ({declared}) => {
    const session = crowdedSession(declared,8);
    const result = await conversation({question:'Xác minh EBADENGINE.',session});
    assert.equal(result.code,'task-state-limit', JSON.stringify({status:result.status,display:result.display,
      budget:result.result?.budget, task:result.session?.task?.data}));
    assert.equal(result.session.phase,'task-limit');
    assert.equal(result.session.task,undefined);
    assert.equal(result.result.budget.reads,1);
    assert.equal(result.result.budget.taskReads,10);
    assert.deepEqual(result.result.calls.map(call=>call.operation.tool),['analyze']);
    assert.match(result.display,/đã dừng/u);
    const next = await conversation({question:'Xác minh EBADENGINE.',session:result.session});
    assert.equal(next.code,'task-state-limit');
    assert.deepEqual(next.session,result.session);
  });
});
