import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runTask } from '../core/agent.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'personal-agent-k5-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = path.join(root, 'repo');
  await mkdir(repository);
  await writeFile(path.join(repository, 'main.mjs'), 'import "./helper.mjs";\n');
  await writeFile(path.join(repository, 'helper.mjs'), 'export const value = 1;\n');
  return { repository, logDirectory: path.join(root, 'logs') };
}

async function summarize(config, order, limits) {
  const requests = [];
  const result = await runTask({
    ...config, kind: 'summary', limits,
    backend: { next(request) {
      requests.push(request);
      const name = order[request.observations.length];
      return name
        ? { type: 'tool', name, args: {} }
        : { type: 'final', text: 'The runtime is Node 99 and there are no imports.' };
    } }
  });
  return { result, requests };
}

test('independent Analyze and Map order produces the same verified facts', async t => {
  const config = await fixture(t);
  await writeFile(path.join(config.repository, 'package.json'), JSON.stringify({
    type: 'module', engines: { node: '>=22' }, main: './main.mjs'
  }));
  const forward = await summarize(config, ['analyze', 'map']);
  const reverse = await summarize(config, ['map', 'analyze']);
  for (const entry of [forward, reverse]) {
    assert.equal(entry.result.status, 'completed');
    assert.equal(entry.result.answerVerification, 'unverified');
    assert.deepEqual(entry.result.facts.manifest, { status: 'ok', moduleType: 'module', nodeEngine: '>=22' });
    assert.equal(entry.result.facts.map.importsInEvidence, 1);
    assert.deepEqual(entry.requests.map(request => request.observations.length), [0, 1, 2]);
  }
  assert.deepEqual(forward.result.evidence.map(item => item.tool), ['analyze', 'map']);
  assert.deepEqual(reverse.result.evidence.map(item => item.tool), ['map', 'analyze']);
  assert.deepEqual(forward.result.facts, reverse.result.facts);
});

test('successful inspection with no manifest leaves declarations unknown', async t => {
  const config = await fixture(t);
  const { result } = await summarize(config, ['map', 'analyze']);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.facts.manifest, { status: 'missing', moduleType: null, nodeEngine: null });
  assert.equal(result.facts.map.importsDetected, 1);
  assert.equal(result.answerVerification, 'unverified');
});

test('exact final context byte bound admits synthesis and one byte less blocks it', async t => {
  const config = await fixture(t);
  const order = ['analyze', 'map'];
  const baseline = await summarize(config, order);
  assert.equal(baseline.result.status, 'completed');
  const required = Buffer.byteLength(JSON.stringify(baseline.requests.at(-1)), 'utf8');
  assert.equal(required, baseline.result.peakContextBytes);
  assert.ok(baseline.requests.slice(0, -1).every(request => Buffer.byteLength(JSON.stringify(request)) < required));
  const exact = await summarize(config, order, { maxContextBytes: required });
  assert.equal(exact.result.status, 'completed');
  assert.equal(exact.requests.length, 3);
  const below = await summarize(config, order, { maxContextBytes: required - 1 });
  assert.equal(below.result.status, 'context-limit');
  assert.equal(below.requests.length, 2);
  assert.equal(Object.hasOwn(below.result, 'answer'), false);
});
