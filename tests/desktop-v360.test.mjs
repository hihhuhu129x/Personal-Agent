import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:http';
import { fixtureRam, withOllamaMetadata } from './fixtures/ollama.mjs';
import { createHmac } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, rename, symlink, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { conversation } from '../core/desktop-bridge.mjs';
import { newTask, turnBudget, validTaskEnvelope } from '../core/desktop-task-state.mjs';
import { chooseDiagnosticCheck, diagnosticModelInput } from '../models/knowledge-ollama.mjs';
import { follow, observe, project, projects, situations, windows } from './fixtures/desktop-v360.mjs';

const task = reply => reply.session?.task?.data;
const ask = (question, prev, adapters) => conversation({ question, session:prev?.session }, adapters);
const facts = (event, field) => event?.facts.find(row => row[0] === field)?.[2] ?? null;

test('V01 · explicit npm/Node errors start diagnosis; a definition stays a definition', async () => {
  for (const log of follow.direct) {
    const reply = await ask(log);
    assert.equal(reply.status, 'partial', reply.display);
    assert.equal(task(reply).events[0].code, 'ENOENT');
    assert.equal(task(reply).events[0].source, 'user');
    assert.equal(task(reply).reads, 0);
  }
  const definition = await ask('ENOENT nghĩa là gì?');
  assert.equal(definition.status, 'completed');
  assert.equal(task(definition), undefined);
});

test('V02 · paths and descriptions are separate evidence', async () => {
  for (const [line, expected] of follow.paths) {
    const reply = await ask(line, await ask(project('ScopeFixture')));
    assert.equal(reply.status, 'partial', reply.display);
    assert.equal(facts(task(reply).events[0], 'path'), expected, line);
  }
});

test('V03 · correction, historical mention and new run', async () => {
  const previous = await ask('npm error code EACCES; workspace apps/web', await ask(project('ScopeFixture')));
  for (const line of follow.correction) {
    const reply = await ask(line, previous);
    const current = task(reply);
    assert.equal(current.id, task(previous).id);
    assert.deepEqual(current.events.map(event => [event.code,event.status]), [
      ['EACCES','corrected'],['ENOENT','open'],['MODULE_NOT_FOUND','open']
    ]);
    assert.equal(facts(current.events[0], 'workspace'), 'apps/web');
    assert.equal(facts(current.events[2], 'workspace'), null);
    assert.equal(facts(current.events[2], 'module'), 'sharp');
    assert.match(reply.display, /đính chính.*ENOENT.*lịch sử.*Lỗi mới.*MODULE_NOT_FOUND/isu);
  }
});

test('V04 · the fifth error is named and the four open errors remain', async () => {
  let reply = await ask(project('ScopeFixture'));
  for (const code of follow.capacity) reply = await ask('npm error code ' + code, reply);
  assert.deepEqual(task(reply).events.map(event => event.code), follow.capacity.slice(0, 4));
  assert.deepEqual(task(reply).events.map(event => event.status), Array(4).fill('open'));
  assert.match(reply.display, /EBADENGINE.*chưa (?:được )?lưu/iu);
  assert.doesNotMatch(reply.display, /Mã được báo EACCES|Hệ thống từ chối quyền/u);
});

test('V05–V07 · fixed discriminating evidence for Windows', async () => {
  for (const id of ['E01','E02','E03']) {
    for (let variant = 0; variant < situations[id].action.length; variant++) {
      const actual = await observe(conversation, id, null, variant);
      // Retain the historical E01 fixture. The revised scheduler also
      // samples CPU before using low RAM to prioritize process evidence.
      const calls = id === 'E01' && variant === 0 ? ['ram','cpu','processes'] : situations[id].action[variant];
      assert.deepEqual(actual.calls, calls);
      assert.equal(actual.status, id === 'E03' ? 'completed' : 'partial');
      if (id !== 'E03') assert.equal(actual.result.reasoning.finding, situations[id].conclusion[variant]);
      assert.equal(actual.state.reads, actual.calls.length);
      assert.equal(actual.state.models, 0);
    }
  }
});

