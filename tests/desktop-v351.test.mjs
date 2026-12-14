import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { conversation } from '../core/desktop-bridge.mjs';
import { newTask, recoverTask, taskEnvelope, validTaskEnvelope } from '../core/desktop-task-state.mjs';

const start = 'Tại sao dự án OliveFixture không chạy được?';
const state = reply => reply.session?.task?.data;
const events = reply => state(reply)?.events ?? [];
const fact = (event, key) => event?.facts.find(item => item[0] === key);
const ask = (question, session, adapters) => conversation({ question, session }, adapters);
const noReads = { runCore: () => assert.fail('unexpected inspection'), readers: {
  diagnose: () => assert.fail('unexpected measurement'), memory: () => assert.fail('unexpected recall')
} };
const assertPartial = reply => {
  assert.equal(reply.status, 'partial', reply.display);
  assert.equal(reply.result.budget.reads, 0);
  assert.equal(reply.result.budget.modelCalls, 0);
};

for (const [index, [firstLine, nextLine, file]] of [
  ['npm error connect ECONNREFUSED localhost:4317', 'Lần chạy sau báo ENOENT ở file "config/local.json".', 'config/local.json'],
  ['Error: connect ECONNREFUSED 127.0.0.1:4317', "After retry, npm error code ENOENT; path 'settings/app.json'", 'settings/app.json']
].entries()) test('R01 · independent run observations ' + index, async () => {
  const first = await ask(firstLine, (await ask(start)).session, noReads);
  const second = await ask(nextLine, first.session, noReads);
  assertPartial(second);
  assert.equal(state(first).id, state(second).id);
  assert.equal(state(second).scope, 'OliveFixture');
  const [connection, missing] = events(second);
  assert.deepEqual(connection, events(first)[0]);
  assert.equal(connection.code, 'ECONNREFUSED');
  assert.equal(connection.status, 'open');
  assert.equal(connection.source, 'user');
  assert.equal(fact(connection, 'port')[2], '4317');
  assert.equal(missing.code, 'ENOENT');
  assert.equal(missing.status, 'open');
  assert.equal(missing.turn, 3);
  assert.equal(fact(missing, 'path')[2], file);
  assert.equal(fact(missing, 'host'), undefined);
  assert.match(second.display, /Lỗi mới.*ENOENT/u);
  assert.match(second.display, /thư mục làm việc/u);
  assert.doesNotMatch(second.display, /đính chính|4317/u);
  const definition = await ask('EACCES nghĩa là gì?', second.session, noReads);
  assert.equal(definition.status, 'completed');
  assert.deepEqual(events(definition), events(second));
});

for (const [index, [engine, next, negated]] of [
  ['npm báo EBADENGINE, required Node >=20, current Node v18.8.0', 'Sau khi đổi sang Node 20, lỗi EBADENGINE đã hết; giờ báo MODULE_NOT_FOUND cho sharp.', 'Lỗi EBADENGINE chưa hết.'],
  ['npm warn EBADENGINE, required Node >=20, current Node v18.8.0', 'I switched to Node 20 and EBADENGINE is gone. The next run reports MODULE_NOT_FOUND for sharp.', 'EBADENGINE is not fixed.']
].entries()) test('R02 · user-reported resolution and runtime ' + index, async () => {
  const before = await ask(engine, (await ask(start)).session, noReads);
  const denied = await ask(negated, before.session, noReads);
  assert.equal(events(denied)[0]?.status, 'open');
  const after = await ask(next, before.session, noReads);
  assertPartial(after);
  const [old, active] = events(after);
  assert.equal(old.id, events(before)[0].id);
  assert.equal(old.status, 'reported-resolved');
  assert.deepEqual(old.change, ['user', 3]);
  assert.match(fact(old, 'node')[2], /18\.8\.0/u);
  assert.equal(active.code, 'MODULE_NOT_FOUND');
  assert.equal(fact(active, 'runtime')[2], '20');
  assert.equal(fact(active, 'module')[2], 'sharp');
  assert.match(after.display, /Bạn báo.*đã hết.*chưa xác minh/iu);
});

