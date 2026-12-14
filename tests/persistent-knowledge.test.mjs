import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fixtureRam, withOllamaMetadata } from './fixtures/ollama.mjs';
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { desktopMemory } from '../core/knowledge/desktop-memory.mjs';
import { findPassages, indexDocuments } from '../core/knowledge/documents.mjs';
import { queryKnowledge, knowledgeText } from '../core/knowledge/answer.mjs';
import { readKnowledge } from '../core/knowledge/store.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'pa-v30-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('desktop memory stores typed records, blocks secrets and rejects stale edits', async t => {
  const root = await fixture(t);
  const request = (operation, value) => desktopMemory({ version: 1, operation, ...value }, root);
  const note = { title: 'Lịch làm việc', text: 'Ưu tiên bản tóm tắt vào sáng thứ hai.', source: 'user',
    kind: 'user-note', category: 'preference' };
  assert.equal((await request('memory-save', { scope: 'other', record: note })).status, 'rejected');
  const created = await request('memory-save', { record: note });
  assert.equal(created.status, 'completed');
  const duplicate = await request('memory-save', { record: { ...note, title: 'Bản trùng' } });
  assert.equal(duplicate.status, 'rejected');
  assert.match(duplicate.display, /Nội dung này đã có trong Bộ nhớ/u);
  const id = created.result.id;
  const shown = (await request('memory-show', { id })).result;
  assert.equal(shown.kind, 'user-note');
  assert.equal(shown.category, 'preference');
  assert.deepEqual((await request('memory-list', { query: 'tóm tắt' })).result.records.map(row => row.id), [id]);
  const denied = await request('memory-save', { record: { ...note, text: ['password', ': ', 'FixtureGuess14'].join('') } });
  assert.match(denied.display, /nhạy cảm/u);
  const revision = shown.updatedAt;
  const saved = await request('memory-save', { id, revision, record: { ...note, kind: 'ai-inference', text: 'Suy luận cần đối chiếu.' } });
  assert.equal(saved.status, 'completed');
  const stale = await request('memory-delete', { id, revision });
  assert.equal(stale.status, 'rejected');
  const [current] = await readKnowledge({ root, scope: 'personal' });
  assert.equal(current.verification, 'unverified');
  assert.equal((await request('memory-delete', { id, revision: current.updatedAt })).status, 'completed');
  assert.deepEqual(await readKnowledge({ root, scope: 'personal' }), []);
});

test('document index ranks bilingual passages with stable line citations and skips linked and sensitive files', async t => {
  const root = await fixture(t);
  const linked = path.join(root, 'linked');
  await symlink(os.tmpdir(), linked, process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(path.join(root, 'runtime.md'), '# Module native\n\nKiểm tra module native bằng kiến trúc.\n');
  await writeFile(path.join(root, 'pass.txt'), ['password', ': ', 'FixtureGuess21', '\nCalibrium magic reference'].join(''));
  await writeFile(path.join(root, 'windows.txt'), 'Đo dung lượng trống trên ổ logic đã chọn.');
  const index = await indexDocuments({ collections: [{ directory: root, source: 'fixture', verification: 'unverified' }] });
  const [match] = findPassages(index, 'native binding').matches;
  assert.equal(match.source, 'fixture/runtime.md');
  assert.deepEqual([match.start, match.end], [3, 3]);
  assert.match(knowledgeText(await queryKnowledge('disk space', { index })), /windows\.txt#L1-L1/u);
  assert.deepEqual(findPassages(index, 'Calibrium magic reference').matches, []);
  assert.equal((await queryKnowledge('native binding', { index, synthesize: true })).status, 'insufficient');
});

test('knowledge synthesis sends selected passages and rejects a reference outside the supplied set', async t => {
  const root = await fixture(t);
  await writeFile(path.join(root, 'notes.md'), '# Native binding\n\nNative binding ABI differs across versions.');
  await writeFile(path.join(root, 'unused.md'), '# Comet trajectories\n\nComets travel in elliptical orbits.');
  const index = await indexDocuments({ collections: [{ directory: root, source: 'fixture', verification: 'observed' }] });
  let request;
  let references = [1];
  const server = createServer(withOllamaMetadata(async (incoming, response) => {
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    request = JSON.parse(Buffer.concat(chunks));
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ done: true, done_reason: 'stop', model: 'qwen3:4b-instruct',
      prompt_eval_count: 80, eval_count: 20, message: { role: 'assistant',
        content: JSON.stringify({ references }) } }));
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const options = { index, synthesize: true, modelOptions: { endpoint: 'http://127.0.0.1:' + server.address().port, readAvailableBytes:fixtureRam } };
  assert.equal((await queryKnowledge('native binding', options)).status, 'selection');
  assert.doesNotMatch(JSON.stringify(request), /Comet|fixture\/|tools":/u);
  references = [3];
  assert.equal((await queryKnowledge('native binding', options)).status, 'model-unavailable');
  request = null;
  assert.equal((await queryKnowledge('HelioQuartz marker unknown', options)).status, 'insufficient');
  assert.equal(request, null);
});
