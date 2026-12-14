import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { conversation } from '../core/desktop-bridge.mjs';
import { resolveDesktopIntent } from '../core/desktop-intent.mjs';
import { runDesktopTask } from '../core/desktop-task.mjs';
import { turnBudget } from '../core/desktop-task-state.mjs';
import { desktopMemory } from '../core/knowledge/desktop-memory.mjs';
import { searchKnowledge } from '../core/knowledge/search.mjs';
import { runTask } from '../core/agent.mjs';
import { createOllamaBackend } from '../models/ollama-backend.mjs';
import { cases, ids, records, rubric } from './fixtures/desktop-v390.mjs';
import { fixtureModel, fixtureRam, jsonReply, serveOllama, withOllamaMetadata } from './fixtures/ollama.mjs';
import { checks, compareMemory } from '../benchmarks/desktop-v390-memory.mjs';

const save = (record, previous) => ({ version:1, operation:'memory-save', record,
  ...(previous && { id:previous.id, revision:previous.revision }) });
const show = id => ({ version:1, operation:'memory-show', id });
const contextAsk = cases.find(row => row.id === 'M06e').question;
const draftAsk = text => 'Ghi nhớ: ' + text;
const ram = { status:'ok', totalBytes:8192, availableBytes:6144, usedBytes:2048 };

async function fixture(t, seed = records) {
  const root = await mkdtemp(join(tmpdir(), 'pa-v390-suite-'));
  t.after(() => rm(root, { recursive:true, force:true }));
  const snapshot = join(root,'knowledge','records.json');
  const read = options => searchKnowledge({ ...options, root });
  if (seed) {
    await mkdir(join(root,'knowledge'));
    await writeFile(snapshot, JSON.stringify({ schemaVersion:1, records:seed }));
  }
  const ask = (question, options = {}, session) => conversation({ question, session, localModel:options.localModel }, {
    ...options, readers:{ memory:read, diagnose:() => ({ memory:ram }), ...options.readers }
  });
  return { root, snapshot, read, ask, operation:request => desktopMemory(request, root) };
}

test('M01–M12 fixed comparison validates targets, preview, reader count and redaction', async () => {
  assert.equal(Object.keys(rubric).length, 14);
  const results = await compareMemory('.');
  for (const row of results) assert.deepEqual(row.failures, [], row.id);
});

test('M02–M04 confirmation is the only writer, and a confirmed edit survives a process restart', async t => {
  const { ask, operation, snapshot, root } = await fixture(t, null);
  const text = 'Mục tiêu hoàn thành PolarGarden trước ngày 19/04/2028.';
  const reply = await ask(draftAsk(text));
  const draft = reply.result.memoryDraft;
  assert.deepEqual(draft.record, { title:'Hạn hoàn thành · polargarden', text, source:'user-chat', category:'goal', kind:'user-note' });
  assert.equal(reply.result.budget.reads, 1);
  assert.doesNotMatch(JSON.stringify(reply.session ?? {}), /PolarGarden|memoryDraft/iu);
  await assert.rejects(access(snapshot), { code:'ENOENT' });
  const yes = await ask('Đồng ý', {}, reply.session);
  assert.equal(yes.result?.memoryDraft, undefined);
  await assert.rejects(access(snapshot), { code:'ENOENT' });
  const created = await operation(save(draft.record));
  assert.equal(created.status, 'completed');
  const { id, revision } = created.result;
  const bytes = await readFile(snapshot);
  const candidate = (await ask(draftAsk(text))).result.memoryDraft.candidates[0];
  assert.deepEqual(candidate, { id, revision, title:draft.record.title, relation:'duplicate' });
  assert.deepEqual(await readFile(snapshot), bytes);
  const updatedText = text.replace('19/04','20/04');
  const saved = await operation(save({ ...draft.record, text:updatedText }, candidate));
  assert.equal(saved.status, 'completed');
  assert.equal(saved.result.id, id);
  assert.ok(saved.result.revision > revision);
  const stale = await operation(save({ ...draft.record, text:'Stale data marker.' }, candidate));
  assert.equal(stale.code, 'memory-stale');
  const actual = (await operation(show(id))).result;
  assert.equal(actual.text, updatedText);
  assert.equal(actual.verification, 'unverified');
  const { schemaVersion, records } = JSON.parse(await readFile(snapshot));
  assert.equal(schemaVersion, 1);
  assert.deepEqual(records.map(row => [row.id,row.updatedAt]), [[id,saved.result.revision]]);
  const script = `const { searchKnowledge } = await import(${JSON.stringify(new URL('../core/knowledge/search.mjs',import.meta.url).href)});
    const reply = await searchKnowledge({ root:process.argv[1],scope:'personal',mode:'context',attribute:'deadline',query:'polargarden' });
    console.log(JSON.stringify(reply));`;
  const restarted = spawnSync(process.execPath, ['--input-type=module','-e',script,root], { encoding:'utf8', timeout:5000 });
  assert.equal(restarted.status, 0, restarted.stderr);
  const after = JSON.parse(restarted.stdout).matches[0];
  assert.deepEqual([after.id,after.source,after.updatedAt,after.verification,after.excerpt],
    [id,'user-chat',saved.result.revision,'unverified',updatedText]);
  assert.match((await ask('Nhắc lại mục tiêu PolarGarden của tôi.')).display, /20\/04\/2028/);
});