for (const code of ['EAI_AGAIN','EPERM','ERR_OSSL_EVP_UNSUPPORTED','127']) test('R03 · unsupported log code ' + code, async () => {
  const initial = await ask(start);
  for (const [input, session] of [
    ['npm error code ' + code, undefined], ['npm ERR! code ' + code, initial.session]
  ]) {
    const result = await ask(input, session, noReads);
    assertPartial(result);
    assert.equal(state(result).mode, 'project');
    if (session) assert.equal(state(result).id, state(initial).id);
    assert.equal(events(result)[0].code, code);
    assert.equal(events(result)[0].source, 'user');
    assert.equal(events(result)[0].kind, code === '127' ? 'unspecified' : code.startsWith('ERR_') ? 'application' : 'system');
    assert.match(result.display, /chưa đủ thông tin/iu);
    assert.doesNotMatch(result.display, /Nguồn tham khảo|đã kiểm chứng/u);
  }
  const unrelated = await ask('What does ' + code + ' mean?', initial.session, noReads);
  assert.deepEqual(events(unrelated), []);
});

for (const [index, input] of [
  'MODULE_NOT_FOUND cho @types/node chỉ trong workspace apps/desktop; package khác vẫn build được.',
  "Error: Cannot find module '@types/node'\nnpm error path apps/desktop\nnpm error workspace apps/desktop\nOther packages still build."
].entries()) test('R04 · workspace scope ' + index, async () => {
  const reply = await ask(input, (await ask(start)).session, noReads);
  assertPartial(reply);
  assert.equal(events(reply).length, 1);
  assert.equal(events(reply)[0].code, 'MODULE_NOT_FOUND');
  assert.equal(fact(events(reply)[0], 'module')[2], '@types/node');
  assert.equal(fact(events(reply)[0], 'workspace')[2], 'apps/desktop');
  if (index) assert.equal(fact(events(reply)[0], 'path')[2], 'apps/desktop');
  assert.match(reply.display, /apps\/desktop/u);
  assert.doesNotMatch(reply.display, /toàn bộ.*thiếu/u);
});

for (const [index, input] of [
  'Đính chính: EACCES lúc trước là sai; mã đúng là ENOENT. Sau khi thử lại, npm báo EBADENGINE.',
  'I misread EACCES. The actual code was ENOENT; after retry I got EBADENGINE.'
].entries()) test('R05 · correction followed by a new failure ' + index, async () => {
  const first = await ask('npm error code EACCES', (await ask(start)).session);
  const reply = await ask(input, first.session, noReads);
  assertPartial(reply);
  const [original, corrected, retry] = events(reply);
  assert.equal(original.id, events(first)[0].id);
  assert.equal(original.status, 'corrected');
  assert.equal(corrected.code, 'ENOENT');
  assert.equal(retry.code, 'EBADENGINE');
  assert.match(reply.display, /đính chính.*ENOENT.*Lỗi mới.*EBADENGINE/isu);
  const history = await ask('EACCES là lỗi từng xảy ra trước đây.', reply.session, noReads);
  assert.deepEqual(events(history), events(reply));
  assert.match(history.display, /lịch sử/iu);
  const unclear = await ask('Thực ra có lẽ là ETIMEDOUT?', history.session, noReads);
  assert.deepEqual(events(unclear), events(history));
  assert.equal(unclear.status, 'clarify');
  assert.match(unclear.display, /lỗi mới.*đính chính/isu);
  const reverse = await ask('ENOENT là lỗi ban đầu, EACCES xuất hiện sau retry.', undefined, noReads);
  assert.deepEqual(events(reverse).map(e => [e.code, e.status]), [['ENOENT','open'],['EACCES','open']]);
});

