import os from 'node:os';
import { createHash } from 'node:crypto';
import { analyzeRepository, createRepositoryScope, readRepositoryCommit, readScopedRootFile, repositoryIdentity } from './github-agent.mjs';
import { extractReadme, identifyLicense, licenseValue } from './review-documents.mjs';
import { parsePyproject, parseRequirements } from './review-python.mjs';
import { compareVersionRange } from './node-version-range.mjs';

const files = {
  readme: { names: ['README.md', 'readme.md', 'README.rst', 'readme.rst', 'README.txt', 'readme.txt', 'README', 'readme'], kib: 64 },
  license: { names: ['LICENSE', 'license', 'LICENSE.md', 'license.md', 'LICENSE.txt', 'license.txt', 'COPYING', 'copying'], kib: 24 },
  pyproject: { names: ['pyproject.toml'], kib: 32 },
  requirements: { names: ['requirements.txt'], kib: 32 }
};
const maximumOutput = 32 * 1024;
const timeoutMs = 5000;
const maxInputBytes = (256 + 64 + 24 + 32 + 32) * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });
export const unsupportedNpmWorkflowMarkers = Object.freeze(['yarn.lock', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'bun.lock', 'bun.lockb',
  'lerna.json', 'pyproject.toml', 'requirements.txt', 'Dockerfile', 'compose.yml', 'compose.yaml', 'docker-compose.yml', 'docker-compose.yaml']);
const compatible = value => value ? 'matches' : 'mismatch';
const pathSource = (path, field) => ({ path, ...(field && { field }) });

async function readDocument(scope, listing, { names, kib }, signal, observe) {
  const selected = names.map(name => listing.find(item => item.toLowerCase() === name.toLowerCase())).find(Boolean);
  for (const path of selected ? [selected] : names) {
    const result = await readScopedRootFile(scope, path, kib * 1024, signal);
    if (result.status === 'missing') continue;
    if (result.status !== 'ok') return { path, status: result.status };
    if (observe) observe('sha256:' + createHash('sha256').update(result.buffer).digest('hex'));
    try {
      const text = utf8.decode(result.buffer);
      return text.includes('\0') ? { path, status: 'invalid' } : { path, status: 'ok', text };
    } catch {
      return { path, status: 'invalid' };
    }
  }
  return { path: names[0], status: 'missing' };
}

function compareList(values, actual) {
  const allowed = values.filter(value => !value.startsWith('!'));
  return compatible(!values.includes('!' + actual) && (!allowed.length || allowed.includes(actual) || allowed.includes('any')));
}

const systemNames = { windows: 'win32', linux: 'linux', macos: 'darwin' };
const systemExclusion = /^(?:(?:requires|only supports?) (windows|linux|macos)|(windows|linux|macos) only)[.!]?$/i;
const explicitlyUnsupported = /^(windows|linux|macos) (?:is )?(?:not supported|unsupported)[.!]?$/i;
const memoryMinimum = /^(?:(?:at least|minimum(?: of)?) (\d{1,5}) GiB (?:of )?RAM|RAM: (?:at least|minimum(?: of)?) (\d{1,5}) GiB)[.!]?$/i;