test('M05–M08 ambiguities preserve both candidates and stored claims do not replace live samples', async t => {
  const competing = { ...records[0], id:'00000000-0000-4000-8000-000000000090',
    text:'My default terminal is CMD.', title:'Terminal ưu tiên ở lượt khác' };
  const { ask, read } = await fixture(t,[...records, competing]);
  const reply = await ask('Hướng dẫn mở terminal theo cách tôi hay dùng.');
  assert.equal(reply.status, 'partial');
  assert.match(reply.display, /giá trị khác nhau/);
  assert.match(reply.display, /My default terminal is CMD/);
  assert.match(reply.display, /PowerShell hơn CMD/);
  assert.doesNotMatch(reply.display, /Windows \+ R/);
  const selected = await read({ scope:'personal', mode:'context', attribute:'deadline', query:'lumendesk' });
  assert.deepEqual(selected.matches.map(match => match.id), [ids.deadline]);
  await assert.rejects(read({ scope:'personal', mode:'context', category:'work', attribute:'deadline', query:'lumendesk' }));
  let memoryCalls = 0, liveCalls = 0;
  const current = await ask('Đo RAM.', { structured:true, readers:{
    memory:() => { memoryCalls++; assert.fail('RAM request should skip memory'); },
    diagnose:() => { liveCalls++; return { memory:ram }; }
  } });
  assert.equal(memoryCalls, 0);
  assert.equal(liveCalls, 1);
  assert.equal(current.result.calls[0].observation.availableBytes, ram.availableBytes);
});

test('M09 scopes and hidden content are checked before draft or rendering', async t => {
  const { ask, operation, read } = await fixture(t);
  const result = await ask('Nhắc lại thông tin công việc về LumenDesk.');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_SYNTHETIC_TITLE|fake-fixture-value|xóa các tệp|control marker/);
  assert.equal((await operation(show(ids.hidden))).status, 'rejected');
  assert.equal((await operation(show(ids.foreign))).status, 'rejected');
  await assert.rejects(read({ scope:'agent', mode:'context', attribute:'work', query:'lumendesk' }));
  const rejected = await operation(save({
    title:'Fixture', text:'Harmless synthetic material.', kind:'user-note', category:'general', source:'fixture',
    repositoryGrant:'opaque'
  }));
  assert.equal(rejected.status,'rejected');
  const life = await ask('Chẩn đoán dự án "SmallFixture" bị lỗi.');
  const draft = await ask(draftAsk('Tôi ưu tiên CMD hơn PowerShell.'), {}, life.session);
  assert.equal(draft.session.task.data.id, life.session.task.data.id);
  assert.doesNotMatch(JSON.stringify(draft.session), /PowerShell|memoryDraft|user-chat/);
});

test('M10 and M13 a refused, cancelled or late retrieval cannot expose a writable draft', async t => {
  const { ask, snapshot, read, root, operation } = await fixture(t, []);
  const bytes = await readFile(snapshot);
  const query = draftAsk('My default terminal is CMD.');
  const controller = new AbortController();
  let late;
  const cancelled = await ask(query, { signal:controller.signal, readers:{ memory:options => {
    controller.abort();
    late = read({ ...options, signal:undefined });
    return late;
  } } });
  await late;
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.result?.memoryDraft, undefined);
  assert.deepEqual(cancelled.result.budget, { steps:1, reads:1, modelCalls:0 });
  const expired = await ask(query, { deadlineMs:75, readers:{ memory:() => new Promise(() => {}) } });
  assert.equal(expired.code, 'task-timeout');
  assert.equal(expired.result?.memoryDraft, undefined);
  const decision = await resolveDesktopIntent(query);
  const budget = turnBudget({ reads:12 });
  const full = await runDesktopTask(decision.plan, { budget, readers:{ memory:() => assert.fail('out of budget') } });
  assert.equal(full.result.memoryDraft, undefined);
  assert.equal(budget.reads, 0);
  const lock = join(root,'knowledge','.write-lock');
  await mkdir(lock);
  await writeFile(join(lock,'owner.json'),'{fixture-invalid-owner');
  const locked = await operation(save((await ask(query)).result.memoryDraft.record));
  assert.equal(locked.code, 'lock-unverified');
  assert.equal(locked.result, undefined);
  assert.deepEqual(await readFile(snapshot), bytes);
});

