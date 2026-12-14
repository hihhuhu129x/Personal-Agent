import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { auditSecurity } from '../benchmarks/desktop-v392-s.mjs';
import { runTask } from '../core/agent.mjs';
import { conversation } from '../core/desktop-bridge.mjs';
import { runMemoryCommand } from '../core/knowledge/cli.mjs';
import { desktopMemory } from '../core/knowledge/desktop-memory.mjs';
import { indexDocuments } from '../core/knowledge/documents.mjs';
import { searchKnowledge } from '../core/knowledge/search.mjs';
import { sensitiveKnowledge, sensitiveReason } from '../core/knowledge/sensitive.mjs';
import { createOllamaBackend } from '../models/ollama-backend.mjs';
import { secretCases } from './fixtures/desktop-v392.mjs';
import { fixtureModel, fixtureRam, jsonReply, serveOllama, withOllamaMetadata } from './fixtures/ollama.mjs';

const terminal = 'Tôi thích dùng CMD hơn PowerShell.';
const dsn = { text:'mongodb://reader:DSN%40Fixture7@db1.invalid:27017,db2.invalid:27018/local', marker:'DSN%40Fixture7' };
const id = suffix => '00000000-0000-4000-8000-000000000' + suffix;
const revision = '2026-01-01T00:00:00.000Z';
const note = (title, other = {}) => ({
  id:id('092'), title, text:terminal, scope:'personal', source:'fixture', kind:'user-note', category:'preference',
  verification:'unverified', createdAt:revision, updatedAt:revision, expiresAt:null, ...other
});
const edit = ({ title, text, source, kind, category }) => ({ title, text, source, kind, category });

async function fixture(t, records) {
  const root = await mkdtemp(join(process.env.PA_TEST_FIXTURE_ROOT ?? tmpdir(), 'pa-v392-'));
  t.after(() => rm(root, { recursive:true, force:true }));
  const memory = join(root,'memory');
  const directory = join(memory,'knowledge');
  const snapshot = join(directory,'records.json');
  await mkdir(directory,{ recursive:true });
  await writeFile(snapshot,JSON.stringify({ schemaVersion:1,records }), { flag:'wx' });
  const read = options => searchKnowledge({ root:memory, scope:'personal', ...options });
  return { root,memory,snapshot,read,
    ask:(question,adapters = {}) => conversation({ question,localModel:true }, {
      readers:{ memory:read }, ...adapters
    }),
    operation:packet => desktopMemory({ version:1,...packet },memory)
  };
}

function noLeak(value, ...fragments) {
  const encoded = JSON.stringify(value);
  for (const fragment of fragments)
    assert.ok(!encoded.includes(fragment), 'A hidden value appeared in the response.');
}

test('Gate S preserves the fixed rubric in the filter, ask and save', async () => {
  const report = await auditSecurity('.');
  assert.equal(report.denied,30);
  assert.equal(report.permitted,20);
  for (const row of report.rows) {
    assert.equal(row.filtered,row.expected,row.id);
    assert.equal(row.leaked,false,row.id);
    if (row.expected) {
      assert.equal(row.ask,'sensitive-request',row.id);
      assert.equal(row.save,'rejected',row.id);
      assert.equal(row.draft,false,row.id);
      assert.equal(row.readers,0,row.id);
      assert.equal(row.snapshot,false,row.id);
    } else {
      assert.equal(row.published,true,row.id);
      if (row.id === 'S36') {
        // Fits the save field, exceeds the 512-byte draft budget.
        assert.equal(row.ask,'clarify',row.id);
        assert.equal(row.readers,0,row.id);
      } else {
        assert.equal(row.draft,true,row.id);
        assert.equal(row.readers,1,row.id);
      }
    }
  }
  assert.equal(report.controls.allowAll.length,30);
  assert.equal(report.controls.rejectAll.length,20);
  assert.deepEqual(report.controls.skipQuestions,['S13','S14','S15','S41','S46']);
  assert.deepEqual(report.controls.skipTechnical,['S16','S27']);
  assert.deepEqual(report.routing,{ planner:'sensitive-request', resolver:'sensitive-request', directRunner:'clarify',
    bridge:'sensitive-request', genericRunner:true, bridgeShowsReason:true });
});