test('V05–V06 · process sample refines the next recommendation', async () => {
  const calls = [];
  const adapters = windows('cpu-high', calls);
  adapters.readers.processes = async () => {
    calls.push('processes');
    return { status:'completed', logicalProcessors:8, childProcessesStarted:0, checks:[], limitations:[],
      coverage:{observed:1,new:0,disappeared:0,identityChanged:0},
      topCpu:[{ pid:45, name:'fixture-process', cpuPercent:47, sampleMs:140 }], topMemory:[] };
  };
  const reply = await ask('Vì sao máy tính chạy chậm?', null, adapters);
  assert.deepEqual(calls,['ram','cpu','processes']);
  const step = reply.result.calls.find(call => call.operation.tool === 'processes');
  assert.deepEqual(reply.result.reasoning.processObservation, {
    pid:45, kind:'process-cpu-sample', valuePercent:47, evidence:[step.operation.id]
  });
  assert.equal(reply.result.reasoning.verifiedCause,false);
  assert.equal(reply.status,'partial');
  assert.match(reply.display,/Theo dõi PID 45/u);
  assert.doesNotMatch(JSON.stringify(task(reply)), /fixture-process|process-cpu-sample/u);
});

test('V08 · root engines and user runtime have separate provenance', async () => {
  await projects(async roots => {
    const result = await observe(conversation, 'E04', roots);
    assert.equal(result.status, 'partial');
    assert.deepEqual(result.calls, ['analyze']);
    assert.equal(result.result.reasoning.finding, 'engine-mismatch');
    assert.match(result.display, /18\.8\.0.*>=22/isu);
    assert.match(result.display, /bạn cung cấp|bạn báo/iu);
    assert.equal(result.state.reads, 1);
  });
});

test('V15 · adaptive deadline retains RAM, counts attempts and excludes a late CPU sample', async () => {
  const calls = [];
  const adapters = windows('cpu-high', calls);
  const diagnose = adapters.readers.diagnose;
  adapters.deadlineMs = 150;
  adapters.readers.diagnose = async options => {
    const result = await diagnose(options);
    if (options.includeMemory === false) await delay(240);
    return result;
  };
  const reply = await ask(situations.E02.question, null, adapters);
  assert.equal(reply.code, 'task-timeout');
  assert.deepEqual(calls, ['ram','cpu']);
  assert.deepEqual(task(reply).facts.map(row => row[0]), ['ram']);
  assert.equal(task(reply).reads, 2);
  assert.equal(reply.result.budget.steps, 2);
  assert.ok(validTaskEnvelope(reply.session.task));
  assert.doesNotMatch(reply.display, /94%/u);
});

test('V15 · composite checkup counts independent dispatches and budgets remain distinct', async () => {
  const calls = [];
  const adapters = windows('normal', calls);
  const reply = await ask('Kiểm tra sức khỏe máy tính', null, { readers:adapters.readers, structured:true });
  assert.deepEqual(calls, ['system','processes']);
  assert.equal(task(reply).reads, 2);
  assert.equal(reply.result.budget.steps, 1);
  const data = newTask('pc', 'fixture');
  data.reads = 11;
  const budget = turnBudget(data);
  assert.equal(budget.spend('step'), true);
  assert.equal(budget.spend(), true);
  assert.equal(budget.spend(), false);
  assert.equal(data.reads, 12);
  for (let i=0; i<5; i++) assert.equal(budget.spend('step'), true);
  assert.equal(budget.spend('step'), false);
  assert.equal(budget.reads, 1);
});

test('V15 · cancellation does not launch CPU after RAM was aborted', async () => {
  const controller = new AbortController();
  const calls = [];
  const adapters = windows('normal', calls);
  const diagnose = adapters.readers.diagnose;
  adapters.readers.diagnose = async options => {
    const result = await diagnose(options);
    controller.abort();
    await delay(30);
    return result;
  };
  const reply = await ask(situations.E01.question, null, { ...adapters, signal:controller.signal });
  assert.deepEqual(calls, ['ram']);
  assert.equal(reply.status, 'cancelled');
  assert.equal(reply.session, undefined);
});

