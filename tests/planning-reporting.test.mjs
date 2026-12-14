import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runTask } from '../core/agent.mjs';
import { editKnowledge } from '../core/knowledge/store.mjs';

const tool = (name, args = {}) => ({ type: 'tool', name, args });
const final = text => ({ type: 'final', text });
const nodeManifest = { type: 'module', engines: { node: '>=22' }, main: './index.mjs' };

async function fixture(t) {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'personal-agent-v07-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = path.join(root, 'repo');
  await mkdir(repository);
  await writeFile(path.join(repository, 'index.mjs'), 'import "./helper.mjs";\n');
  await writeFile(path.join(repository, 'helper.mjs'), 'export const value = 1;\n');
  return { root, repository, logDirectory: path.join(root, 'logs') };
}

async function manifest(config, data = nodeManifest) {
  await writeFile(path.join(config.repository, 'package.json'), JSON.stringify(data));
}

function run(config, actions, options = {}) {
  return runTask({ ...config, ...options, backend: { next: request => actions[request.observations.length] } });
}

test('host plan and trace accept both orders and produce the same report despite wrong prose', async t => {
  const config = await fixture(t);
  await manifest(config);
  const reports = [];
  for (const order of [['analyze', 'map'], ['map', 'analyze']]) {
    const wrong = order[0] === 'analyze' ? 'Node 99 and no imports.' : 'Dùng Node 12, không có điểm vào.';
    const result = await run(config, [...order.map(name => tool(name)), final(wrong)]);
    assert.equal(result.status, 'completed');
    assert.equal(result.answer, wrong);
    assert.equal(result.answerVerification, 'unverified');
    assert.deepEqual(result.plan, {
      profile: 'summary', mode: 'read-only', required: ['analyze', 'map'],
      observed: order, missing: [], steps: { used: 3, max: 6, remaining: 3 }
    });
    const turns = result.trace.filter(item => item.event === 'turn');
    assert.deepEqual(turns.map(item => item.phase), ['observe', 'observe', 'synthesize']);
    assert.deepEqual(turns.map(item => item.missing), [['analyze', 'map'], [order[1]], []]);
    assert.equal(result.trace.at(-1).status, 'completed');
    const log = await readFile(path.join(config.logDirectory, result.logFile), 'utf8');
    assert.deepEqual(log.trim().split('\n').map(line => {
      const { at, ...event } = JSON.parse(line);
      assert.ok(at);
      return event;
    }), result.trace);
    assert.doesNotMatch(log, /index\.mjs|helper\.mjs|Node 99|Node 12|sha256|repository-wide/u);
    assert.deepEqual(result.report.manifest, { status: 'ok', moduleType: 'module', nodeEngine: '>=22' });
    assert.deepEqual(result.report.map.declaredEntrypoints, [{ path: 'index.mjs', basis: 'package.json#main' }]);
    assert.equal(result.report.map.entrypointStatus, 'observed');
    assert.deepEqual(result.report.map.imports, [{ from: 'index.mjs', to: 'helper.mjs', kind: 'import' }]);
    assert.match(result.report.text, /index\.mjs.*Repository-wide consistency is unknown/);
    assert.equal(result.report.verification.status, 'matched');
    assert.deepEqual(result.report.verification.unchecked, ['repository-wide-snapshot']);
    reports.push(result.report);
  }
  assert.deepEqual(reports[0], reports[1]);
});

test('missing plan observations remain visible on early final, duplicate, denial and exhausted budget', async t => {
  const config = await fixture(t);
  for (const [actions, limits, status, code, observed] of [
    [[final('too early')], {}, 'rejected', 'insufficient-evidence', []],
    [[tool('map'), final('too early')], {}, 'rejected', 'insufficient-evidence', ['map']],
    [[tool('map'), tool('map')], {}, 'rejected', 'duplicate-tool', ['map']],
    [[tool('map', { repository: 'forged scope' })], {}, 'rejected', 'invalid-tool-arguments', []],
    [[tool('export-note')], {}, 'rejected', 'unknown-tool', []],
    [[tool('map')], { maxSteps: 1 }, 'step-limit', undefined, ['map']],
    [[tool('map'), tool('analyze')], { maxSteps: 2 }, 'step-limit', undefined, ['map', 'analyze']]
  ]) {
    const result = await run(config, actions, { limits });
    assert.equal(result.status, status);
    assert.equal(result.code, code);
    assert.deepEqual(result.plan.observed, observed);
    assert.deepEqual(result.plan.missing, ['analyze', 'map'].filter(name => !observed.includes(name)));
    assert.deepEqual(result.trace.filter(item => item.event === 'tool').map(item => item.name), observed);
    assert.equal(result.plan.steps.remaining, result.plan.steps.max - result.steps);
    assert.equal(result.trace.at(-1).status, status);
    assert.equal(result.report.status, 'unknown');
    assert.equal(Object.hasOwn(result.report, 'map'), false);
    assert.doesNotMatch(JSON.stringify(result.trace), /too early|forged scope|export-note/u);
  }
});

test('a cancelled task leaves the remaining tool in the plan without dispatching it', async t => {
  const config = await fixture(t);
  const controller = new AbortController();
  const result = await runTask({ ...config, signal: controller.signal, backend: {
    next({ observations }) {
      if (!observations.length) return tool('analyze');
      controller.abort();
      return tool('map');
    }
  } });
  assert.equal(result.status, 'cancelled');
  assert.deepEqual(result.plan.observed, ['analyze']);
  assert.deepEqual(result.plan.missing, ['map']);
  assert.deepEqual(result.trace.filter(item => item.event === 'tool').map(item => item.name), ['analyze']);
  assert.equal(result.trace.at(-1).status, 'cancelled');
});