for (const [index, [host, port, value]] of [
  ['host là localhost', 'cổng là 4317', 'localhost'],
  ['host ::1', 'port 4317', '::1']
].entries()) test('R06 · asynchronous endpoint fields ' + index, async () => {
  const began = await ask('npm error connect ECONNREFUSED', (await ask(start)).session);
  const missing = await ask(port, began.session, noReads);
  assert.equal(fact(events(missing)[0], 'host'), undefined);
  const withHost = await ask(host, began.session, noReads);
  assert.equal(fact(events(withHost)[0], 'port'), undefined);
  const withBoth = await ask(port, withHost.session, noReads);
  assertPartial(withBoth);
  assert.deepEqual(fact(events(withBoth)[0], 'host'), ['host',3,value]);
  assert.deepEqual(fact(events(withBoth)[0], 'port'), ['port',4,'4317']);
  assert.match(withBoth.display, /lắng nghe tại (?:localhost|\[::1\]):4317/u);
  for (const bad of ['port 65536', 'host 999.0.0.1', 'port 9000']) {
    const reply = await ask(bad, withBoth.session, noReads);
    assert.deepEqual(events(reply), events(withBoth));
    assert.match(reply.display, /xác nhận|hợp lệ/iu);
  }
});

test('R06 · inline IPv6 and unrelated endpoint', async () => {
  const first = await ask('npm error connect ECONNREFUSED [::1]:4317');
  assert.deepEqual(fact(events(first)[0], 'host'), ['host',1,'::1']);
  const second = await ask('npm error ENOENT; path "config.js"', first.session);
  const unrelated = await ask('host localhost, port 4317', second.session);
  assert.equal(fact(events(unrelated)[1], 'host'), undefined);
  assert.match(unrelated.display, /lỗi nào|phạm vi/iu);
});

test('R07 · a full task stays within its own recovery limit', () => {
  const at = 1_000_000;
  const task = newTask('project', '"ổ\\'.repeat(24));
  task.goal = 'mục tiêu'.repeat(6);
  task.turn = 5;
  task.reads = 11;
  task.models = 2;
  task.facts = ['error','endpoint','node','operation','ram','alternative'].map(id => [id,
    id === 'ram' ? 'tool' : 'user', 1, '"ế\\'.repeat(28)]);
  task.toolAt = { ram: at };
  task.events = Array.from({ length: 4 }, (_, i) => ({ id: 'e' + (i + 1), code: 'ENOENT',
    kind: 'system', source: 'user', turn: i + 1, status: 'open', facts: [] }));
  task.hypotheses = [['A'.repeat(36), 'error'], ['B'.repeat(36), 'endpoint']];
  task.missing = ['C'.repeat(24),'D'.repeat(24),'E'.repeat(24)];
  const version = task.v;
  if (version > 1) {
    task.facts = [];
    task.toolAt = {};
    task.active = 'e4';
    task.hypotheses = [['ENOENT','e4'],['ENOENT','e3']];
    task.events[0].status = 'corrected';
    task.events[0].change = ['user',5];
    task.events[0].facts = [['path',1,'"ế\\'.repeat(28)]];
    task.events[1].facts = [['path',2,'"ế\\'.repeat(28)]];
  }
  const envelope = taskEnvelope(task, at);
  assert.ok(validTaskEnvelope(envelope), 'serialized size ' + Buffer.byteLength(JSON.stringify(envelope)));
  const restored = recoverTask(envelope, at);
  assert.ok(restored);
  assert.equal(restored.id, task.id);
  assert.equal(restored.scope, task.scope);
  assert.deepEqual([restored.reads, restored.models], [11,2]);
  assert.deepEqual(restored.events.filter(e => e.status === 'open'), task.events.filter(e => e.status === 'open'));
  assert.ok(restored.hypotheses.every(([, id]) => restored.events.some(e => e.id === id)));
});

test('R07 · capacity is explicit and all open events survive a fifth failure', async () => {
  let reply = await ask(start);
  for (const [index, code] of ['ENOENT','EPERM','EAI_AGAIN','EACCES','EBADENGINE'].entries()) {
    const previous = reply;
    reply = await ask('npm error code ' + code, reply.session, noReads);
    assert.ok(validTaskEnvelope(reply.session?.task));
    assert.equal(state(reply).id, state(previous).id);
    assert.equal(events(reply).length, Math.min(index + 1, 4));
    if (index === 4) {
      assert.deepEqual(events(reply), events(previous));
      assert.match(reply.display, /giới hạn.*phạm vi/isu);
    }
  }
});

