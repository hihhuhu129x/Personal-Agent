import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runTask } from '../core/agent.mjs';
import { editKnowledge } from '../core/knowledge/store.mjs';

const initial = JSON.stringify({ type: 'module', main: './a.mjs', engines: { node: '>=20' } });
const revised = JSON.stringify({ type: 'module', main: './b.mjs', engines: { node: '>=22' } });

async function fixture(t) {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'personal-agent-v06-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = path.join(root, 'repo');
  await mkdir(repository);
  await writeFile(path.join(repository, 'a.mjs'), 'import "./b.mjs";\n');
  await writeFile(path.join(repository, 'b.mjs'), 'export const b = 1;\n');
  return { root, repository, logDirectory: path.join(root, 'logs') };
}

function run(config, { order = ['analyze', 'map'], between = () => {}, ...options } = {}) {
  const requests = [];
  const completed = runTask({
    repository: config.repository, logDirectory: config.logDirectory, ...options,
    backend: { async next(request) {
      requests.push(request);
      const count = request.observations.length;
      await between(count);
      return count < order.length
        ? { type: 'tool', name: order[count], args: {} }
        : { type: 'final', text: 'Node 99 and no imports.' };
    } }
  });
  return completed.then(result => ({ result, requests }));
}

function assertConflict(result, source) {
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'evidence-conflict');
  assert.equal(result.report.status, 'conflict');
  assert.equal(result.provenance.status, 'conflict');
  assert.equal(result.provenance.source, source);
  assert.ok(result.warnings.includes('evidence-conflict'));
  for (const key of ['facts', 'evidence', 'answer']) assert.equal(Object.hasOwn(result, key), false);
}

test('rejects a same-length manifest rewrite between either ordering of real tools', async t => {
  const config = await fixture(t);
  const manifest = path.join(config.repository, 'package.json');
  assert.equal(Buffer.byteLength(initial), Buffer.byteLength(revised));
  for (const order of [['analyze', 'map'], ['map', 'analyze']]) {
    await writeFile(manifest, initial);
    const { result, requests } = await run(config, { order, async between(count) {
      if (count === 1) await writeFile(manifest, revised);
    } });
    assertConflict(result, 'package.json');
    assert.equal(requests.length, 2);
    assert.deepEqual(result.provenance.observations.map(item => item.tool), [order[0]]);
    const log = await readFile(path.join(config.logDirectory, result.logFile), 'utf8');
    const events = log.trim().split('\n').map(JSON.parse);
    assert.deepEqual(events.filter(event => event.event === 'tool').map(event => event.name), [order[0]]);
    assert.doesNotMatch(log, /a\.mjs|b\.mjs|sha256|Node 99/);
  }
});

test('detects a manifest appearing or disappearing after a real observation', async t => {
  const config = await fixture(t);
  const manifest = path.join(config.repository, 'package.json');
  for (const update of [() => writeFile(manifest, initial), () => rm(manifest)]) {
    const { result } = await run(config, { async between(count) { if (count === 1) await update(); } });
    assertConflict(result, 'package.json');
  }
});

test('detects a different directory at the same canonical path with identical manifest bytes', async t => {
  const config = await fixture(t);
  await writeFile(path.join(config.repository, 'package.json'), initial);
  const { result } = await run(config, { async between(count) {
    if (count !== 1) return;
    await rename(config.repository, path.join(config.root, 'previous'));
    await mkdir(config.repository);
    await writeFile(path.join(config.repository, 'package.json'), initial);
  } });
  assertConflict(result, 'repository-root');
});

test('returns unknown when the root or manifest becomes unavailable for comparison', async t => {
  const config = await fixture(t);
  const manifest = path.join(config.repository, 'package.json');
  await writeFile(manifest, initial);
  for (const [source, update] of [
    ['package.json', () => writeFile(manifest, initial.padEnd(260 * 1024, ' '))],
    ['repository-root', () => rename(config.repository, path.join(config.root, 'previous'))]
  ]) {
    const { result } = await run(config, { async between(count) { if (count === 1) await update(); } });
    assert.equal(result.status, 'failed');
    assert.equal(result.code, 'evidence-unavailable');
    assert.equal(result.provenance.status, 'unknown');
    assert.equal(result.provenance.source, source);
    assert.equal(result.report.status, 'unknown');
    assert.ok(result.warnings.includes('evidence-unavailable'));
    assert.equal(Object.hasOwn(result, 'facts'), false);
  }
});