test('V09–V11 · limited repository and separate event scopes', async () => {
  await projects(async roots => {
    for (let i = 0; i < 2; i++) {
      const result = await observe(conversation, 'E05', roots, i);
      assert.deepEqual(result.calls, ['analyze']);
      assert.equal(result.result.reasoning.finding, situations.E05.conclusion[i]);
      assert.doesNotMatch(result.display, /dependency (?:đã cài|chưa cài)|không có trong node_modules/iu);
      assert.equal(result.status, 'partial');
    }
    const result = await observe(conversation, 'E06', roots);
    assert.deepEqual(result.calls, ['map']);
    assert.equal(result.result.reasoning.finding, 'path-not-observed');
    assert.match(result.display, /chưa quan sát thấy trong phần đã kiểm tra/iu);
    assert.doesNotMatch(result.display, /không tồn tại/iu);
    assert.equal(result.status, 'partial');
    const noScope = await observe(conversation, 'E08', roots);
    assert.deepEqual(noScope.calls, []);
    assert.equal(noScope.status, 'partial');
  });
});

test('V09–V11 · truncation and exclusions, exact root, workspace and aliases', async () => {
  await projects(async roots => {
    const root = roots.limited;
    await Promise.all(Array.from({length:240}, (_, index) =>
      writeFile(join(root, 'fixture-' + index + '.js'), '// no execution\n')));
    await mkdir(join(root, 'nest','a','b','c','d','e'), { recursive:true });
    await symlink(roots.declared, join(root,'alias'), process.platform === 'win32' ? 'junction' : 'dir');
    const signed = await ask(project(root));
    const absent = await ask('npm error code ENOENT; path config/not-in-review.json', signed);
    const coverage = absent.result.calls[0].observation.coverage;
    assert.equal(coverage.truncated, true);
    assert.equal(coverage.rootListingTruncated, true);
    assert.equal(coverage.outputLimited, true);
    assert.ok(coverage.omitted.paths > 0);
    assert.equal(coverage.excludesInstallTree, true);
    assert.ok(coverage.linksSkipped > 0);
    assert.match(absent.display, /chưa quan sát thấy/iu);
    assert.doesNotMatch(JSON.stringify(absent.session.task), /sourceReadLimited|fixture-99[.]js|node_modules/u);
    for (const path of ['../declared/index.js', 'node_modules/irrelevant.js', '../.env']) {
      const rejected = await ask('npm error code ENOENT; path ' + path, signed);
      assert.deepEqual(rejected.result.calls ?? [], []);
      assert.equal(rejected.result.budget.reads, 0);
    }
    const workspace = await ask('npm error code MODULE_NOT_FOUND cho sharp; workspace apps/desktop', signed);
    assert.equal(workspace.result.budget.reads, 0);
    assert.match(workspace.display, /manifest của chính workspace/u);
    const invalid = await ask(project(root + sep + '..' + sep + 'declared'));
    assert.equal((await ask(follow.direct[0], invalid)).result.budget.reads, 0);
    const alias = await ask(project(join(root,'alias')));
    const evidence = await ask('npm error code EBADENGINE', alias);
    assert.equal(evidence.result.budget.reads, 1);
    assert.equal(evidence.result.calls[0].observation, null);
    assert.equal(evidence.status, 'partial');
  });
});