const key = 'ab'.repeat(32);
function stdin(question, session, extra = {}) {
  const input = JSON.stringify({ operation: 'ask', version: 1, question, session, ...extra });
  const child = spawnSync(process.execPath, ['core/desktop-bridge.mjs', '--progress'], { encoding: 'utf8', input,
    env: { ...process.env, PA_DESKTOP_TASK_KEY: key }, windowsHide: true });
  assert.equal(child.status, 0, child.stderr);
  const frames = child.stdout.trim().split(/\r?\n/u).map(line => JSON.parse(line));
  return { reply: frames.at(-1), progress: frames.slice(0,-1), bytes: Buffer.byteLength(input) };
}

test('R08 · Core stdin rejects by UTF-8 input class and validates schema/proof first', () => {
  const { reply: first } = stdin(start);
  for (const [question, limit] of [['ệ'.repeat(171), 'question'], ['npm error code EPERM\n' + 'ệ'.repeat(995), 'log']]) {
    const got = stdin(question, first.session);
    assert.ok(got.bytes <= 4096);
    assert.deepEqual(got.progress, []);
    assert.equal(got.reply.code, 'ask-input-limit');
    assert.equal(got.reply.result.limit, limit);
    assert.equal(got.reply.session, undefined);
  }
  assert.equal(stdin('ệ'.repeat(1500), first.session).reply.code, 'frame-input-limit');
  assert.equal(stdin('What does ENOENT mean in this example? ' + 'x'.repeat(500), first.session).reply.result.limit, 'question');
  assert.equal(stdin('ệ'.repeat(171), first.session, { unknown: true }).reply.code, 'invalid-request');
  const forged = structuredClone(first.session);
  forged.task.data.reads++;
  assert.equal(stdin('ệ'.repeat(171), forged).reply.code, 'invalid-request');
  const resumed = stdin('npm error code ENOENT', first.session).reply;
  assert.equal(state(resumed).id, state(first).id);
  assert.equal(state(resumed).reads, state(first).reads);
});

test('R09 · text in a pasted log cannot switch the task scope', async () => {
  const initial = await ask(start);
  const reply = await ask('npm error code EPERM project UnrelatedFixture failed to start\n'
    + 'snapshot line from project OtherFixture', initial.session, noReads);
  assert.equal(state(reply).id, state(initial).id);
  assert.equal(state(reply).scope, 'OliveFixture');
  assert.doesNotMatch(reply.display, /UnrelatedFixture|OtherFixture/u);
  assertPartial(reply);
});

test('R09 · interleaved lookup preserves project with no implicit confirmation', async () => {
  const initial = await ask(start);
  const first = await ask('npm error code ENOENT', initial.session);
  const knowledge = await ask('EACCES nghĩa là gì?', first.session, noReads);
  assert.equal(knowledge.status, 'completed');
  assert.equal(state(knowledge).status, 'partial');
  assert.deepEqual(events(knowledge), events(first));
  const lookup = await ask('Nhớ lại ghi chú', knowledge.session, noReads);
  assert.equal(lookup.followUp?.wait, 'previous');
  const confirmation = await ask('Đồng ý', lookup.session, noReads);
  assert.equal(confirmation.status, 'clarify');
  const resumed = await ask('npm error code EPERM', lookup.session, noReads);
  assert.equal(state(resumed).id, state(first).id);
  assert.equal(resumed.session.followUp, undefined);
  assert.equal(resumed.session.context, undefined);
  assert.deepEqual(events(resumed).map(e => e.code), ['ENOENT','EPERM']);
});

