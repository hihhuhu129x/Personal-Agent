import { createHash } from 'node:crypto';
import path from 'node:path';
import { allowedPathName, analyzeRepository, createRepositoryScope, repositoryIdentity } from '../tools/github-agent.mjs';
import { buildRepositoryMap } from '../tools/repository-map.mjs';
import { toolCatalog, validateRepositoryAction } from './tool-contract.mjs';
import { bindEvidence, EvidenceError } from './task-evidence.mjs';

export function boundedRepositoryPath(root, value) {
  if (typeof value !== 'string' || !value || /^[/\\]{2}/u.test(value)) return null;
  const normalized = value.replaceAll('\\', '/').replace(/^\.\//u, '');
  const parts = normalized.split('/');
  if (parts.some(part => part === '..' || part === '.')) return null;
  const selected = path.resolve(root).replaceAll('\\', '/').replace(/\/$/u, '') + '/';
  const absolute = path.isAbsolute(value) && path.resolve(value).replaceAll('\\', '/');
  // On Windows path.relative can erase a spelling difference in the root.
  // The reader cannot assume this directory is case-insensitive.
  if (absolute && !absolute.startsWith(selected)) return null;
  const relative = absolute ? absolute.slice(selected.length) : normalized;
  if (!relative || path.isAbsolute(relative) || relative.split('/').some(part => !allowedPathName(part)
    || part.startsWith('.') || /^(?:node_modules|vendor|dist|build|coverage|backups|memory|models|projects|__pycache__)$/iu.test(part))) return null;
  return relative;
}

function inventoryCoverage(structure, risks, report) {
  return { truncated:structure.truncated, rootListingTruncated:structure.rootListingTruncated,
    outputLimited:report.outputLimited, omitted:report.omitted ?? {},
    linksSkipped:risks.find(risk => risk.code === 'links-skipped')?.count ?? 0,
    unreadableDirectories:risks.find(risk => risk.code === 'unreadable-directories')?.count ?? 0,
    excludesInstallTree:true };
}

function diagnosticAnalysis(report, target) {
  const declaredIn = Object.entries(report.manifest.dependencies ?? {}).flatMap(([field, entries]) =>
    entries.some(entry => entry.name === target && entry.kind !== 'invalid') ? [field] : []);
  return { manifest:report.manifest.status, nodeEngine:report.manifest.runtime?.nodeEngine ?? null, declaredIn,
    dependencyNamesFiltered:report.risks.some(risk => risk.code === 'manifest-names-filtered'),
    lockfileObserved:report.lockfiles.includes('package-lock.json') || report.lockfiles.includes('npm-shrinkwrap.json'),
    coverage:inventoryCoverage(report.structure, report.risks, report) };
}

function summarizeAnalysis(report) {
  const riskCounts = Object.create(null);
  for (const { code } of report.risks) riskCounts[code] = (riskCounts[code] ?? 0) + 1;
  return {
    languages: report.languages,
    technologies: report.technologies,
    manifest: report.manifest.status,
    runtime: report.manifest.runtime,
    dependencyEntries: Object.values(report.manifest.dependencies ?? {}).reduce((sum, group) => sum + group.length, 0),
    riskCounts,
    inventoryLimited: report.structure.truncated,
    outputLimited: report.outputLimited
  };
}

const runners = new Map([
  ['analyze', async (scope, _, signal, observeManifest, diagnostic) => {
    const report = await analyzeRepository('.', { scope, signal, observeManifest });
    return diagnostic ? diagnosticAnalysis(report, diagnostic.module) : summarizeAnalysis(report);
  }],
  ['map', async (scope, args, signal, observeManifest, diagnostic) => {
    let inventory;
    const observeInventory = diagnostic ? result => { inventory = result; } : undefined;
    const report = await buildRepositoryMap('.', { scope, signal, maxBytes: args.maxBytes, observeManifest, observeInventory });
    if (diagnostic) {
      const { structure, risks } = inventory;
      const pathObserved = report.files.some(file => file.path === diagnostic.path);
      const candidates = pathObserved ? [] : report.files.filter(file => file.path.toLowerCase() === diagnostic.path.toLowerCase());
      return { pathObserved, ...(candidates.length === 1 && { pathCandidate:candidates[0].path }),
        coverage: { ...inventoryCoverage(structure, risks, report),
          omitted:{ paths:report.scan.paths - report.files.length, imports:report.scan.imports - report.imports.length },
          sourceReadLimited:report.scan.sourcesRead < report.scan.sourceCandidates,
          roleFiltered:true } };
    }
    // Keep relative navigation evidence and omit imported names.
    const { files, scan, outputLimited } = report;
    const imports = report.imports.map(({ from, to, kind }) => ({ from, to, kind }));
    return { files, imports, scan, outputLimited };
  }]
]);

export function repositoryTools(scope, names, diagnostic) {
  const catalog = toolCatalog(names);
  return {
    catalog,
    validate(name, args) {
      return validateRepositoryAction(name, args, catalog);
    },
    run(name, args, signal, observeManifest) {
      return runners.get(name)(scope, args, signal, observeManifest, diagnostic);
    }
  };
}

export async function inspectDiagnosticRepository(project, operation, signal) {
  if (project.event !== operation.parameters.event || operation.tool === 'map'
    && boundedRepositoryPath(project.root,project.path) !== project.path)
    throw new EvidenceError('scope-mismatch', 'repository-root');
  signal?.throwIfAborted();
  const scope = await createRepositoryScope(project.root);
  const signature = async () => createHash('sha256').update(await repositoryIdentity(scope, signal)).digest('hex').slice(0, 24);
  const identity = await signature();
  if (project.identity && identity !== project.identity)
    throw new EvidenceError('evidence-conflict', 'repository-root');
  const binding = await bindEvidence(scope, signal);
  const tools = repositoryTools(scope, [operation.tool], project);
  if (tools.validate(operation.tool, {})) throw new EvidenceError('scope-mismatch', 'repository-root');
  const data = await tools.run(operation.tool, {}, signal, binding.verifyManifest);
  await binding.recheck();
  if (await signature() !== identity) throw new EvidenceError('evidence-conflict', 'repository-root');
  return { status:'ok', event:operation.parameters.event, identity, ...data };
}