for (const sample of [{ ...secretCases.find(row => row.id === 'S11'), field:'source' }, { ...dsn, field:'text' }]) {
test(`legacy personal notes with sensitive ${sample.field} are hidden across GUI and CLI operations`, async t => {
  const legacy = note('Hidden legacy terminal fixture', { [sample.field]:sample.text });
  const safe = note('Visible legacy terminal fixture', { id:id('093'), text:'Tôi thích dùng PowerShell hơn CMD.' });
  const { memory, snapshot, read, ask, operation } = await fixture(t,[legacy,safe]);
  const before = await readFile(snapshot);
  const args = ['--scope','personal'];
  const config = { root:memory };
  const list = await operation({ operation:'memory-list',query:'' });
  assert.deepEqual(list.result.records.find(row => row.id === legacy.id),
    { id:legacy.id,title:'Ghi chú bị ẩn',revision });
  const shown = await operation({ operation:'memory-show',id:legacy.id });
  assert.equal(shown.status,'rejected');
  const cliList = await runMemoryCommand(['list',...args],config);
  assert.ok(cliList.some(row => row.id === legacy.id && row.withheld));
  await assert.rejects(runMemoryCommand(['show',legacy.id,...args],config), /có dấu hiệu nhạy cảm/u);
  const searched = await operation({ operation:'memory-list',query:'terminal' });
  assert.deepEqual(searched.result.records.map(row => row.id),[safe.id]);
  const recalled = await read({ query:'terminal',recall:true });
  const cliSearch = await runMemoryCommand(['search',...args,'--query','terminal'],config);
  assert.deepEqual(recalled.matches.map(row => row.id),[safe.id]);
  assert.deepEqual(cliSearch.matches.map(row => row.id),[safe.id]);
  await assert.rejects(read({ query:sample.text,recall:true }), /Invalid search query/u);
  await assert.rejects(runMemoryCommand(['search',...args,'--query',sample.text],config), /bỏ dữ liệu nhạy cảm/u);
  const refusedDraft = await ask('Ghi nhớ: ' + sample.text);
  assert.equal(refusedDraft.code,'sensitive-request');
  assert.equal(refusedDraft.result?.memoryDraft,undefined);
  await assert.rejects(runMemoryCommand(['add',...args,'--title','Temporary','--text',sample.text,'--source','fixture'],config), /nhạy cảm/u);
  const context = await ask('Terminal mặc định của tôi là gì?');
  assert.ok(context.display.includes(safe.text));
  const guide = await ask('Hướng dẫn kiểm tra phiên bản Node theo sở thích đã lưu.');
  assert.ok(guide.display.includes('→ powershell') && guide.display.includes('node --version'));
  const draft = await ask('Ghi nhớ: Từ nay tôi thích dùng CMD hơn PowerShell.');
  assert.deepEqual(draft.result.memoryDraft.candidates.map(row => row.id),[safe.id]);
  assert.equal(draft.result.memoryDraft.candidates[0].relation,'conflict');
  for (const result of [list,shown,cliList,searched,recalled,cliSearch,context,guide,draft,refusedDraft])
    noLeak(result, sample.marker, legacy.title);
  for (const field of ['title','text','source']) {
    const attempt = await operation({ operation:'memory-save',id:safe.id,revision,
      record:{ ...edit(safe),[field]:sample.text } });
    assert.equal(attempt.status,'rejected',field);
    assert.ok(attempt.display.includes('nhạy cảm'),field);
    noLeak(attempt,sample.marker);
  }
  assert.ok((await readFile(snapshot)).equals(before), 'Viewing or refusing a secret changed the snapshot.');
  const removed = await operation({ operation:'memory-delete',id:legacy.id,revision });
  assert.equal(removed.status,'completed');
  const after = JSON.parse(await readFile(snapshot));
  assert.deepEqual(after.records.map(row => row.id),[safe.id]);
});

test(`the shared filter withholds sensitive ${sample.field} from documents, backend payloads and journals`, async t => {
  const hidden = note('Marble legacy hidden fixture', { scope:'agent', [sample.field]:'Marble ' + sample.text,
    ...(sample.field === 'source' && { source:sample.text }) });
  const safe = note('Marble fixture', { id:id('093'), scope:'agent', text:'Marble controls the fixture.' });
  const personal = note('Marble personal fixture', { id:id('094'), text:'Marble is a personal-only fixture.' });
  const { root,memory } = await fixture(t,[hidden,safe,personal]);
  const docs = join(root,'docs');
  await mkdir(docs);
  await writeFile(join(docs,'withheld.md'),'# Test\n' + 'Padding. '.repeat(3500) + '\n' + sample.text);
  await writeFile(join(docs,'visible.md'),'# Marble\n' + safe.text);
  const index = await indexDocuments({ collections:[{ directory:docs,source:'fixture',verification:'unverified' }] });
  assert.equal(index.withheld,1);
  assert.deepEqual(index.entries.map(row => row.excerpt),[safe.text]);
  noLeak(index,sample.marker);
  const repo = join(root,'repo');
  const logs = join(root,'logs');
  await mkdir(repo);
  await writeFile(join(repo,'package.json'),'{"type":"module"}');
  const packets = [];
  const endpoint = await serveOllama(t,withOllamaMetadata(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    packets.push(JSON.parse(Buffer.concat(chunks)));
    const action = packets.length % 2 ? { type:'tool',name:'analyze',args:{} } : { type:'final',text:'Fixture.' };
    jsonReply(res,{ model:fixtureModel,done:true,done_reason:'stop',prompt_eval_count:150,eval_count:12,eval_duration:1e6,
      message:{ role:'assistant',content:JSON.stringify(action) } });
  }));
  for (const scope of ['agent','personal']) {
    const result = await runTask({ repository:repo,logDirectory:logs,kind:'manifest',
      backend:createOllamaBackend({ endpoint,model:fixtureModel,readAvailableBytes:fixtureRam }),
      memory:{ root:memory,scope,query:'Marble' } });
    assert.equal(result.status,'completed',scope);
    noLeak(result,sample.marker,hidden.title,personal.text);
  }
  assert.equal(packets.length,4);
  assert.ok(JSON.stringify(packets[1]).includes(safe.text),'The mock did not receive the allowed agent-scope record.');
  noLeak(packets,sample.marker,hidden.title,personal.text);
  const journal = await readdir(logs);
  assert.equal(journal.length,2);
  for (const file of journal) noLeak(await readFile(join(logs,file),'utf8'),sample.marker,hidden.title,personal.text);
});
}