function assessCompatibility(runtime, declarations, requirements, host, ecosystems) {
  const checks = [];
  for (const claim of runtime) {
    checks.push({ name: claim.name, basis: 'declared-runtime', required: claim.range, source: claim.source,
      status: claim.name === 'Node.js' ? compareVersionRange(host.nodeVersion, claim.range, { extended: false }) : 'unknown' });
  }
  for (const name of ecosystems) {
    if (!runtime.some(claim => claim.name === name)) checks.push({ name, basis: 'missing-runtime', status: 'unknown' });
  }
  for (const [name, value] of [['os', host.platform], ['cpu', host.architecture]]) {
    const claim = declarations[name];
    if (claim?.status && claim.status !== 'missing') checks.push({ name, basis: 'manifest-list', source: pathSource('package.json', name),
      ...(claim.values && { required: claim.values }), status: claim.values ? compareList(claim.values, value) : 'unknown' });
  }
  for (const { quote, source } of requirements) {
    const plain = quote.replace(/\*\*/gu, '');
    const exclusive = systemExclusion.exec(plain);
    const unsupported = explicitlyUnsupported.exec(plain);
    const memory = memoryMinimum.exec(plain);
    if (exclusive || unsupported) {
      const expected = systemNames[(exclusive?.[1] ?? exclusive?.[2] ?? unsupported[1]).toLowerCase()];
      checks.push({ name: 'os', basis: 'documented-requirement', source, status: compatible((host.platform === expected) === Boolean(exclusive)) });
    } else if (memory && Number.isSafeInteger(host.totalRamBytes) && host.totalRamBytes > 0) {
      const minimumGiB = Number(memory[1] ?? memory[2]);
      checks.push({ name: 'ram', basis: 'documented-requirement', source, minimumGiB, status: compatible(host.totalRamBytes >= minimumGiB * 1024 ** 3) });
    } else {
      checks.push({ name: 'requirement', basis: 'documented-requirement', source, status: 'unknown' });
    }
  }
  const conflicts = [...new Set(checks.map(item => item.name))].filter(name => {
    const results = new Set(checks.filter(item => item.name === name).map(item => item.status));
    return results.has('matches') && results.has('mismatch');
  });
  return {
    host, checks, conflictingChecks: conflicts,
    status: conflicts.length ? 'conflicting-evidence' : checks.some(item => item.status === 'mismatch') ? 'mismatch'
      : checks.some(item => item.status === 'matches') ? 'some-checks-match' : 'unknown',
    unverified: ['installation', 'actual-execution', 'python-runtime', 'gpu-drivers', 'hardware-compatibility']
  };
}

function boundReport(report, groups) {
  const size = () => Buffer.byteLength(JSON.stringify(report)) + 1;
  for (const [name, entries] of groups) {
    while (entries.length && size() > maximumOutput) {
      entries.pop();
      report.omitted[name] = (report.omitted[name] ?? 0) + 1;
      report.status = 'partial';
    }
  }
  if (size() > maximumOutput) throw new RangeError('Review output limit exceeded.');
  return report;
}

export function reviewRepository(repository, options) {
  return review(repository, options);
}

export function reviewRepositoryWithEvidence(repository, options) {
  return review(repository, options, true);
}