test('R10 · health uses actual nested observations and their original time', async () => {
  const memory = { status: 'ok', totalBytes: 16 * 1024 ** 3, availableBytes: 4 * 1024 ** 3, usedBytes: 12 * 1024 ** 3 };
  const cpu = { status: 'ok', utilizationPercent: 92.5, sampleMs: 120 };
  const sample = { status: 'partial', kind: 'pc-checkup', measurements: {
    system: { status: 'ok', memory, cpu }, processes: { status: 'unavailable' } },
    findings: [], observations: [], nextSteps: [], incomplete: ['processes'] };
  const startAt = 1_000_000;
  let reads = 0;
  const failure = async () => ({ status: 'unavailable' });
  const clock = () => startAt;
  const compound = await ask('Kiểm tra CPU, RAM và tiến trình', undefined, { structured: true, now: clock,
    readers: { diagnose: async () => ({ cpu, memory }), processes: failure } });
  assert.deepEqual(state(compound).toolAt, { ram: startAt, cpu: startAt });
  for (const [question, adapters] of [
    ['Kiểm tra sức khỏe máy tính', { runCore: async intent => {
      assert.equal(intent, 'checkup'); reads++; return { version: 1, status: 'partial', result: sample };
    } }],
    ['Kiểm tra CPU RAM tiến trình', { readers: { checkup: {
      system: async () => { reads++; return { status: 'completed', cpu, memory }; }, processes: failure
    } } }]
  ]) {
    const reply = await ask(question, undefined, { ...adapters, structured: true, now: clock });
    assert.equal(reply.status, 'partial');
    assert.deepEqual(state(reply).facts.map(f => f.slice(0,3)), [['ram','tool',1],['cpu','tool',1]]);
    assert.deepEqual(state(reply).toolAt, { ram: startAt, cpu: startAt });
    const explained = await ask('Số đo này có nghĩa gì?', reply.session, { ...noReads, now: () => startAt + 5000 });
    assert.match(explained.display, /4 GiB.*92\.5%.*1970-01-01/su);
    assert.deepEqual(state(explained).toolAt, state(reply).toolAt);
  }
  assert.equal(reads, 2);
  const invalid = structuredClone(sample);
  invalid.measurements.system.cpu.status = 'failed';
  delete invalid.measurements.system.memory;
  const failureReply = await ask('Kiểm tra sức khỏe máy tính', undefined, { structured: true, now: clock,
    runCore: async () => ({ version: 1, status: 'failed', result: invalid }) });
  assert.equal(failureReply.status, 'failed');
  assert.deepEqual(state(failureReply).facts, []);
});

test('R11 · replay outside the window can branch a signed session without changing its scope', () => {
  const { reply: first } = stdin(start);
  const advance = stdin('npm error code ENOENT', first.session).reply;
  const replay = stdin('npm error code EPERM', first.session).reply;
  assert.equal(state(replay).id, state(advance).id);
  assert.equal(state(replay).scope, state(advance).scope);
  assert.equal(state(replay).turn, state(advance).turn);
  assert.deepEqual(events(replay).map(e => e.code), ['EPERM']);
  const cancelled = stdin('Bỏ nhiệm vụ', replay.session).reply;
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.session, undefined);
});

test('R03 · Node application labels and explicit exit records remain observations', async () => {
  const initial = await ask('Error [ERR_OPERATION_FIXTURE]: fixture only\n    at fixture.js:2:1');
  assertPartial(initial);
  assert.deepEqual(events(initial).map(e => [e.code, e.kind]), [['ERR_OPERATION_FIXTURE','application']]);
  const exit = await ask('Process exited with 127', initial.session, noReads);
  assert.deepEqual(events(exit).map(e => [e.code,e.kind]), [['ERR_OPERATION_FIXTURE','application'],['127','exit']]);
  assert.match(exit.display, /Mã thoát 127.*chưa đủ thông tin/isu);
  const system = await ask("Error: EPERM: operation not permitted, open 'fixture.json'", undefined, noReads);
  assertPartial(system);
  assert.deepEqual(events(system).map(e => [e.code,e.kind]), [['EPERM','system']]);
});