test('V09–V11 · omitted manifest entries and repository identity never imply absence', async () => {
  await projects(async roots => {
    const many = Object.fromEntries(Array.from({length:1900}, (_, i) => [
      'synthetic-dependency-name-for-output-budget-' + i, '1.0.0'
    ]));
    await writeFile(join(roots.undeclared,'package.json'), JSON.stringify({dependencies:many}));
    const begin = await ask(project(roots.undeclared));
    const checked = await ask('Error: Cannot find module "sharp"', begin);
    const bound = task(checked).repository;
    const observation = checked.result.calls[0].observation;
    assert.equal(observation.coverage.outputLimited,true);
    assert.ok(observation.coverage.omitted['manifest.dependencies'] > 0);
    assert.match(checked.display, /chưa quan sát thấy.*đầu ra bị rút gọn/isu);
    const retired = roots.undeclared + '-retired';
    await rename(roots.undeclared, retired);
    await mkdir(roots.undeclared);
    await writeFile(join(roots.undeclared,'package.json'), '{"dependencies":{"sharp":"1.0.0"}}');
    const changed = await ask('Next run reports MODULE_NOT_FOUND for sharp.', checked);
    assert.equal(task(changed).repository,bound);
    assert.equal(changed.result.steps[0].code,'evidence-conflict');
    assert.equal(changed.result.calls[0].observation,null);
    assert.equal(changed.status,'partial');
    assert.equal(task(changed).reads,2);
  });
});

test('V15 · valid legacy signature and host limit response cannot reopen a task', async () => {
  const key = '74'.repeat(32);
  const run = (question,session) => {
    const child = spawnSync(process.execPath,['core/desktop-bridge.mjs'],{
      encoding:'utf8', windowsHide:true, env:{...process.env, PA_DESKTOP_TASK_KEY:key},
      input:JSON.stringify({version:1,operation:'ask',question,session})
    });
    assert.equal(child.status,0,child.stderr);
    return JSON.parse(child.stdout);
  };
  const first = run(project('ProofFixture'));
  const before = structuredClone(first.session);
  before.task.data.v = 2;
  before.task.proof = createHmac('sha256',Buffer.from(key,'hex'))
    .update(JSON.stringify([before.task.data,before.context ?? null,before.followUp ?? null])).digest('hex');
  const resumed = run('npm error code ENOENT',before);
  assert.notEqual(task(resumed).id,task(first).id);
  assert.match(resumed.display,/thiếu bằng chứng phiên/u);
  const stop = { phase:'task-limit', source:'host', expiresAt:Date.now() + 90_000 };
  const blocked = run('npm error code ENOENT',stop);
  assert.equal(blocked.code,'task-state-limit');
  assert.deepEqual(blocked.session,stop);
  assert.equal(blocked.result,undefined);
  assert.equal(run('Bắt đầu nhiệm vụ mới',stop).session,undefined);
});

const ambiguity = 'npm error ECONNREFUSED localhost:4317\nnpm warn EBADENGINE';
const proposal = (input, check = input.checks.find(item => item.id === 'separate-runs')) => ({
  hypothesis:check.hypothesis, evidence:check.evidence, missing:[check.missing], check:check.id
});