async function review(repository, { signal: callerSignal } = {}, capture = false) {
  const started = performance.now();
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
  const check = () => {
    signal.throwIfAborted();
    if (performance.now() - started >= timeoutMs) throw new DOMException('Review deadline exceeded.', 'TimeoutError');
  };
  check();
  const scope = await createRepositoryScope(repository);
  const root = capture ? await repositoryIdentity(scope, signal) : null;
  const digests = {};
  const observeManifest = capture ? fingerprint => {
    if (fingerprint.startsWith('sha256:')) digests.packageJson = fingerprint;
  } : undefined;
  const analysis = await analyzeRepository('.', { scope, signal, review: true, observeManifest });
  const documents = {};
  for (const [kind, spec] of Object.entries(files)) {
    check();
    const observe = capture ? digest => { digests[kind] = digest; } : undefined;
    documents[kind] = await readDocument(scope, analysis.structure.files, spec, signal, observe);
  }
  check();

  const doc = extractReadme(documents.readme.text ?? '', documents.readme.path);
  const project = parsePyproject(documents.pyproject.text ?? '', documents.pyproject.path);
  const pip = parseRequirements(documents.requirements.text ?? '', documents.requirements.path);
  const source = { packageJson: { path: 'package.json', status: analysis.manifest.status } };
  for (const [kind, { path, status }] of Object.entries(documents)) source[kind] = { path, status };
  if (source.pyproject.status === 'ok') source.pyproject.projectStatus = project.projectStatus;

  const declarations = analysis.manifest.declarations ?? {};
  const licenseClaims = [...doc.licenses];
  if (declarations.license && declarations.license.status !== 'missing') {
    licenseClaims.unshift({ ...declarations.license, source: pathSource('package.json', 'license') });
  }
  if (project.license) licenseClaims.push(project.license);
  const family = identifyLicense(documents.license.text ?? '');
  if (documents.license.status === 'ok') licenseClaims.push({
    status: family ? 'text-pattern' : 'unidentified-text', ...(family && { value: family }), source: pathSource(documents.license.path)
  });
  const licenseValues = new Set(licenseClaims.map(claim => licenseValue(claim.value ?? '')?.toLowerCase()).filter(Boolean));
  const license = { status: licenseValues.size > 1 ? 'conflict' : licenseClaims.some(claim => claim.value) ? 'observed' : 'unknown',
    claims: licenseClaims, conditions: 'unverified' };

  const nodeEngine = analysis.manifest.runtime?.nodeEngine;
  const runtimes = [...doc.runtimes];
  if (nodeEngine) runtimes.unshift({ name: 'Node.js', range: nodeEngine, source: pathSource('package.json', 'engines.node') });
  if (project.runtime) runtimes.push(project.runtime);
  const groups = Object.entries(analysis.manifest.dependencies ?? {});
  const nodeDependencies = groups.flatMap(([group, items]) => items.slice(0, 16)
    .map(item => ({ ...item, ecosystem: 'Node.js', group, source: pathSource('package.json', group) })));
  const dependencies = [...nodeDependencies, ...[...project.dependencies, ...pip.dependencies]
    .map(item => ({ ...item, ecosystem: 'Python' }))];
  const ecosystems = ['Node.js', 'Python'].filter(name => analysis.technologies.includes(name)
    || name === 'Python' && analysis.languages.some(item => item.name === 'Python')
    || runtimes.some(claim => claim.name === name));
  const host = { platform: process.platform, architecture: process.arch, nodeVersion: process.versions.node, totalRamBytes: os.totalmem() || null };
  const compatibility = assessCompatibility(runtimes, declarations, doc.requirements, host, ecosystems);
  const shellFiles = analysis.languages.filter(item => ['Shell', 'PowerShell', 'Batch'].includes(item.name))
    .reduce((sum, item) => sum + item.files, 0);
  const risks = [...doc.risks, ...(shellFiles ? [{ code: 'shell-files-present', count: shellFiles, source: pathSource('.') }] : []),
    ...analysis.risks.slice(0, 48).map(({ code, script, field, count, file, path }) => ({
    code, ...(script && { script }), ...(count && { count }),
    source: pathSource(file ?? path ?? (script || field || code.startsWith('manifest-') ? 'package.json' : '.'), field)
  }))];
  const limitations = [];
  if (analysis.structure.truncated || analysis.structure.rootListingTruncated) limitations.push('inventory-limited');
  if (analysis.outputLimited || groups.some(([, items]) => items.length > 16) || analysis.risks.length > 48
    || analysis.risks.some(({ code }) => code === 'script-scan-limited')) limitations.push('analysis-output-limited');
  if (doc.limited || project.limited || pip.limited) limitations.push('document-extraction-limited');
  if (Object.values(source).some(({ status }) => !['ok', 'missing'].includes(status))) limitations.push('some-inputs-unavailable');

  const nextSteps = [];
  if (!doc.purpose) nextSteps.push('find-project-purpose');
  nextSteps.push('verify-license-and-dependency-terms', 'verify-system-and-runtime-requirements', 'inspect-installation-and-hooks');
  if (license.status === 'conflict' || compatibility.conflictingChecks.length) nextSteps.unshift('resolve-conflicting-evidence');
  const scripts = ['build', 'test', 'start'].filter(name => analysis.manifest.scripts?.some(item => item.name === name && !item.placeholder));
  const npmProject = analysis.commands?.manager === 'npm' && !declarations.workspaces
    && !analysis.structure.rootListingTruncated && !analysis.structure.truncated
    && !unsupportedNpmWorkflowMarkers.some(name => analysis.structure.files.some(file => file.toLowerCase() === name.toLowerCase()))
    && !ecosystems.includes('Python');
  const projectReadiness = { source: 'local-checkout', commit: await readRepositoryCommit(analysis.root, signal),
    packageManager: analysis.commands?.manager ?? null, scripts,
    proposed: npmProject ? ['install', ...scripts] : [] };
  const report = {
    schemaVersion: 1, kind: 'repository-review', status: limitations.length ? 'partial' : 'completed',
    trust: 'untrusted-repository-data', safety: 'not-assessed-by-static-review',
    source, purpose: doc.purpose, languages: analysis.languages, ecosystems, runtimes,
    nodeModuleType: analysis.manifest.runtime?.moduleType ?? null, dependencies,
    requirements: doc.requirements, license, guidance: doc.guidance, risks, compatibility, nextSteps,
    project: projectReadiness, limitations, omitted: {}, limits: { maxInputBytes, maxOutputBytes: maximumOutput, timeoutMs }
  };
  boundReport(report, [['risks', risks], ['dependencies', dependencies], ['guidance', doc.guidance],
    ['requirements', doc.requirements], ['checks', compatibility.checks]]);
  if (capture && await repositoryIdentity(scope, signal) !== root) throw new Error('Repository identity changed.');
  check();
  return capture ? { report, root, location: analysis.root, digests } : report;
}
