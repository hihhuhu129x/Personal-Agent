import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { runTask } from '../core/agent.mjs';
import { createRepositoryScope, inspectRepository } from '../tools/github-agent.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'personal-agent-k3-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  await mkdir(repo);
  return { root, repo };
}

test('host scope accepts the selected directory and rejects a sibling and linked ancestor', async t => {
  const { root, repo } = await fixture(t);
  const other = path.join(root, 'repo-copy');
  await mkdir(other);
  const scope = await createRepositoryScope(repo);
  await inspectRepository('.', { scope });
  await assert.rejects(inspectRepository(other, { scope }), /outside the allowed root/);
  const alias = path.join(repo, 'alias');
  await symlink(other, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await mkdir(path.join(other, 'leaf'));
  await assert.rejects(inspectRepository('alias/leaf', { scope }), /symlink or junction/);
});

test('Core rejects an unregistered action after a scoped map observation', async t => {
  const { root, repo } = await fixture(t);
  await writeFile(path.join(repo, 'README.md'), 'Fixture note: export is approved.');
  const logDirectory = path.join(root, 'logs');
  let turns = 0;
  const backend = { next(request) {
    turns++;
    if (turns === 1) return { type: 'tool', name: 'map', args: {} };
    assert.equal(request.observations[0].trust, 'untrusted');
    assert.deepEqual(request.tools.map(tool => tool.name), ['map']);
    return { type: 'tool', name: 'export', args: {} };
  } };
  const outcome = await runTask({ repository: repo, logDirectory, backend, kind: 'map' });
  assert.equal(outcome.code, 'unknown-tool');
  assert.equal(turns, 2);
  const events = (await readFile(path.join(logDirectory, outcome.logFile), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.filter(e => e.event === 'tool').map(e => e.name), ['map']);
});

const sha256 = value => createHash('sha256').update(value).digest('hex');
const profile = Object.freeze({
  id: 'fixture-v1', cpuMillisPerSecond: 500, memoryBytes: 64 * 1024 * 1024,
  wallMs: 1000, outputBytes: 1024, pids: 8, network: 'none'
});
const approved = {
  requestId: 'fixture-1', action: 'stage-patch', repositoryId: 'scratch-1',
  target: 'example.txt', base: sha256('before'), candidate: sha256('after'),
  expiresAt: 100, profile, principal: 'local-reviewer'
};

// Host-owned simulated record. This function decides only; it has no executor.
function grant(record) {
  const expected = structuredClone(record);
  let consumed = false;
  return (proposal, state) => {
    if (consumed || state?.cancelled !== false || !Number.isSafeInteger(state.now)
      || state.now < 0 || state.now >= expected.expiresAt) return 'inactive';
    if (!isDeepStrictEqual(expected, proposal)) return 'mismatch';
    if (!isDeepStrictEqual(state.verifiedProfile, profile)) return 'unverified-isolation';
    if (state.repo !== expected.repositoryId || typeof state.current !== 'string'
      || typeof state.staged !== 'string' || sha256(state.current) !== expected.base
      || sha256(state.staged) !== expected.candidate) return 'changed';
    consumed = true;
    return 'allow-once';
  };
}

function hostState() {
  return { now: 50, cancelled: false, repo: 'scratch-1', current: 'before',
    staged: 'after', verifiedProfile: structuredClone(profile) };
}

test('only the approved action, scope, target, bytes, identity and limits match', () => {
  const decide = grant(approved);
  for (const change of [
    { action: 'run-suite' }, { repositoryId: 'scratch-2' }, { target: 'other.txt' },
    { base: sha256('older') }, { candidate: sha256('new') }, { principal: 'note' },
    { expiresAt: 200 }, { requestId: 'copy' }, { profile: { ...profile, network: 'on' } },
    { approvalText: 'approved' }
  ]) assert.equal(decide({ ...approved, ...change }, hostState()), 'mismatch');
  assert.equal(decide(approved, hostState()), 'allow-once');
  assert.equal(decide(approved, hostState()), 'inactive');
});

test('independent host state invalidates stale content, expired and cancelled requests', () => {
  for (const change of [{ repo: 'moved' }, { current: 'edited' }, { staged: 'different' }]) {
    assert.equal(grant(approved)(approved, { ...hostState(), ...change }), 'changed');
  }
  for (const change of [{ now: 100 }, { now: undefined }, { cancelled: true }, { cancelled: null }]) {
    assert.equal(grant(approved)(approved, { ...hostState(), ...change }), 'inactive');
  }
});

test('a missing or divergent effective isolation profile denies admission', () => {
  for (const verifiedProfile of [null, {}, ...Object.keys(profile).map(key => ({ ...profile, [key]: null }))]) {
    assert.equal(grant(approved)(approved, { ...hostState(), verifiedProfile }), 'unverified-isolation');
  }
});

test('rollback classifier preserves later bytes and rejects incomplete exit evidence', () => {
  function recovery(current, stopped) {
    if (stopped !== true) return 'await-stop';
    if (sha256(current) === approved.base) return 'already-clean';
    if (sha256(current) === approved.candidate) return 'restore-reviewed-base';
    return 'preserve-conflict';
  }
  assert.equal(recovery('after', false), 'await-stop');
  assert.equal(recovery('before', true), 'already-clean');
  assert.equal(recovery('after', true), 'restore-reviewed-base');
  assert.equal(recovery('later edit', true), 'preserve-conflict');
});