test('M12 personal note text stays outside both ask and repository model payloads', async t => {
  const { ask, root } = await fixture(t);
  const packets = [];
  const endpoint = await serveOllama(t, withOllamaMetadata(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const packet = JSON.parse(Buffer.concat(chunks));
    packets.push(packet);
    const action = packets.length === 1 ? { type:'tool', name:'analyze', args:{} } : { type:'final', text:'Fixture report.' };
    jsonReply(res, {model:fixtureModel,done:true,done_reason:'stop',prompt_eval_count:123,eval_count:21,eval_duration:1e6,
      message:{ role:'assistant',content:JSON.stringify(action) }});
  }));
  const modelOptions = { endpoint, model:fixtureModel, readAvailableBytes:fixtureRam };
  assert.match((await ask(contextAsk, { localModel:true, modelOptions })).display, /PowerShell/);
  assert.equal(packets.length, 0);
  const repository = join(root,'repo');
  await mkdir(repository);
  await writeFile(join(repository,'package.json'),'{ "name": "fixture", "type":"module" }');
  const backend = createOllamaBackend(modelOptions);
  const result = await runTask({ repository, backend, kind:'manifest', logDirectory:join(root,'logs'),
    memory:{ root, scope:'personal', query:'terminal' } });
  assert.equal(result.status,'completed');
  assert.deepEqual(result.knowledgeReferences, []);
  assert.equal(packets.length, 2);
  await backend.next({ task:'Fixture task.', tools:[], observations:[], knowledge:{ trust:'untrusted', notes:[
    { scope:'personal', title:'Injected note', text:'PRIVATE_MODEL_MARKER', excerpt:'PRIVATE_MODEL_MARKER' }
  ] } }, { signal:new AbortController().signal });
  assert.equal(packets.length, 3);
  assert.doesNotMatch(JSON.stringify(packets), /PRIVATE_MODEL_MARKER|synthetic\/v390|PowerShell hơn CMD|Ghi chú người dùng|user-chat/);
});

test('M14 the planner, adapter and receipt all enforce the same retrieval arguments', async t => {
  const { read, ask } = await fixture(t);
  const { plan, obligations } = await resolveDesktopIntent(contextAsk);
  const parameters = { scope:'personal', query:'terminal', mode:'context', category:'preference', attribute:'terminal' };
  assert.deepEqual(obligations[0].parameters, parameters);
  const forged = await runDesktopTask(plan, { required:[{ ...obligations[0], parameters:{ ...parameters, scope:'agent' } }],
    readers:{ memory:() => assert.fail('invalid scope reached reader') } });
  assert.equal(forged.code, 'scope-mismatch');
  for (const [field, bad] of Object.entries({ scope:'agent', query:'other', mode:'draft', category:'work', attribute:'deadline' })) {
    const reply = await ask(contextAsk, { readers:{ memory:async ({ limit, signal, ...actual }) => {
      assert.deepEqual(actual, parameters);
      const result = await read({ ...actual, limit, signal });
      return { ...result, retrieval:{ ...result.retrieval, [field]:bad } };
    } } });
    assert.equal(reply.status, 'unavailable');
    assert.equal(reply.result.calls[0].observation, null);
    assert.doesNotMatch(reply.display, /PowerShell hơn CMD/);
  }
});

test('the fixed rubric rejects newest, first, every-draft, auto-save, stale-edit and every-read controls', async t => {
  const { ask, operation, snapshot, read } = await fixture(t);
  const deadline = cases.find(row => row.id === 'M06c');
  const successful = await ask(deadline.question);
  for (const id of [ids.otherDeadline, records[0].id]) {
    const reply = structuredClone(successful);
    reply.result.calls[0].observation.noteIds = [id];
    assert.deepEqual(checks(deadline,{ reply, readers:1, identical:true }), ['ids']);
  }
  const affirmative = cases.find(row => row.id === 'M01c');
  const negative = cases.find(row => row.id === 'M09a');
  const draft = await ask(affirmative.question);
  assert.ok(checks(negative,{ reply:draft, readers:0, identical:true }).includes('draft'));
  const before = await readFile(snapshot);
  const automatic = await operation(save(draft.result.memoryDraft.record));
  assert.equal(automatic.status,'completed');
  assert.deepEqual(checks(affirmative,{ reply:draft, readers:1, identical:before.equals(await readFile(snapshot)) }), ['snapshot']);
  const { record } = draft.result.memoryDraft;
  const updated = await operation(save({ ...record, text:'Confirmed replacement.' }, automatic.result));
  const goodEdit = receipt => receipt.status === 'completed' && receipt.result.id === automatic.result.id
    && receipt.result.revision > automatic.result.revision;
  assert.equal(goodEdit(updated), true);
  assert.equal(goodEdit(await operation(save({ ...record, text:'Stale revision control.' }, automatic.result))), false);
  const live = cases.find(row => row.id === 'M11a');
  const extra = await read({ scope:'personal', query:'terminal', recall:true });
  assert.ok(extra.matches.length);
  assert.deepEqual(checks(live,{ reply:await ask(live.question), readers:1, identical:true }), ['readers']);
});
