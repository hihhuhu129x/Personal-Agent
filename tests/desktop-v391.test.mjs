import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { auditRealWorld } from '../benchmarks/desktop-v391-r.mjs';
import { conversation } from '../core/desktop-bridge.mjs';
import { desktopMemory } from '../core/knowledge/desktop-memory.mjs';
import { searchKnowledge } from '../core/knowledge/search.mjs';
import { memoryFact } from '../core/knowledge/personal-memory.mjs';
import { sensitiveKnowledge } from '../core/knowledge/sensitive.mjs';
import { runTask } from '../core/agent.mjs';
import { createOllamaBackend } from '../models/ollama-backend.mjs';
import { fixtureModel, fixtureRam, jsonReply, serveOllama, withOllamaMetadata } from './fixtures/ollama.mjs';
import { harmlessCases, notes, secretCases } from './fixtures/desktop-v391.mjs';
import { writeCapacityFixture } from './fixtures/v391-capacity.mjs';

const terminal = { title:'Terminal fixture', text:notes.terminal, source:'fixture', kind:'user-note', category:'preference' };
const savedNote = (text, extra = {}) => ({ ...terminal, title:'Marble fixture note', text,
  scope:'personal', verification:'unverified', expiresAt:null,
  id:'00000000-0000-4000-8000-000000000091', createdAt:'2026-01-01T00:00:00.000Z', updatedAt:'2026-01-01T00:00:00.000Z', ...extra });

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(),'pa-v391-'));
  t.after(() => rm(root, { recursive:true, force:true }));
  const memory = join(root,'memory');
  const directory = join(memory,'knowledge');
  const snapshot = join(directory,'records.json');
  return { root, memory, snapshot, request:packet => desktopMemory({version:1,...packet}, memory),
    read:options => searchKnowledge({ root:memory, scope:'personal', ...options }),
    seed:async records => {
      await mkdir(directory,{recursive:true});
      await writeFile(snapshot,JSON.stringify({schemaVersion:1,records}), { flag:'wx' });
    } };
}

test('R fixture asks match exact saved IDs, controlled templates and reader budget', async () => {
  const summary = await auditRealWorld('.');
  assert.equal(summary.cases.length, 13);
  for (const row of summary.cases) assert.deepEqual(row.failures, [], row.id);
  for (const item of summary.sensitive) assert.equal(item.blocked, true, item.id);
  assert.ok(summary.harmless.every(Boolean));
});

test('draft state has a distinct heading and cannot publish even on authorized memory lookup', async t => {
  const { read, snapshot } = await fixture(t);
  const reply = await conversation({ question:'Hãy nhớ rằng ' + notes.terminal }, { readers:{ memory:read } });
  assert.match(reply.display, /^Chuẩn bị ghi nhớ[\s\S]*Bản nháp · Chưa lưu/u);
  assert.doesNotMatch(reply.display, /Ghi chú đã lưu/u);
  assert.deepEqual(reply.result.budget, { steps:1, reads:1, modelCalls:0 });
  assert.equal(reply.result.memoryDraft.record.category, 'preference');
  await assert.rejects(readFile(snapshot), { code:'ENOENT' });
});

test('terminal transitions and deadline dates require a complete personal fact', () => {
  assert.deepEqual(memoryFact('Kể từ bây giờ, tôi ưu tiên sử dụng CMD thay cho PowerShell.'),
    { attribute:'terminal', subject:'terminal', value:'cmd' });
  assert.deepEqual(memoryFact('From now on I prefer PowerShell rather than Command Prompt.'),
    { attribute:'terminal', subject:'terminal', value:'powershell' });
  for (const note of ['dùng cả CMD và PowerShell', 'Ví dụ: tôi thích dùng CMD hơn PowerShell.',
    'Cho người khác, chuyển sang CMD thay PowerShell.', 'Chuyển sang dùng Command Prompt thay CMD.']) assert.equal(memoryFact(note), undefined);
  assert.deepEqual(memoryFact('Mục tiêu của Quartz390 Cloud là hoàn thành chậm nhất vào 9.1.2027.'),
    { attribute:'deadline', subject:'quartz390 cloud', value:'2027-01-09' });
  for (const date of ['31/02/2026','29/02/2026','00/12/2026','2026-13-10','01/01/0000','4/8-2026'])
    assert.notEqual(memoryFact('Mục tiêu Quartz390 là hoàn thành trước ngày ' + date)?.attribute, 'deadline');
});

