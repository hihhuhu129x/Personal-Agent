import { createHash } from 'node:crypto';
import { reviewRepositoryWithEvidence } from './repository-review.mjs';

const digest = value => 'sha256:' + createHash('sha256').update(JSON.stringify(value)).digest('hex');

const policy = Object.freeze({
  id: 'repository-test-preview-v1', network: 'none', rootReadOnly: true,
  hostMounts: false, hostCredentials: false, privileged: false, addedCapabilities: 0,
  cpuMillisPerSecond: 250, memoryBytes: 64 * 1024 * 1024, swapBytes: 0, pids: 16,
  scratchBytes: 1024 * 1024, wallMs: 3000, combinedOutputBytes: 4096
});

const candidates = {
  'Node.js': { runtime: 'Node.js', configuration: 'package.json', suite: null },
  Python: { runtime: 'Python', configuration: 'pyproject.toml or requirements.txt', suite: null }
};

export const actionPlanDigest = preview => digest(preview);

export async function planRepositoryAction(repository, options) {
  const { report, root, location, digests } = await reviewRepositoryWithEvidence(repository, options);
  const files = Object.entries(report.source).map(([kind, source]) => ({
    ...source, digest: digests[kind] ?? null
  }));
  const repositoryId = digest({ root, location });
  const snapshot = {
    id: digest({ repositoryId, files }), coverage: 'review-inputs-only', atomic: false, files
  };
  const ecosystems = report.ecosystems.map(name => ({ ...candidates[name] }));
  const blockedReasons = [
    'execution-closed', 'runner-unverified', 'test-suite-unverified',
    'worker-isolation-unverified', 'full-snapshot-unverified', 'k3-admission-unverified'
  ];
  if (!ecosystems.length) blockedReasons.push('unsupported-ecosystem');
  if (report.status === 'partial') blockedReasons.push('review-partial');
  if (report.compatibility.checks.some(check => check.status === 'mismatch')) {
    blockedReasons.push('declared-environment-mismatch');
  }

  const preview = {
    schemaVersion: 1,
    kind: 'repository-action-preview',
    status: 'blocked',
    execution: 'closed',
    action: 'consider-test-suite',
    scope: { repositoryId, target: 'selected-local-repository' },
    snapshot,
    candidates: ecosystems,
    inputs: {
      requiredForExecution: ['reviewed-source-snapshot', 'verified-dependencies', 'pinned-runner', 'fixed-test-suite'],
      observedDependencyEntries: report.dependencies.length
    },
    environment: {
      host: report.compatibility.host,
      checks: report.compatibility.checks,
      runnerImage: null,
      policy: { ...policy }
    },
    repositoryEvidence: {
      trust: report.trust,
      risks: report.risks.map(({ code, source }) => ({ code, source })),
      limitations: report.limitations,
      omitted: report.omitted,
      reviewLimits: report.limits
    },
    possibleEffects: ['repository-code-execution', 'lifecycle-hooks', 'scratch-writes', 'resource-consumption'],
    blockedReasons
  };
  return { preview, digest: actionPlanDigest(preview) };
}
