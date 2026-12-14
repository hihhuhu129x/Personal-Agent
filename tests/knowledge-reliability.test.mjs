import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { editKnowledge, readKnowledge } from '../core/knowledge/store.mjs';
import { desktopMemory } from '../core/knowledge/desktop-memory.mjs';
import { searchKnowledge } from '../core/knowledge/search.mjs';
import { indexDocuments, findPassages } from '../core/knowledge/documents.mjs';
import { knowledgeText, queryKnowledge } from '../core/knowledge/answer.mjs';
import { sensitiveKnowledge } from '../core/knowledge/sensitive.mjs';

const scope = 'personal';
const store = new URL('../core/knowledge/store.mjs', import.meta.url).href;
const change = title => ({ title, text: 'Fixture ' + title, source: 'test', kind: 'user-note', category: 'work' });
const edit = (root, title) => editKnowledge({ root, scope, change: change(title) });

async function fixture(t) {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'pa-v312-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const fixtureBirth = String.raw`
if (birthMode === 'unavailable' || birthMode === 'fixed') {
  const invoke = promisify(cp.execFile);
  const read = fs.readFile;
  const bootId = '12345678-1234-4123-8123-123456789abc';
  const stamp = pid => String(638970000000000000n + BigInt(pid));
  const mock = () => {};
  mock[promisify.custom] = async (binary, args, options) => {
    const match = /^\[Diagnostics\.Process\]::GetProcessById\((\d+)\)\.StartTime\.ToUniversalTime\(\)\.Ticks$/.exec(args?.at(-1));
    if (match && birthMode === 'fixed') return { stdout: stamp(match[1]), stderr: '' };
    if (match) {
      throw Object.assign(Error('Fixture process birth timeout'), { killed: true, signal: 'SIGTERM' });
    }
    return invoke(binary, args, options);
  };
  cp.execFile = mock;
  fs.readFile = async (file, ...options) => {
    if (birthMode === 'fixed' && file === '/proc/sys/kernel/random/boot_id') return bootId;
    const match = typeof file === 'string' && /^\/proc\/(\d+)\/stat$/.exec(file);
    if (match && birthMode === 'fixed') return match[1] + ' (fixture) S ' + '0 '.repeat(18) + stamp(match[1]);
    if (match) {
      throw Object.assign(Error('Fixture process stat unavailable'), { code: 'EACCES' });
    }
    return read(file, ...options);
  };
}
`;

const worker = [
  "import fs from 'node:fs/promises'; import path from 'node:path'; import { syncBuiltinESMExports } from 'node:module';",
  "import cp from 'node:child_process'; import { promisify } from 'node:util';",
  'const [store,root,title,mode,birthMode]=process.argv.slice(1);',
  fixtureBirth,
  "const rename=fs.rename; const open=fs.open; let paused=false;",
  "if(mode==='snapshot-conflict') fs.open=async(file,flags,...rest)=>{",
  "  const handle=await open(file,flags,...rest);",
  "  if(flags==='wx'&&file.endsWith('.tmp')) {const sync=handle.sync.bind(handle);handle.sync=async()=>{",
  "    await sync(); const target=path.join(path.dirname(file),'records.json');",
  "    await fs.appendFile(target,' ');",
  "  };} return handle;",
  "};",
  "const pause=()=>new Promise(resolve=>{process.once('message',resolve); process.send({phase:'paused'});});",
  "fs.rename=async(a,b)=>{const snapshot=path.basename(b)==='records.json';",
  "  if(mode==='snapshot-write-blocked'&&snapshot) throw Object.assign(new Error('Fixture blocked snapshot publish'),{code:'EBUSY'});",
  "  if(mode==='release'&&!paused&&path.basename(b).startsWith('.write-owner-')){paused=true;throw Object.assign(new Error('Transient release fixture'),{code:'EPERM'})}",
  "  if(!paused&&(mode==='before'&&snapshot||mode==='recover'&&path.basename(b).startsWith('.write-abandoned-'))){paused=true;await pause();}",
  "  const result=await rename(a,b); if(!paused&&mode==='after'&&snapshot){paused=true;await pause();}return result;};",
  "syncBuiltinESMExports(); const {editKnowledge}=await import(store);",
  "try{const note=await editKnowledge({root,scope:'personal',change:{title,text:'Fixture '+title,source:'test'}});",
  "  process.send({phase:'done',id:note.id},()=>process.disconnect());",
  "}catch(error){process.send({phase:'done',code:error.code??'unknown',message:error.message},()=>process.disconnect());}"
].join('\n');

function writer(t, root, title, mode = '', birthMode = '') {
  const child = spawn(process.execPath, ['--input-type=module', '-e', worker, store, root, title, mode, birthMode],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exit = once(child, 'exit');
  const paused = Promise.withResolvers();
  const done = Promise.withResolvers();
  const closed = exit.then(([code, signal]) => ({ phase: 'exit', code, signal }));
  child.on('message', message => (message.phase === 'paused' ? paused : done).resolve(message));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  });
  return {
    child,
    paused: Promise.race([paused.promise, closed]),
    done: Promise.race([done.promise, closed]),
    async resume() { child.send('continue'); await exit; return done.promise; },
    async kill() { child.kill('SIGKILL'); await exit; }
  };
}

const knowledge = root => path.join(root, 'knowledge');
const ownerFile = root => path.join(knowledge(root), '.write-lock', 'owner.json');
const owner = async root => JSON.parse(await readFile(ownerFile(root), 'utf8'));
const titles = async root => (await readKnowledge({ root, scope })).map(note => note.title).sort();

test('a long suspended live writer retains the lock and resumes without lost acknowledgements', { timeout: 15000 }, async t => {
  const root = await fixture(t);
  await edit(root, 'Before');
  const first = writer(t, root, 'First', 'before');
  assert.equal((await first.paused).phase, 'paused');
  const original = await readFile(ownerFile(root));
  const when = new Date(Date.now() - 60_000);
  await utimes(ownerFile(root), when, when);
  await utimes(path.dirname(ownerFile(root)), when, when);
  const start = performance.now();
  const second = await writer(t, root, 'Second').done;
  assert.ok(['lock-active', 'lock-unverified'].includes(second.code), JSON.stringify(second));
  assert.ok(performance.now() - start < 6500);
  assert.deepEqual(await readFile(ownerFile(root)), original);
  assert.deepEqual(await titles(root), ['Before']);
  assert.ok((await first.resume()).id);
  assert.ok((await writer(t, root, 'Second').done).id);
  assert.deepEqual(await titles(root), ['Before', 'First', 'Second']);
});

async function assertInterruptedRecovery(t, birthMode) {
  const integration = { valid:0, unavailable:0 };
  for (const mode of ['before', 'after']) {
    const root = await fixture(t);
    const prior = await edit(root, 'Prior');
    const snapshot = path.join(knowledge(root), 'records.json');
    const priorBytes = await readFile(snapshot);
    const interrupted = writer(t, root, 'Interrupted', mode, birthMode);
    assert.equal((await interrupted.paused).phase, 'paused');
    const marker = await readFile(ownerFile(root));
    const current = JSON.parse(marker);
    assert.equal(current.pid, interrupted.child.pid);
    // A valid v1 marker can omit a verified start time. While that PID is
    // live, the marker must still prevent acquisition by other writers.
    if (birthMode === 'unavailable' || birthMode === 'fixed') {
      const expected = birthMode === 'fixed' ? 'lock-active' : 'lock-unverified';
      if (birthMode === 'fixed') assert.equal(current.birth, fixedIdentity(current.pid));
      else assert.equal(current.birth, null);
      const snapshotAtPause = await readFile(snapshot);
      const contender = await writer(t, root, 'Must not publish', '', birthMode).done;
      assert.equal(contender.code, expected, JSON.stringify(contender));
      assert.deepEqual(await readFile(ownerFile(root)), marker);
      assert.deepEqual(await readFile(snapshot), snapshotAtPause);
    } else if (current.birth !== null) {
      const format = process.platform === 'win32' ? /^windows:\d{15,19}$/u : /^linux:[a-f0-9-]{36}:\d+$/u;
      assert.match(current.birth, format);
      integration.valid++;
    } else {
      integration.unavailable++;
    }
    await interrupted.kill();
    assert.equal((await interrupted.done).phase, 'exit');
    const survivingBytes = await readFile(snapshot);
    if (mode === 'before') assert.deepEqual(survivingBytes, priorBytes);
    assert.deepEqual(await titles(root), mode === 'before' ? ['Prior'] : ['Interrupted', 'Prior']);
    const surviving = JSON.parse(survivingBytes).records;
    assert.deepEqual(surviving.find(record => record.id === prior.id), prior);
    const recovered = await writer(t, root, 'After restart', '', birthMode).done;
    assert.ok(recovered.id, JSON.stringify(recovered));
    const final = (await readKnowledge({ root, scope })).sort((a, b) => a.title.localeCompare(b.title));
    assert.deepEqual(final.map(note => note.title),
      mode === 'before' ? ['After restart', 'Prior'] : ['After restart', 'Interrupted', 'Prior']);
    assert.equal(final[0].id, recovered.id);
    assert.deepEqual(final.slice(1), [...surviving].sort((a, b) => a.title.localeCompare(b.title)));
    const retired = path.join(knowledge(root), '.write-abandoned-' + current.token);
    assert.deepEqual(await readdir(retired), ['owner.json']);
    assert.deepEqual(await readFile(path.join(retired, 'owner.json')), marker);
    assert.equal((await readdir(knowledge(root))).some(name => name.endsWith('.tmp') || name === '.write-lock'), false);
  }
  if (birthMode === 'system') t.diagnostic('Unmocked writer identity · valid ' + integration.valid
    + ', unavailable ' + integration.unavailable + ' of 2 markers, with real process exit and snapshot recovery.');
}

const identitySupported = ['win32', 'linux'].includes(process.platform);
function fixedIdentity(pid) {
  const prefix = process.platform === 'win32' ? 'windows:' : 'linux:12345678-1234-4123-8123-123456789abc:';
  return prefix + String(638970000000000000n + BigInt(pid));
}

test('before and after publication, a killed writer leaves either the old or the complete new snapshot', { timeout: 15000 }, async t => {
  await assertInterruptedRecovery(t, 'system');
});

test('a writer with unavailable birth retains its live lock and recovers safely after death', { timeout: 15000 }, async t => {
  await assertInterruptedRecovery(t, 'unavailable');
});

test('a verified birth keeps the live writer in ownership before and after publication', {
  timeout: 15000, skip: !identitySupported
}, async t => {
  await assertInterruptedRecovery(t, 'fixed');
});

test('a delayed recovery cannot rename the lock of a writer that recovered first', { timeout: 17000 }, async t => {
  const root = await fixture(t);
  const dead = writer(t, root, 'Aborted', 'before');
  assert.equal((await dead.paused).phase, 'paused');
  await dead.kill();

  const delayed = writer(t, root, 'Delayed', 'recover');
  assert.equal((await delayed.paused).phase, 'paused');
  const first = writer(t, root, 'Recovered', 'before');
  assert.equal((await first.paused).phase, 'paused');
  const newOwner = await owner(root);
  const result = await delayed.resume();
  assert.ok(['lock-active', 'lock-unverified'].includes(result.code), JSON.stringify(result));
  assert.deepEqual(await owner(root), newOwner);
  assert.ok((await first.resume()).id);
  assert.ok((await writer(t, root, 'Delayed').done).id);
  assert.deepEqual(await titles(root), ['Delayed', 'Recovered']);
});

test('repeated recovery collisions observe the same bounded deadline', { timeout: 12000 }, async t => {
  const root = await fixture(t);
  const dead = writer(t, root, 'Aborted', 'before');
  assert.equal((await dead.paused).phase, 'paused');
  const current = await owner(root);
  await dead.kill();
  const retired = path.join(knowledge(root), '.write-abandoned-' + current.token);
  await mkdir(retired);
  await writeFile(path.join(retired, 'owner.json'), JSON.stringify(current));
  const start = performance.now();
  const result = await writer(t, root, 'Blocked').done;
  assert.equal(result.code, 'lock-recovery-blocked');
  assert.ok(performance.now() - start < 6500);
  assert.deepEqual(await owner(root), current);
  assert.deepEqual(await titles(root), []);
});

test('concurrent independent writers leave every acknowledged record readable', { timeout: 16000 }, async t => {
  const root = await fixture(t);
  const names = ['One', 'Two', 'Three', 'Four', 'Five'];
  const workers = names.map(title => writer(t, root, title).done);
  const results = await Promise.all(workers);
  if (process.env.PA_WRITER_AUDIT_FILE) {
    const snapshot = await readFile(path.join(knowledge(root), 'records.json'));
    const records = await readKnowledge({ root, scope });
    await writeFile(process.env.PA_WRITER_AUDIT_FILE, JSON.stringify({
      receipts: results.map((result, index) => ({ title: names[index], ...result })),
      snapshot: snapshot.toString('utf8'),
      readable: records.map(({ id, title }) => ({ id, title }))
    }, null, 2), { flag: 'wx' });
    for (const [index, result] of results.entries()) {
      if (result.id) assert.ok(records.some(note => note.id === result.id && note.title === names[index]));
      if (result.code === 'lock-unverified') assert.ok(records.every(note => note.title !== names[index]));
    }
  }
  assert.ok(results.every(result => result.id), JSON.stringify(results));
  assert.deepEqual(await titles(root), ['Five', 'Four', 'One', 'Three', 'Two']);
});

test('snapshot conflict and blocked replacement give distinct Vietnamese guidance without overwriting records', {
  timeout: 15000
}, async t => {
  const messages = {
    'snapshot-conflict': 'Chưa lưu vì không xác nhận được Bộ nhớ còn ở phiên bản ban đầu. Hãy mở lại danh sách trước khi thử lại.',
    'snapshot-write-blocked': 'Chưa lưu vì Windows hoặc hệ tệp đang chặn việc cập nhật Bộ nhớ. Hãy kiểm tra danh sách rồi thử lại.'
  };
  for (const [code, message] of Object.entries(messages)) {
    const root = await fixture(t);
    const confirmed = await edit(root, 'Confirmed');
    const snapshot = path.join(knowledge(root), 'records.json');
    const before = await readFile(snapshot);
    const result = await writer(t, root, 'Must not overwrite', code, 'fixed').done;
    assert.deepEqual(result, { phase: 'done', code, message });
    assert.deepEqual(await readKnowledge({ root, scope }), [confirmed]);
    assert.deepEqual(await readFile(snapshot), code === 'snapshot-conflict' ? Buffer.concat([before, Buffer.from(' ')]) : before);
    assert.deepEqual(await readdir(knowledge(root)), ['records.json']);
  }
});

test('a transient refusal to rename the lock does not invalidate an already published save', { timeout: 12000 }, async t => {
  const root = await fixture(t);
  assert.ok((await writer(t, root, 'Published', 'release').done).id);
  await assert.rejects(lstat(path.dirname(ownerFile(root))), { code: 'ENOENT' });
  assert.ok((await writer(t, root, 'Next').done).id);
  assert.deepEqual(await titles(root), ['Next', 'Published']);
});

test('a recorded birth mismatch is recoverable even when the reused PID is live', {
  timeout: 15000, skip: !identitySupported
}, async t => {
  const root = await fixture(t);
  const saved = await edit(root, 'Confirmed before reuse');
  const snapshot = path.join(knowledge(root), 'records.json');
  const before = await readFile(snapshot);
  const live = writer(t, root, 'Holding', 'before', 'fixed');
  assert.equal((await live.paused).phase, 'paused');
  const current = await owner(root);
  assert.equal(current.birth, fixedIdentity(live.child.pid));
  await live.kill();
  // Use a real living PID with a different recorded start time. The fixture
  // represents a previous incarnation without forcing the OS to reuse a PID.
  const holderRoot = await fixture(t);
  const replacement = writer(t, holderRoot, 'Different process', 'before', 'fixed');
  assert.equal((await replacement.paused).phase, 'paused');
  const actual = await owner(holderRoot);
  assert.equal(actual.birth, fixedIdentity(replacement.child.pid));
  const sameBirthMarker = Buffer.from(JSON.stringify({ ...current, pid: actual.pid, birth: actual.birth }));
  await writeFile(ownerFile(root), sameBirthMarker);
  assert.equal((await writer(t, root, 'Matching live PID', '', 'fixed').done).code, 'lock-active');
  assert.deepEqual(await readFile(ownerFile(root)), sameBirthMarker);
  assert.deepEqual(await readFile(snapshot), before);
  const differentBirth = actual.birth.replace(/\d+$/u, digits => String(BigInt(digits) + 1n));
  const retired = Buffer.from(JSON.stringify({ ...current, pid: actual.pid, birth: differentBirth }));
  await writeFile(ownerFile(root), retired);
  assert.deepEqual(await readFile(snapshot), before);
  const recovered = await writer(t, root, 'After PID reuse', '', 'fixed').done;
  assert.ok(recovered.id, JSON.stringify(recovered));
  assert.deepEqual(await readFile(path.join(knowledge(root), '.write-abandoned-' + current.token, 'owner.json')), retired);
  assert.deepEqual(await owner(holderRoot), actual);
  assert.equal(replacement.child.exitCode, null);
  assert.ok((await replacement.resume()).id);
  assert.deepEqual(await titles(root), ['After PID reuse', 'Confirmed before reuse']);
  const final = await readKnowledge({ root, scope });
  assert.deepEqual(final.find(note => note.id === saved.id), saved);
  assert.equal(final.find(note => note.title === 'After PID reuse')?.id, recovered.id);
});

test('a marker without birth cannot supersede a live PID even when its real incarnation is unknown', {
  timeout: 15000, skip: !identitySupported
}, async t => {
  const root = await fixture(t);
  const saved = await edit(root, 'Confirmed');
  const snapshot = path.join(knowledge(root), 'records.json');
  const before = await readFile(snapshot);
  const expired = writer(t, root, 'Unpublished', 'before', 'fixed');
  assert.equal((await expired.paused).phase, 'paused');
  const current = await owner(root);
  await expired.kill();
  const holderRoot = await fixture(t);
  const live = writer(t, holderRoot, 'Independent writer', 'before', 'fixed');
  assert.equal((await live.paused).phase, 'paused');
  const actual = await readFile(ownerFile(holderRoot));
  const marker = Buffer.from(JSON.stringify({ ...current, pid: live.child.pid, birth: null }));
  await writeFile(ownerFile(root), marker);
  assert.equal((await writer(t, root, 'Must not publish', '', 'fixed').done).code, 'lock-unverified');
  assert.deepEqual(await readFile(ownerFile(root)), marker);
  assert.deepEqual(await readFile(ownerFile(holderRoot)), actual);
  assert.deepEqual(await readFile(snapshot), before);
  assert.equal(live.child.exitCode, null);
  assert.doesNotThrow(() => process.kill(live.child.pid, 0));
  await live.kill();
  assert.throws(() => process.kill(live.child.pid, 0), { code: 'ESRCH' });
  assert.deepEqual(await readFile(ownerFile(root)), marker);
  const result = await writer(t, root, 'Recovered after exit', '', 'fixed').done;
  assert.ok(result.id, JSON.stringify(result));
  assert.deepEqual(await readFile(path.join(knowledge(root), '.write-abandoned-' + current.token, 'owner.json')), marker);
  const final = await readKnowledge({ root, scope });
  assert.deepEqual(final.find(note => note.id === saved.id), saved);
  assert.equal(final.find(note => note.title === 'Recovered after exit')?.id, result.id);
});

test('empty legacy locks, bad metadata and corrupt snapshots fail closed without overwriting data', { timeout: 16000 }, async t => {
  const root = await fixture(t);
  await edit(root, 'Prior');
  const lock = path.dirname(ownerFile(root));
  const snapshot = path.join(knowledge(root), 'records.json');
  const original = await readFile(snapshot);
  await writeFile(lock, '');
  const when = new Date(Date.now() - 60_000);
  await utimes(lock, when, when);
  await assert.rejects(edit(root, 'Legacy blocked'), { code: 'lock-unverified' });
  assert.equal((await lstat(lock)).size, 0);
  await rm(lock);
  await mkdir(lock);
  await writeFile(ownerFile(root), '{"version":1');
  await assert.rejects(edit(root, 'Metadata blocked'), { code: 'lock-unverified' });
  assert.deepEqual(await readFile(snapshot), original);
  assert.equal(await readFile(ownerFile(root), 'utf8'), '{"version":1');
  await rm(ownerFile(root));
  await assert.rejects(edit(root, 'Empty directory blocked'), { code: 'lock-unverified' });
  assert.deepEqual(await readdir(lock), []);
  await rm(lock, { recursive: true });
  await writeFile(snapshot, 'broken schema');
  await assert.rejects(edit(root, 'Corrupt blocked'), /corrupt/);
  assert.equal(await readFile(snapshot, 'utf8'), 'broken schema');
  await assert.rejects(lstat(lock), { code: 'ENOENT' });
});

test('only explicit placeholders are accepted and rejection names the field without echoing the value', async t => {
  const root = await fixture(t);
  for (const example of ['API_KEY=your_api_key', 'API_KEY=<YOUR_API_KEY>', 'password="<YOUR_PASSWORD>"',
    'token=<YOUR_TOKEN>', 'Token dùng để xác thực']) {
    assert.equal(sensitiveKnowledge(example), false, example);
  }
  const blocked = ['password=abc', 'password=examplePassword42', 'token=123', 'API_KEY=your_api_key_suffix',
    'API_KEY' + '="your_api_key only-the-start"', 'password=<arbitrary>', 'Authorization: Bearer ' + 'a'.repeat(24),
    'ghp_' + 'a'.repeat(24), 'sk-' + 'a'.repeat(24), 'https://fixture:sample@example.invalid'];
  for (const example of blocked) assert.equal(sensitiveKnowledge(example), true, example);
  const response = await desktopMemory({ version: 1, operation: 'memory-save',
    record: { ...change('Title'), title: blocked[1] } }, root);
  assert.equal(response.status, 'rejected');
  assert.match(response.display, /Tiêu đề/);
  assert.ok(!JSON.stringify(response).includes(blocked[1]));
  assert.deepEqual(await titles(root), []);
});

test('listing, search and document lookup disclose withheld counts within their output limits', async t => {
  const root = await fixture(t);
  const visible = await edit(root, 'Compass');
  const secret = 'ghp_' + 'b'.repeat(24);
  const legacy = { ...visible, id: '10000000-0000-4000-8000-000000000001', title: secret, text: 'Fixture legacy' };
  const snapshot = path.join(knowledge(root), 'records.json');
  const payload = JSON.stringify({ schemaVersion: 1, records: [visible, legacy] });
  await writeFile(snapshot, payload);
  const list = await desktopMemory({ version: 1, operation: 'memory-list', query: '' }, root);
  assert.equal(list.result.withheld, 1);
  assert.equal(list.result.records[1].title, 'Ghi chú bị ẩn');
  assert.ok(!JSON.stringify(list).includes(secret));
  const shown = await desktopMemory({ version: 1, operation: 'memory-show', id: legacy.id }, root);
  assert.equal(shown.status, 'rejected');
  assert.ok(!JSON.stringify(shown).includes(secret));
  const generous = await searchKnowledge({ root, scope, query: 'Compass' });
  const { withheld, ...withoutCount } = generous;
  assert.equal(withheld, 1);
  const maxBytes = Buffer.byteLength(JSON.stringify(withoutCount)) + 1;
  const bounded = await searchKnowledge({ root, scope, query: 'Compass', maxBytes });
  assert.equal(bounded.withheld, 1);
  assert.equal(bounded.limited, true);
  assert.equal(bounded.matches.length, 0);
  assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= maxBytes);
  assert.equal(await readFile(snapshot, 'utf8'), payload);

  const documents = path.join(root, 'docs');
  await mkdir(documents);
  await writeFile(path.join(documents, 'example.md'), 'Configure API_KEY=your_api_key for Compass.');
  await writeFile(path.join(documents, 'legacy.md'), 'Compass uses password=examplePassword42.');
  await writeFile(path.join(documents, secret + '.md'), 'Do not disclose this file name.');
  const index = await indexDocuments({ collections: [{ directory: documents, source: 'fixture', verification: 'observed' }] });
  assert.equal(index.withheld, 2);
  assert.deepEqual(findPassages(index, 'Compass').matches.map(row => row.source), ['fixture/example.md']);
  const description = knowledgeText(await queryKnowledge('Compass', { index }));
  assert.match(description, /Đã ẩn 2 tài liệu/);
  assert.doesNotMatch(description, /examplePassword42|legacy\.md|ghp_/);
});