test('prose secrets are withheld in legacy records, draft candidates and render, without rewriting the snapshot', async t => {
  const { request, seed, read, snapshot } = await fixture(t);
  const marker = secretCases[0].value;
  const old = savedNote(notes.terminal + ' ' + secretCases[0].text + ' ' + marker);
  await seed([old, savedNote(notes.terminal, { id:'00000000-0000-4000-8000-000000000092', title:'Terminal safe note' })]);
  const initial = await readFile(snapshot);
  const verifyHidden = result => {
    const output = JSON.stringify(result);
    assert.ok(!output.includes(marker), 'Credential appeared in a host response.');
    assert.ok(!output.includes(old.title), 'Hidden title appeared in a host response.');
  };
  const list = await request({ operation:'memory-list', query:'' });
  verifyHidden(list);
  assert.equal(list.result.withheld,1);
  assert.equal(list.result.records.find(item => item.id === old.id).title, 'Ghi chú bị ẩn');
  const show = await request({ operation:'memory-show', id:old.id });
  verifyHidden(show);
  assert.equal(show.status,'rejected');
  const searched = await request({ operation:'memory-list', query:'CMD' });
  verifyHidden(searched);
  assert.equal(searched.result.records.length,1);
  const lookup = await read({ query:'Marble fixture', recall:true });
  verifyHidden(lookup);
  assert.equal(lookup.withheld,1);
  assert.equal(lookup.matches.length,0);
  for (const question of ['Tôi thích dùng terminal nào?', 'Ghi nhớ: ' + notes.terminalChanged]) {
    const result = await conversation({ question, localModel:true }, {
      modelOptions:{ endpoint:'not-a-loopback-fixture' }, readers:{ memory:read }
    });
    verifyHidden(result);
    assert.ok(!JSON.stringify(result).includes(old.id));
  }
  for (const { id,text,value } of secretCases) {
    const query = text + ' ' + value;
    const drafted = await conversation({ question:'Ghi nhớ: ' + query }, { readers:{
      memory:() => assert.fail('Sensitive draft should not read memory')
    } });
    assert.equal(drafted.code,'sensitive-request',id);
    assert.ok(!JSON.stringify(drafted).includes(value),id);
    assert.equal(drafted.result?.memoryDraft,undefined);
    const saved = await request({ operation:'memory-save', record:{ ...terminal, text:query } });
    assert.equal(saved.status,'rejected',id);
    assert.match(saved.display,/nhạy cảm/u,id);
    assert.ok(!JSON.stringify(saved).includes(value),id);
  }
  assert.deepEqual(await readFile(snapshot),initial);
});

test('type descriptions can be saved and retrieved while a typed initializer remains sensitive', async t => {
  const { request, read } = await fixture(t);
  const text = harmlessCases[0];
  const draft = await conversation({ question:'Ghi nhớ: ' + text }, { readers:{ memory:read } });
  const record = draft.result.memoryDraft.record;
  const reply = await request({ operation:'memory-save', record });
  assert.equal(reply.status,'completed');
  const shown = await request({ operation:'memory-show', id:reply.result.id });
  assert.equal(shown.result.text,text);
  assert.equal((await read({ query:'TOKEN', recall:true })).matches[0].id,reply.result.id);
  assert.equal(sensitiveKnowledge('Biến TOKEN: string.'),false);
  for (const secret of ['Biến TOKEN: string = "synthetic-init-492"', "const TOKEN: string = 'synthetic-init'",
    'TOKEN: string.', 'Mật khẩu Wi-Fi là "string"', 'Wi-Fi password is set to Synthetic_17'])
    assert.equal(sensitiveKnowledge(secret),true);
});

test('legacy notes with detected prose credentials stay out of real backend requests to a mock server', async t => {
  const { root, memory, seed } = await fixture(t);
  const safe = savedNote('Marble runner handles diagnostic fixtures.', { scope:'agent' });
  const sample = secretCases[1];
  const secret = savedNote('Marble setup. ' + sample.text + ' ' + sample.value, {
    scope:'agent', title:'Marble hidden title', id:'00000000-0000-4000-8000-000000000093'
  });
  await seed([safe,secret]);
  const repo = join(root,'repo');
  await mkdir(repo);
  await writeFile(join(repo,'package.json'),'{"type":"module"}');
  const packets = [];
  const endpoint = await serveOllama(t,withOllamaMetadata(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    packets.push(JSON.parse(Buffer.concat(chunks)));
    const action = packets.length === 1 ? { type:'tool', name:'analyze', args:{} } : { type:'final', text:'Fixture.' };
    jsonReply(res,{ model:fixtureModel,done:true,done_reason:'stop',prompt_eval_count:150,eval_count:12,eval_duration:1e6,
      message:{ role:'assistant', content:JSON.stringify(action) } });
  }));
  const result = await runTask({ repository:repo, logDirectory:join(root,'logs'), kind:'manifest',
    backend:createOllamaBackend({ endpoint, model:fixtureModel, readAvailableBytes:fixtureRam }),
    memory:{ root:memory,scope:'agent',query:'Marble' } });
  assert.equal(result.status,'completed');
  assert.equal(packets.length,2);
  assert.match(JSON.stringify(packets[1]), /Marble runner handles diagnostic fixtures/u);
  for(const fragment of [sample.value,secret.title]) assert.ok(!JSON.stringify(packets).includes(fragment));
});

test('count and byte capacity refuse a normal write with the old message and exact prior snapshot', async t => {
  for (const scenario of ['Count','Bytes']) await t.test(scenario,async t => {
    const { root, request, snapshot } = await fixture(t);
    const { count, bytes } = await writeCapacityFixture(root,scenario);
    const prior = await readFile(snapshot);
    if (scenario === 'Count') assert.equal(count,128);
    else assert.ok(count < 128 && bytes < 1024 ** 2 && bytes > 1024 ** 2 - 310);
    const result = await request({ operation:'memory-save',record:terminal });
    assert.equal(result.status,'rejected');
    assert.match(result.display,/Kho Bộ nhớ đã đầy/u);
    assert.equal(result.result,undefined);
    assert.deepEqual(await readFile(snapshot),prior);
  });
});