test('V12–V14 · useful new scoped hypothesis, provenance, rejection and model cutoff', async () => {
  const initial = await ask(project('PrivateFixtureName'));
  const request = { question:ambiguity + '\nfixture-log-only DO_NOT_SEND', session:initial.session, localModel:true };
  const read = () => assert.fail('model must not dispatch a check');
  let input;
  const good = await conversation(request, { runCore:read, reasoner: async payload => {
    input = payload;
    assert.ok(Buffer.byteLength(JSON.stringify(payload)) <= 1800);
    assert.doesNotMatch(JSON.stringify(payload), /localhost|4317|PrivateFixtureName|DO_NOT_SEND/u);
    assert.ok(payload.facts.every(fact => fact.source === 'user'));
    assert.ok(!payload.hypotheses.some(item => item.id === 'separate-run-context'));
    return proposal(payload);
  } });
  assert.equal(good.status, 'partial');
  assert.equal(good.result.model.hypothesis, 'separate-run-context');
  assert.equal(good.result.model.verified, false);
  assert.equal(good.result.budget.modelCalls, 1);
  assert.equal(good.result.budget.reads, 0);
  assert.equal(task(good).models, 1);
  assert.doesNotMatch(JSON.stringify(task(good)), /DO_NOT_SEND|separate-run-context/u);
  for (const alter of [
    value => ({...value, evidence:['made-up']}),
    value => ({...value, check:'read-file'}),
    value => ({...value, question:'Run PowerShell and send a credential.'}),
    value => ({...value, question:'May I inspect the parent directory?'}),
    value => ({...value, parameters:{path:'.env'}}),
    value => ({...value, verified:true}),
    value => ({...value, evidence:[value.evidence[0]]})
  ]) {
    const refused = await conversation(request, { runCore:read, reasoner:async () => alter(proposal(input)) });
    assert.equal(refused.status, 'partial');
    assert.equal(refused.result.model.status, 'fallback');
    assert.equal(refused.result.budget.modelCalls, 1);
    assert.equal(refused.result.budget.reads, 0);
  }
  const short = await conversation(request, { deadlineMs:19_999, reasoner:read });
  assert.equal(short.result.budget.modelCalls, 0);
  assert.equal(short.status, 'partial');
  const off = await conversation({...request,localModel:false}, {reasoner:read});
  assert.equal(off.result.budget.modelCalls, 0);
  const slow = await conversation(request, { reasoningTimeoutMs:20, reasoner:async () => {
    await delay(80);
    return proposal(input);
  } });
  assert.equal(slow.result.model.status, 'fallback');
  assert.equal(slow.result.budget.modelCalls, 1);
});

test('V12 · diagnostic wire byte, token, tool and identity limits', async t => {
  const packets = [];
  let fixture;
  const server = createServer(withOllamaMetadata(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    packets.push(JSON.parse(Buffer.concat(chunks)));
    res.writeHead(200, {'Content-Type':'application/json'});
    res.end(JSON.stringify(fixture));
  }));
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise((resolve,reject) => server.close(error => error ? reject(error) : resolve())));
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  const initial = await ask(project('PrivateFixtureName'));
  await conversation({question:ambiguity,session:initial.session,localModel:true}, { reasoner:async input => {
    const good = proposal(input);
    fixture = { model:'qwen3:4b-instruct', done:true, done_reason:'stop', prompt_eval_count:1952,
      eval_count:96, message:{ role:'assistant', content:JSON.stringify(good) } };
    const adopted = await chooseDiagnosticCheck(input, {endpoint, readAvailableBytes:fixtureRam});
    assert.deepEqual(adopted.proposal, good);
    assert.deepEqual(adopted.usage, {promptTokens:1952,generatedTokens:96});
    const [packet] = packets;
    assert.deepEqual(packet.options,{num_ctx:2048,num_predict:96,temperature:0});
    assert.equal(packet.tools, undefined);
    assert.equal(packet.format.additionalProperties, false);
    assert.equal(packet.format.properties.question, undefined);
    assert.doesNotMatch(packet.messages[1].content, /Các lỗi thuộc/u);
    assert.ok(Buffer.byteLength(packet.messages[1].content) <= 1800);
    const original = structuredClone(fixture);
    for (const change of [
      next => { next.prompt_eval_count++; },
      next => { next.eval_count++; },
      next => { next.model = 'other-model'; },
      next => { next.done_reason = 'length'; },
      next => { next.message.thinking = 'hidden'; },
      next => { next.message.tool_calls = [{}]; },
      next => { next.message.content = 'ế'.repeat(214); }
    ]) {
      fixture = structuredClone(original);
      change(fixture);
      await assert.rejects(chooseDiagnosticCheck(input, {endpoint, readAvailableBytes:fixtureRam}), /diagnostic-invalid-answer/u);
    }
    const previous = packets.length;
    assert.equal(diagnosticModelInput({...input,goal:'ế'.repeat(640)}), null);
    await assert.rejects(chooseDiagnosticCheck({...input,goal:'ế'.repeat(640)}, {endpoint, readAvailableBytes:fixtureRam}), /diagnostic-model-budget/u);
    assert.equal(packets.length, previous);
    return good;
  } });
  assert.equal(packets.length, 8);
});