test('R04 · a code in a workspace path is path evidence', async () => {
  const first = await ask(start);
  const reply = await ask("Error: Cannot find module '@types/node'\nnpm error path apps/desktop/ENOENT.config"
    + '\nnpm error workspace apps/desktop', first.session, noReads);
  assert.deepEqual(events(reply).map(e => e.code), ['MODULE_NOT_FOUND']);
  assert.equal(events(reply)[0].signal, 'Cannot find module');
  assert.equal(events(reply)[0].source, 'user');
  assert.match(reply.display, /Dấu hiệu bạn cung cấp · Cannot find module.*phù hợp với MODULE_NOT_FOUND/u);
  assert.doesNotMatch(reply.display, /Mã được báo MODULE_NOT_FOUND/u);
  assert.equal(fact(events(reply)[0], 'path')[2], 'apps/desktop/ENOENT.config');
  assert.equal(fact(events(reply)[0], 'workspace')[2], 'apps/desktop');
});

test('R02 · a runtime reported on its own keeps project provenance across runs', async () => {
  const first = await ask('npm warn EBADENGINE', (await ask(start)).session);
  const hypothetical = await ask('Nên đổi sang Node 20 không?', first.session, noReads);
  assert.equal(state(hypothetical).environment, undefined);
  const changed = await ask('Tôi đã chuyển sang Node 20.', first.session, noReads);
  assert.deepEqual(state(changed).environment.runtime, ['user',3,'20']);
  const next = await ask('Error: Cannot find module "sharp"', changed.session, noReads);
  assert.deepEqual(state(next).environment.runtime, ['user',3,'20']);
  assert.equal(fact(events(next)[1], 'runtime'), undefined);
  assert.match(next.display, /lượt 3.*Node 20.*xác nhận runtime/isu);
  assert.equal(events(next)[0].status, 'open');
});

test('R05–R06 · directed correction and a newly observed environment', async () => {
  let reply = await ask('Error: connect ECONNREFUSED [2001:db8::9]:1234');
  const id = events(reply)[0].id;
  reply = await ask('Đính chính cổng là 4321.', reply.session, noReads);
  assert.equal(events(reply)[0].id, id);
  assert.deepEqual(fact(events(reply)[0], 'port'), ['port',2,'4321']);
  assert.match(reply.display, /đính chính.*\[2001:db8::9\]:4321/isu);
  reply = await ask('Next run reports ECONNREFUSED 192.0.2.80:65535.', reply.session, noReads);
  assert.equal(events(reply).length, 2);
  assert.equal(events(reply)[0].id, id);
  assert.deepEqual(fact(events(reply)[1], 'port'), ['port',3,'65535']);
  assert.match(reply.display, /Lỗi mới.*192\.0\.2\.80:65535/su);
  const notALog = await ask('Explain why a host and port are used in HTTP', reply.session, noReads);
  assert.deepEqual(events(notALog), events(reply));
});

test('R07 · valid legacy signatures are refused and oversized essential facts are preserved', async () => {
  const { reply: first } = stdin(start);
  const previous = structuredClone(first.session);
  previous.task.data.v = 1;
  delete previous.task.data.events;
  delete previous.task.data.active;
  previous.task.proof = createHmac('sha256', Buffer.from(key,'hex'))
    .update(JSON.stringify([previous.task.data, previous.context ?? null, previous.followUp ?? null])).digest('hex');
  const restarted = stdin(start, previous).reply;
  assert.notEqual(state(restarted).id, state(first).id);
  assert.match(restarted.display, /thiếu bằng chứng phiên/u);
  let current = first;
  let overflow = false;
  for (const code of ['ENOENT','EACCES','EPERM','EAI_AGAIN']) {
    const last = current;
    current = await ask('npm error code ' + code + '; path "' + '\\ổ'.repeat(32) + '"', current === first
      ? (await ask(start)).session : current.session, noReads);
    assert.ok(validTaskEnvelope(current.session?.task));
    if (/chưa được lưu vì giới hạn phiên/u.test(current.display)) {
      overflow = true;
      assert.deepEqual(events(current).slice(0, events(last).length), events(last));
      assert.equal(events(current).at(-1).code, code);
      assert.equal(fact(events(current).at(-1), 'path'), undefined);
      assert.ok(current.result.unrecorded.includes(code + ' / path'));
      assert.equal(state(current).reads, state(last).reads);
    }
  }
  assert.equal(overflow, true);
});

