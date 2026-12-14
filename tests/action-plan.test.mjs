import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { actionPlanDigest, planRepositoryAction } from '../tools/action-plan.mjs';
import { createApprovalDryRun } from '../tools/approval-dry-run.mjs';

async function fixture(t) {
  const base = await mkdtemp(path.join(await realpath(os.tmpdir()), 'pa-v14b-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'sample repository');
  await mkdir(root);
  return root;
}

test('Python plan is deterministic, binds exact review bytes and leaves execution blocked', async t => {
  const root = await fixture(t);
  const source = "[project]\nrequires-python = '>=3.11'\ndependencies = ['tiny-lib>=1']\n";
  await writeFile(path.join(root, 'pyproject.toml'), source);
  const first = await planRepositoryAction(root);
  assert.deepEqual(first, await planRepositoryAction(path.join(root, '.')));
  const { preview, digest } = first;
  assert.equal(digest, actionPlanDigest(preview));
  assert.equal(preview.snapshot.coverage, 'review-inputs-only');
  assert.equal(preview.snapshot.atomic, false);
  assert.equal(preview.snapshot.files.find(file => file.path === 'pyproject.toml').digest,
    'sha256:' + createHash('sha256').update(source).digest('hex'));
  assert.deepEqual(preview.candidates.map(item => item.runtime), ['Python']);
  assert.equal(preview.inputs.observedDependencyEntries, 1);
  assert.equal(preview.environment.checks.find(check => check.name === 'Python').status, 'unknown');
  assert.equal(preview.environment.runnerImage, null);
  assert.equal(preview.environment.policy.network, 'none');
  for (const reason of ['runner-unverified', 'worker-isolation-unverified', 'k3-admission-unverified']) {
    assert.ok(preview.blockedReasons.includes(reason));
  }
  assert.equal(preview.status, 'blocked');
  assert.equal(preview.execution, 'closed');
  assert.equal(JSON.stringify(first).includes(JSON.stringify(root).slice(1, -1)), false);
});

test('mutating preview candidates does not affect later plans', async t => {
  const root = await fixture(t);
  await writeFile(path.join(root, 'package.json'), '{"engines":{"node":">=22"}}');
  await writeFile(path.join(root, 'requirements.txt'), 'example-lib>=1');
  const first = await planRepositoryAction(root);
  const expected = structuredClone(first);
  for (const candidate of first.preview.candidates) candidate.suite = 'spoofed-test';
  assert.deepEqual(await planRepositoryAction(root), expected);
});

test('preview changes when sampled bytes or root identity change, including at the same path', async t => {
  const root = await fixture(t);
  const readme = path.join(root, 'README.md');
  const manifest = path.join(root, 'package.json');
  const source = '{"engines":{"node":">=22"},"scripts":{"test":"node test.mjs"}}';
  await writeFile(readme, '# Fixture\n');
  await writeFile(manifest, source);
  const first = await planRepositoryAction(root);
  await writeFile(readme, '# Fixture\n\n');
  const edited = await planRepositoryAction(root);
  assert.equal(edited.preview.scope.repositoryId, first.preview.scope.repositoryId);
  assert.notEqual(edited.preview.snapshot.id, first.preview.snapshot.id);
  assert.equal(createApprovalDryRun(first, { clock: () => 1, expiresAt: 2 }).consume(edited).reason, 'changed');

  await writeFile(manifest, source + '\n');
  const manifestEdited = await planRepositoryAction(root);
  assert.notEqual(manifestEdited.preview.snapshot.id, edited.preview.snapshot.id);

  await rename(root, path.join(path.dirname(root), 'original'));
  await mkdir(root);
  await writeFile(readme, '# Fixture\n');
  await writeFile(manifest, source);
  const replacement = await planRepositoryAction(root);
  assert.deepEqual(replacement.preview.snapshot.files, first.preview.snapshot.files);
  assert.notEqual(replacement.preview.scope.repositoryId, first.preview.scope.repositoryId);
  assert.notEqual(replacement.digest, first.digest);
});

test('mixed, unsupported and partial reviews retain explicit blocking reasons', async t => {
  const root = await fixture(t);
  const unsupported = await planRepositoryAction(root);
  assert.ok(unsupported.preview.blockedReasons.includes('unsupported-ecosystem'));
  await writeFile(path.join(root, 'package.json'), '{"engines":{"node":">=99999"}}');
  await writeFile(path.join(root, 'requirements.txt'), 'example-lib>=1');
  await writeFile(path.join(root, 'README.md'), 'x'.repeat(65537));
  const { preview } = await planRepositoryAction(root);
  assert.deepEqual(preview.candidates.map(item => item.runtime), ['Node.js', 'Python']);
  assert.ok(preview.blockedReasons.includes('review-partial'));
  assert.ok(preview.blockedReasons.includes('declared-environment-mismatch'));
  assert.equal(preview.snapshot.files.find(file => file.path === 'README.md').digest, null);
});

test('concurrent simulation attempts record one receipt and refuse replay', async t => {
  const plan = await planRepositoryAction(await fixture(t));
  const session = createApprovalDryRun(plan, { expiresAt: 200, clock: () => 100 });
  const results = await Promise.all(Array.from({ length: 16 }, () => Promise.resolve()
    .then(() => session.consume(structuredClone(plan)))));
  assert.equal(results.filter(result => result.decision === 'recorded' && result.reason === 'dry-run-only').length, 1);
  assert.equal(results.filter(result => result.decision === 'refused' && result.reason === 'replay').length, 15);
  assert.ok(results.every(result => result.execution === 'closed' && result.mode === 'simulation'));
});

test('expired, cancelled or changed simulations refuse subsequent attempts', async t => {
  const plan = await planRepositoryAction(await fixture(t));
  const start = (now = 99) => createApprovalDryRun(plan, { expiresAt: 100, clock: () => now });
  assert.equal(start(100).consume(plan).reason, 'expired');
  assert.equal(start().consume(plan).reason, 'dry-run-only');
  assert.equal(start(null).consume(plan).reason, 'clock-unavailable');
  const cancelled = start();
  assert.equal(cancelled.cancel().state, 'cancelled');
  assert.equal(cancelled.consume(plan).reason, 'cancelled');
  for (const change of [
    { scope: { ...plan.preview.scope, repositoryId: 'other' } },
    { snapshot: { ...plan.preview.snapshot, id: 'other' } },
    { environment: { ...plan.preview.environment, policy: { ...plan.preview.environment.policy, wallMs: 1 } } }
  ]) {
    const preview = { ...plan.preview, ...change };
    const session = start();
    assert.equal(session.consume({ preview, digest: actionPlanDigest(preview) }).reason, 'changed');
    assert.equal(session.consume(plan).reason, 'changed');
    assert.equal(start().consume({ preview, digest: plan.digest }).reason, 'changed');
  }
  assert.throws(() => createApprovalDryRun({ preview: plan.preview, digest: 'bad' }, { expiresAt: 1 }), TypeError);
});

test('unknown simulation outcome stays closed after lost acknowledgement or comparison error', async t => {
  const plan = await planRepositoryAction(await fixture(t));
  const session = createApprovalDryRun(plan, { expiresAt: 200, clock: () => 100 });
  assert.deepEqual(session.consume(plan, { simulateLostAcknowledgement: true }), {
    mode: 'simulation', decision: 'refused', reason: 'indeterminate', state: 'indeterminate', execution: 'closed'
  });
  assert.equal(session.consume(plan).reason, 'indeterminate');
  assert.equal(session.cancel().state, 'indeterminate');
  const fault = createApprovalDryRun(plan, { expiresAt: 200, clock: () => { throw new Error('fixture'); } });
  assert.equal(fault.consume(plan).reason, 'indeterminate');
  assert.equal(fault.consume(plan).decision, 'refused');
});