test('rechecks the source after synthesis before publishing facts or an answer', async t => {
  const config = await fixture(t);
  const manifest = path.join(config.repository, 'package.json');
  await writeFile(manifest, initial);
  const { result } = await run(config, { kind: 'manifest', order: ['analyze'], async between(count) {
    if (count === 1) await writeFile(manifest, revised);
  } });
  assertConflict(result, 'package.json');
  assert.equal(result.provenance.observations.length, 1);
});

test('keeps stable missing, invalid and differently bounded manifests distinct', async t => {
  const config = await fixture(t);
  const manifest = path.join(config.repository, 'package.json');
  for (const [contents, status, provenance, mapStatus, declaration] of [
    [null, 'missing', 'matched', 'missing', null],
    ['{"broken":', 'invalid', 'matched', 'ok', null],
    ['[]', 'invalid', 'matched', 'ok', null],
    [initial, 'ok', 'matched', 'ok', '>=20'],
    [initial.padEnd(140 * 1024, ' '), 'ok', 'matched', 'too-large', '>=20'],
    [initial.padEnd(260 * 1024, ' '), 'too-large', 'unknown', 'too-large', null]
  ]) {
    if (contents !== null) await writeFile(manifest, contents);
    for (const order of [['analyze', 'map'], ['map', 'analyze']]) {
      const { result } = await run(config, { order });
      assert.equal(result.status, 'completed');
      assert.equal(result.facts.manifest.status, status);
      assert.equal(result.facts.manifest.nodeEngine, declaration);
      assert.equal(result.provenance.status, provenance);
      assert.equal(result.provenance.observations.find(item => item.tool === 'map').manifestStatus, mapStatus);
      assert.equal(result.report.status, contents === initial ? 'verified' : 'unknown');
      assert.equal(result.warnings.includes('manifest-source-unverified'), provenance === 'unknown');
      assert.equal(result.warnings.includes('map-manifest-read-limited'), mapStatus === 'too-large' && provenance === 'matched');
    }
  }
});

const bytes = request => Buffer.byteLength(JSON.stringify(request), 'utf8');

test('packs required evidence before historical notes at exact UTF-8 and JSON boundaries', async t => {
  const config = await fixture(t);
  await writeFile(path.join(config.repository, 'package.json'), initial);
  const memory = { root: config.root, scope: 'demo', query: 'deadline' };
  for (const text of ['Deadline cũ dùng Node 18 với ký tự "trích" 🔍.', 'Deadline của bản cũ được ghi dưới dạng \\ đường dẫn.']) {
    await editKnowledge({ ...memory, change: {
      title: 'Deadline history', text, source: 'fixture/history',
      verification: 'independently-verified'
    } });
  }
  const full = await run(config, { memory });
  const last = full.requests.at(-1);
  assert.equal(last.knowledge.notes.length, 2);
  assert.equal(last.knowledge.trust, 'untrusted');
  assert.ok(full.requests.slice(0, -1).every(request => !Object.hasOwn(request, 'knowledge')));
  const oneNote = structuredClone(last);
  oneNote.knowledge.notes.pop();
  assert.notEqual(bytes(oneNote), JSON.stringify(oneNote).length);
  assert.match(JSON.stringify(oneNote), /\\["\\]/u);
  const exact = await run(config, { memory, limits: { maxContextBytes: bytes(oneNote) } });
  assert.equal(exact.result.peakContextBytes, bytes(oneNote));
  assert.deepEqual(exact.requests.at(-1), oneNote);
  assert.equal(exact.result.knowledgeReferences.length, 1);
  assert.equal(exact.result.knowledgeReferences[0].id, oneNote.knowledge.notes[0].id);
  const below = await run(config, { memory, limits: { maxContextBytes: bytes(oneNote) - 1 } });
  assert.ok(bytes(below.requests.at(-1)) < bytes(oneNote));
  assert.ok(below.result.warnings.includes('knowledge-limited'));
  assert.deepEqual(below.requests.at(-1).observations, oneNote.observations);
  for (const { result } of [exact, below]) {
    assert.equal(result.status, 'completed');
    assert.equal(result.report.status, 'verified');
    assert.equal(result.report.fields.manifest.nodeEngine, 'verified');
    assert.match(result.report.text, />=20/);
    assert.doesNotMatch(result.report.text, /Node 99|Node 18/);
    assert.equal(result.answerVerification, 'unverified');
    assert.deepEqual(result.provenance.unchecked, ['repository-wide-snapshot']);
  }
});