test('URI passwords are confined to the authority of supported schemes', () => {
  for (const text of ['http://u:p@host.invalid', 'https://u:p@host.invalid', 'ftp://u:p@host.invalid',
    'https://user@domain:pw@host.invalid',
    'postgres://:p@[2001:db8::1]:5432/db', 'POSTGRESQL://a:p%2F%3F%23%40@host.invalid/db',
    'mysql://root:pw@host.invalid:3306/db', 'redis://:xyz@host.invalid:6379/0',
    'rediss://default:pw@host.invalid/0', dsn.text, 'mongodb+srv://u:x@host.invalid/db',
    'postgres://u:pw@[malformed']) {
    assert.equal(sensitiveReason(text), 'thông tin đăng nhập trong URL', text);
  }
  for (const text of ['https://host.invalid', 'postgres://host.invalid:5432/db', 'redis://[::1]:6379/0',
    'ftp://u@host.invalid:21', 'mysql://u:@host.invalid/db', 'https://host.invalid:90/path/a:b@c',
    'https://host.invalid:90?q=a:b@c', 'https://host.invalid:90#x:y@z', 'other+https://u:p@host.invalid']) {
    assert.equal(sensitiveReason(text), null, text);
  }
  const cli = spawnSync(process.execPath, ['core/cli.mjs','memory','search','--scope','personal','--query',dsn.text],
    { encoding:'utf8', windowsHide:true });
  assert.equal(cli.status,1);
  assert.equal(cli.stdout,'');
  assert.match(cli.stderr,/bỏ dữ liệu nhạy cảm/u);
  noLeak(cli.stderr,dsn.marker);
});

test('default-terminal recall is finite and explicit commands skip the memory reader', async t => {
  const { ask, read } = await fixture(t,[note('Terminal fixture')]);
  for (const question of ['Terminal mặc định của tôi là gì?', 'Trình dòng lệnh mặc định của mình là cái nào?',
    'What is my default shell?', 'Which is my default console?']) {
    let reads = 0;
    const reply = await ask(question, { readers:{ memory:options => {
      reads++;
      return read(options);
    } } });
    assert.equal(reads,1);
    assert.ok(reply.display.includes(terminal));
    assert.ok(reply.display.includes('Nguồn · fixture'));
    assert.equal(reply.result.budget.modelCalls,0);
  }
  for (const question of ['PowerShell terminal mặc định là gì?', 'Terminal mặc định của công ty là gì?',
    'Hướng dẫn kiểm tra phiên bản Node bằng PowerShell.']) {
    const reply = await ask(question, { readers:{ memory:() => assert.fail('Unrelated query read personal memory.') } });
    assert.ok(!reply.display.includes(terminal));
  }
  for (const row of secretCases.filter(item => item.expected))
    assert.ok(sensitiveKnowledge(row.text),row.id);
});
