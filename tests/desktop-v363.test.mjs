import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conversation, executeKnowledge } from '../core/desktop-bridge.mjs';
import { obligation } from '../core/desktop-obligations.mjs';
import { newTask, recoverTask, taskEnvelope, unboundRepository } from '../core/desktop-task-state.mjs';
import { project, projects } from './fixtures/desktop-v360.mjs';

const engineLog = 'npm warn EBADENGINE\nnpm warn required Node >=22\nnpm warn current Node v18.8.0';
const logs = {
  ERESOLVE: 'npm error code ERESOLVE\nnpm error ERESOLVE unable to resolve dependency tree\nnpm error peer react@"^18" from widget-fixture@1.0.0',
  MODULE_NOT_FOUND: 'npm error code MODULE_NOT_FOUND\nError: Cannot find module "sharp"\nRequire stack:\n- node_modules/widget-fixture/index.js',
  EPERM: 'npm error code EPERM\nnpm error syscall rename\nnpm error path cache/widget-fixture',
  EAI_AGAIN: 'npm error code EAI_AGAIN\nnpm error syscall getaddrinfo\nnpm error hostname registry.npmjs.org'
};
const ask = (question, previous) => conversation({ question, session: previous?.session });
const budget = (reads, taskReads = reads) => ({ steps: reads, reads, modelCalls: 0, taskReads, taskReasoning: 0 });

function recovered(reply) {
  assert.notEqual(reply.code, 'task-state-limit', reply.display);
  const { task, context, followUp } = reply.session;
  const data = recoverTask(task, Date.now(), context, followUp);
  assert.ok(data);
  assert.deepEqual(data, task.data);
  return data;
}

function assertEngineTurn(reply, data, event, authorized, previousReads) {
  assert.equal(reply.status, 'partial');
  assert.deepEqual(data.steps, [
    ...(authorized ? [[obligation('analyze', {event:event.id}).id, 'completed']] : []),
    ['knowledge', 'rejected']
  ]);
  assert.deepEqual(reply.result.steps.find(step => step.id === 'knowledge'),
    { id: 'knowledge', status: 'rejected', source: 'local-documents' });
  const reads = authorized ? 1 : 0;
  assert.deepEqual(reply.result.budget, budget(reads, previousReads + reads));
  assert.equal(data.reads, previousReads + reads);
  if (!authorized) {
    assert.equal(data.repository, undefined);
    assert.deepEqual(reply.result.steps.map(step => step.id), ['knowledge']);
    assert.equal(reply.result.calls, undefined);
    assert.equal(reply.result.repositoryFindings, undefined);
    return;
  }
  const [call] = reply.result.calls;
  assert.equal(reply.result.calls.length, 1);
  assert.equal(call.operation.tool, 'analyze');
  assert.deepEqual(call.operation.parameters, { event: event.id });
  assert.equal(call.source, 'host-tool');
  assert.equal(call.status, 'completed');
  assert.match(data.repository, /^[a-f\d]{24}$/u);
  assert.notEqual(data.repository, unboundRepository);
  const [finding] = reply.result.repositoryFindings;
  assert.equal(finding.event, event.id);
  assert.match(finding.observed, /Node >=22/u);
  assert.deepEqual(finding.evidence, [
    { id: event.id, source: 'user', turn: event.turn, code: 'EBADENGINE' },
    { id: call.operation.id, source: 'tool', event: event.id, scope: 'selected-repository-root', tool: 'analyze' }
  ]);
}

const pairs = [
  { first: 'EAI_AGAIN', log: 'npm error code EAI_AGAIN', exact: true },
  ...Object.entries(logs).map(([first, log]) => ({ first, log }))
];