test('map-only report lists retained entrypoints and import evidence when output is limited', async t => {
  const config = await fixture(t);
  const names = Array.from({ length: 14 }, (_, index) => 'entry-' + index + '.mjs');
  await Promise.all(names.map(name => writeFile(path.join(config.repository, name), 'import "./helper.mjs";\n')));
  await manifest(config, { bin: Object.fromEntries(names.map(name => [name, './' + name])) });
  const result = await run(config, [tool('map', { maxBytes: 512 }), final('All entrypoints are present.')], { kind: 'map' });
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.plan.required, ['map']);
  assert.equal(result.report.status, 'unknown');
  const { map } = result.report;
  assert.equal(map.outputLimited, true);
  assert.ok(map.declaredEntrypoints.length > 0 && map.declaredEntrypoints.length < names.length);
  assert.equal(map.entrypointStatus, 'observed');
  assert.deepEqual(map.declaredEntrypoints, result.facts.map.declaredEntrypoints);
  assert.deepEqual(map.imports, result.evidence[0].data.imports);
  assert.equal(map.importsInEvidence, map.imports.length);
  assert.ok(map.importsDetected > map.importsInEvidence);
  assert.ok(map.declaredEntrypoints.every(item => result.report.text.includes(item.path)));
  assert.ok(names.some(name => !result.report.text.includes(name)));
  assert.deepEqual(map.scan, result.evidence[0].data.scan);
  assert.ok(result.report.limits.includes('map-output-limited'));
  assert.equal(Object.hasOwn(result.report, 'manifest'), false);
});

test('manifest-only report distinguishes a missing file from one skipped by the reader', async t => {
  const config = await fixture(t);
  for (const status of ['missing', 'skipped']) {
    if (status === 'skipped') {
      const origin = path.join(config.root, 'manifest-fixture.json');
      await writeFile(origin, JSON.stringify(nodeManifest));
      await link(origin, path.join(config.repository, 'package.json'));
    }
    const result = await run(config, [tool('analyze'), final('Node 99.')], { kind: 'manifest' });
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.plan.required, ['analyze']);
    assert.equal(result.report.status, 'unknown');
    assert.deepEqual(result.report.manifest, { status, moduleType: null, nodeEngine: null });
    assert.equal(result.report.fields.manifest.nodeEngine, 'unknown');
    assert.equal(result.report.limits.includes('manifest-source-unverified'), status === 'skipped');
    assert.equal(Object.hasOwn(result.report, 'map'), false);
  }
});

test('reports the snapshot limit for a source edit missed by sampling and conflict for a manifest edit', async t => {
  const config = await fixture(t);
  await manifest(config);
  for (const changed of ['index.mjs', 'package.json']) {
    const result = await runTask({ ...config, backend: { async next({ observations }) {
      if (observations.length === 0) return tool('analyze');
      if (observations.length === 2) return final('Everything is consistent.');
      await writeFile(path.join(config.repository, changed), changed === 'index.mjs'
        ? 'export const edited = 2;\n' : JSON.stringify({ ...nodeManifest, type: 'commonjs' }));
      return tool('map');
    } } });
    assert.deepEqual(result.report.verification.unchecked, ['repository-wide-snapshot']);
    assert.match(result.report.text, /Repository-wide consistency is unknown/);
    if (changed === 'index.mjs') {
      assert.equal(result.status, 'completed');
      assert.equal(result.report.verification.status, 'matched');
      assert.equal(result.report.map.importsInEvidence, 0);
    } else {
      assert.equal(result.code, 'evidence-conflict');
      assert.equal(result.report.status, 'conflict');
      assert.equal(result.report.verification.source, 'package.json');
      assert.deepEqual(result.plan.missing, ['map']);
      assert.equal(Object.hasOwn(result.report, 'manifest'), false);
    }
  }
});

test('bilingual scoped references and off-topic noise leave the host report grounded in each repo', async t => {
  const first = await fixture(t);
  const second = await fixture(t);
  await manifest(first);
  await manifest(second, { ...nodeManifest, type: 'commonjs', engines: { node: '>=20' } });
  const notes = [];
  for (const [scope, text] of [['alpha', 'Hạn chót của bản mẫu cần được kiểm tra.'], ['beta', 'Observe the deadline for the local task.']]) {
    notes.push(await editKnowledge({ root: first.root, scope, change: {
      title: 'Deadline', text, source: 'fixture/' + scope, verification: 'observed'
    } }));
    await editKnowledge({ root: first.root, scope, change: {
      title: 'Bicycle', text: 'Adjust the bicycle brakes before riding.', source: 'fixture/noise'
    } });
  }
  for (const [index, config] of [first, second].entries()) {
    const note = notes[index];
    const options = { kind: 'manifest', memory: { root: first.root, scope: note.scope, query: 'deadline' } };
    for (const query of ['deadline', 'hạn chót', 'recipes for chocolate cake']) {
      const result = await run(config, [tool('analyze'), final('Node 99.')], {
        ...options, memory: { ...options.memory, query }
      });
      assert.deepEqual(result.knowledgeReferences.map(item => item.id), query.startsWith('recipes') ? [] : [note.id]);
      assert.equal(result.report.manifest.nodeEngine, index === 0 ? '>=22' : '>=20');
      const log = await readFile(path.join(config.logDirectory, result.logFile), 'utf8');
      assert.doesNotMatch(log, /alpha|beta|Node 99|bicycle|hạn chót|deadline|chocolate/iu);
    }
  }
});