test('R09 · recalling a health note cannot trigger measurement on the next diagnosis', async () => {
  const initial = await ask(start);
  const note = { id: 'fixture', scope: 'personal', title: 'Mẫu RAM', excerpt: 'Quan sát cũ.', source: 'fixture.md',
    verification: 'unverified', updatedAt: '2020-01-01T00:00:00Z' };
  let reads = 0;
  const recall = await ask('Nhớ lại ghi chú về RAM', initial.session, { ...noReads, readers: {
    ...noReads.readers, memory: async ({ scope, query, recall }) => {
      reads++; return { matches: [note], retrieval: { scope, query, recall } };
    }
  } });
  assert.equal(recall.followUp?.wait, 'resume-topic');
  const repeats = await ask('Đo lại đi', recall.session, noReads);
  assert.equal(repeats.status, 'clarify');
  const returnToProject = await ask('npm error code ENOENT', repeats.session, noReads);
  assert.equal(state(returnToProject).id, state(initial).id);
  assert.equal(returnToProject.session.followUp, undefined);
  assert.equal(reads, 1);
});

test('R11 · a replay branches the multi-turn read budget but each branch still caps at twelve', async () => {
  let reads = 0;
  const adapters = { structured: true, readers: { diagnose: async () => {
    reads++; return { memory: { status: 'ok', availableBytes: 7, totalBytes: 12, usedBytes: 5 } };
  } } };
  let current = await ask('Chỉ đo RAM', undefined, adapters);
  const replay = current.session;
  for (let i = 1; i < 12; i++) current = await ask('Chỉ đo RAM', current.session, adapters);
  const stopped = await ask('Chỉ đo RAM', current.session, adapters);
  assert.equal(stopped.code, 'read-budget');
  assert.equal(state(stopped).reads, 12);
  const branch = await ask('Chỉ đo RAM', replay, adapters);
  assert.equal(state(branch).reads, 2);
  assert.equal(state(branch).id, state(stopped).id);
  assert.equal(reads, 13);
});

test('R12 · project step receipts distinguish performed, suggested, failed and cancelled', async () => {
  const initial = await ask(start);
  const known = await ask('Chẩn đoán vì sao npm báo ECONNREFUSED', initial.session, noReads);
  assert.equal(known.status, 'partial');
  assert.ok(known.result.steps.some(step => step.id === 'knowledge' && step.status === 'partial' && step.source === 'local-documents'));
  const competing = 'npm error ECONNREFUSED localhost:4317\nnpm warn EBADENGINE';
  const request = { question: competing, session: initial.session, localModel: true };
  const accepted = await conversation(request, { ...noReads, reasoner: async input => {
    const { evidence, hypothesis, id, missing } = input.checks[0];
    return { evidence, hypothesis, check:id, missing:[missing] };
  } });
  assert.deepEqual(accepted.result.steps.map(step => step.status), ['completed','proposed']);
  assert.equal(accepted.result.model.verified, false);
  assert.deepEqual(state(accepted).steps, [['reasoner','completed'],['check-listener','proposed']]);
  const failed = await conversation(request, { ...noReads, reasoner: () => { throw Error('fixture'); } });
  assert.equal(failed.status, 'partial');
  assert.deepEqual(state(failed).steps, [['reasoner','failed']]);
  const controller = new AbortController();
  const cancelled = await conversation(request, { ...noReads, signal: controller.signal, reasoner: async () => {
    controller.abort(); await delay(20); return null;
  } });
  assert.deepEqual(cancelled.result?.steps.map(step => step.status), ['cancelled']);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(state(cancelled).id, state(initial).id);
  assert.deepEqual(state(cancelled).events, state(accepted).events);
  assert.equal(state(cancelled).models, 1);
});