test('V3.6.3 · multi-line knowledge refusal preserves project sessions', async t => {
  await projects(async ({ declared }) => {
    for (const { first, log, exact } of pairs) {
      for (const authorized of [true, false]) {
        const scope = authorized ? declared : 'StatusFixture';
        const name = (exact ? 'exact reproduction' : first + ' + EBADENGINE') + (authorized ? ' with checkout' : ' by name');
        await t.test(name, async () => {
          const opened = await ask(project(scope));
          const previous = await ask(log, opened);
          const before = recovered(previous);
          assert.equal(before.id, opened.session.task.data.id);
          assert.equal(before.reads, authorized && first === 'MODULE_NOT_FOUND' ? 1 : 0);
          const reply = await ask(engineLog, previous);
          const data = recovered(reply);
          assert.equal(data.id, before.id);
          assert.equal(data.scope, scope);
          assert.equal(data.turn, 3);
          assert.deepEqual(data.events.map(event => [event.code, event.source, event.turn, event.status]),
            [[first, 'user', 2, 'open'], ['EBADENGINE', 'user', 3, 'open']]);
          assert.deepEqual(data.events[0], before.events[0]);
          assert.deepEqual(data.events, reply.result.events);
          assert.equal(data.active, data.events[1].id);
          if (before.reads) assert.equal(data.repository, before.repository);
          assertEngineTurn(reply, data, data.events[1], authorized, before.reads);

          const next = await ask('npm error code EACCES\nnpm error syscall open\nnpm error path cache/access-fixture', reply);
          const continued = recovered(next);
          assert.equal(continued.id, data.id);
          assert.equal(continued.repository, data.repository);
          assert.deepEqual(continued.events.slice(0, 2), data.events);
          assert.equal(continued.events[2].code, 'EACCES');
          assert.equal(continued.reads, data.reads);
          assert.deepEqual(next.result.budget, budget(0, data.reads));
        });
      }
    }
  });
});

test('V3.6.3 · sessions also keep both events when the engine warning arrives first', async t => {
  await projects(async ({ declared }) => {
    for (const code of ['ERESOLVE', 'MODULE_NOT_FOUND', 'EPERM']) {
      await t.test('EBADENGINE + ' + code, async () => {
        for (const scope of [declared, 'StatusFixture']) {
          const authorized = scope === declared;
          const opened = await ask(project(scope));
          const engine = await ask(engineLog, opened);
          const before = recovered(engine);
          assert.equal(before.id, opened.session.task.data.id);
          assertEngineTurn(engine, before, before.events[0], authorized, 0);
          const reply = await ask(logs[code], engine);
          const data = recovered(reply);
          assert.equal(data.id, before.id);
          assert.equal(data.scope, scope);
          assert.equal(data.repository, before.repository);
          assert.deepEqual(data.events[0], before.events[0]);
          assert.deepEqual(data.events.map(event => event.code), ['EBADENGINE', code]);
          const reads = authorized && code === 'MODULE_NOT_FOUND' ? 1 : 0;
          assert.deepEqual(reply.result.budget, budget(reads, before.reads + reads));
          assert.equal(data.reads, before.reads + reads);
        }
      });
    }
  });
});

test('V3.6.3 · step statuses remain distinct through signing and recovery', () => {
  const at = Date.now();
  const task = newTask('project', 'StatusFixture');
  for (const status of ['rejected', 'blocked', 'not-run', 'failed', 'completed', 'cancelled']) {
    task.steps = [['knowledge', status]];
    const envelope = taskEnvelope(task, at);
    assert.ok(envelope, status);
    assert.ok(Buffer.byteLength(JSON.stringify(envelope)) < 1400);
    assert.deepEqual(recoverTask(envelope, at)?.steps, task.steps);
  }
  const envelope = taskEnvelope(task, at);
  for (const status of ['arbitrary', 'clarify', null]) {
    assert.equal(taskEnvelope({ ...task, steps: [['knowledge', status]] }, at), null);
    assert.equal(recoverTask({ ...envelope, data: { ...envelope.data, steps: [['knowledge', status]] } }, at), null);
  }
});

test('V3.6.3 · knowledge still refuses multi-line and sensitive queries before reading', async () => {
  let reads = 0;
  for (const question of [engineLog, 'Why does npm fail with password=fixture-only-value?']) {
    const reply = await executeKnowledge(question, undefined, { read: () => { reads++; } });
    assert.equal(reply.status, 'rejected');
    assert.equal(reply.result, undefined);
    assert.doesNotMatch(JSON.stringify(reply), /fixture-only-value/u);
  }
  assert.equal(reads, 0);
});
