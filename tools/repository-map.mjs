import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { allowedPathName, inspectRepository, looksSensitive, readBoundedFile, readRepositoryManifest } from './github-agent.mjs';
import { leadingImports } from './import-prefix.mjs';

export const defaultMapBytes = 8192;
const minMapBytes = 512;
const maxMapBytes = 65536;
const sourceBytes = 128 * 1024;
const sourceLimit = 128;
const sourceFile = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const otherSource = /\.(?:py|rs|go|java|kt|rb|php|cs|c|cc|cpp|h|hpp|sh|ps1|bat|cmd)$/i;
const testPath = /(?:^|\/)(?:tests?|__tests__|spec)(?:\/|$)|(?:^|\/)test[_.][^/]+|\.(?:test|spec)(?:-d)?\.[^/]+$|_test\.go$/i;
const usualEntrypoint = /(?:^|\/)(?:cli|main|index|app|server|__main__)\.[^.\/]+$/i;
const manifestFile = /^(?:package\.json|tsconfig(?:\.[\w-]+)?\.json|pyproject\.toml|requirements\.txt|go\.mod|Cargo\.toml|pom\.xml|build\.gradle(?:\.kts)?|Gemfile|composer\.json|Dockerfile|(?:docker-)?compose\.ya?ml|[\w.-]+\.csproj)$/i;
const safeSymbol = name => name.length <= 48 && !looksSensitive(name);
const order = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const filePath = (root, relative) => path.join(root, relative);

function role(file) {
  const name = path.posix.basename(file);
  if (manifestFile.test(name)) return { role: 'manifest', basis: 'filename', priority: 5 };
  if (testPath.test(file) && (sourceFile.test(file) || otherSource.test(file))) {
    return { role: 'test', basis: 'filename', priority: 3 };
  }
  if (usualEntrypoint.test(file) && (sourceFile.test(file) || otherSource.test(file))) {
    return { role: 'entrypoint', basis: 'filename', priority: 4 };
  }
  if (sourceFile.test(file) || otherSource.test(file)) return { role: 'module', basis: 'extension', priority: 2 };
  if (/^(?:README|AGENTS|HANDOVER)(?:\.md)?$/i.test(name)) {
    return { role: 'documentation', basis: 'filename', priority: 1 };
  }
  return null;
}

function qualify(base, relative) {
  if (typeof relative !== 'string' || !/^[\w./ -]+$/.test(relative) || relative.startsWith('/')) return null;
  const target = path.posix.join(base, relative);
  if (target === '..' || target.startsWith('../') || !target.split('/').every(allowedPathName)) return null;
  return target;
}

function rootExport(exports) {
  if (typeof exports === 'string') return { value: exports, field: 'exports' };
  if (!exports || typeof exports !== 'object' || Array.isArray(exports)) return {};
  const keys = Object.keys(exports);
  if (keys.every(key => !key.startsWith('.'))) return { value: exports, field: 'exports' };
  if (keys.every(key => key.startsWith('.')) && Object.hasOwn(exports, '.')) {
    return { value: exports['.'], field: 'exports["."]' };
  }
  return {};
}

async function declaredFiles(root, hasPackage, signal, observeManifest) {
  const result = new Map();
  if (!hasPackage && !observeManifest) return result;
  const packageFile = await readRepositoryManifest(root, sourceBytes, signal, observeManifest);
  if (!hasPackage || packageFile.status !== 'ok') return result;
  try {
    const manifest = JSON.parse(packageFile.buffer.toString('utf8').replace(/^\uFEFF/, ''));
    const { value, field } = rootExport(manifest?.exports);
    for (const [specifier, basis, role, priority] of typeof value === 'string'
      ? [[value, field, 'entrypoint', 6]]
      : [[value?.default, field + '.default', 'entrypoint', 6], [value?.types, field + '.types', 'types', 5]]) {
      if (typeof specifier !== 'string' || !specifier.startsWith('./')) continue;
      if (specifier.slice(2).split('/').some(segment => ['.', '..', 'node_modules'].includes(segment))) continue;
      const target = qualify('.', specifier);
      if (target && !result.has(target)) result.set(target, { role, basis: 'package.json#' + basis, priority });
    }

    const bin = manifest?.bin;
    for (const [field, values] of [
      ['main', [manifest?.main]], ['module', [manifest?.module]],
      ['bin', bin && typeof bin === 'object' && !Array.isArray(bin) ? Object.values(bin) : [bin]]
    ]) {
      for (const value of values) {
        const target = qualify('.', value);
        if (target && !result.has(target)) {
          result.set(target, { role: 'entrypoint', basis: 'package.json#' + field, priority: 6 });
        }
      }
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return result;
}

async function isRegular(root, relative) {
  const filename = filePath(root, relative);
  try {
    const metadata = await lstat(filename);
    return metadata.isFile() && metadata.nlink === 1 && (await realpath(filename)) === filename;
  } catch {
    return false;
  }
}

function fit(report, files, edges, limit) {
  // Keep room for both navigation and relationships, then spend spare bytes on paths.
  let used = Buffer.byteLength(JSON.stringify(report)) + 1;
  function add(list, item, ceiling) {
    const size = Buffer.byteLength(JSON.stringify(item)) + Number(list.length > 0);
    if (used + size > ceiling) return false;
    list.push(item);
    used += size;
    return true;
  }
  const pending = [];
  const fileCeiling = edges.length ? used + Math.floor((limit - used) * 0.65) : limit;
  for (const file of files) if (!add(report.files, file, fileCeiling)) pending.push(file);
  for (const edge of edges) add(report.imports, edge, limit);
  for (const file of pending) add(report.files, file, limit);
  report.outputLimited = report.files.length < files.length || report.imports.length < edges.length;
  return report;
}

export async function buildRepositoryMap(location, { maxBytes = defaultMapBytes, scope, signal, observeManifest, observeInventory } = {}) {
  if (!Number.isInteger(maxBytes) || maxBytes < minMapBytes || maxBytes > maxMapBytes) {
    throw new RangeError('Map budget must be an integer from 512 to 65536 bytes.');
  }
  const { root, files, structure, risks } = await inspectRepository(location, { collectFiles: true, scope, signal });
  observeInventory?.({ structure, risks });
  const declared = await declaredFiles(root, files.includes('package.json'), signal, observeManifest);
  const candidates = [];
  for (const file of files.sort()) {
    signal?.throwIfAborted();
    const info = declared.get(file) ?? role(file);
    if (info && await isRegular(root, file)) candidates.push({ path: file, ...info });
  }
  const compare = (a, b) => b.priority - a.priority || order(a.path, b.path);
  candidates.sort(compare);
  const sources = candidates.filter(file => sourceFile.test(file.path));
  const known = new Set(sources.map(file => file.path));
  const incoming = new Map();
  const edges = [];
  let read = 0;
  for (const { path: from } of sources.slice(0, sourceLimit)) {
    const result = await readBoundedFile(filePath(root, from), sourceBytes, signal);
    signal?.throwIfAborted();
    if (result.status !== 'ok') continue;
    read++;
    const source = result.buffer.toString('utf8').replace(/^\uFEFF/, '');
    const seen = new Set();
    for (const { kind, specifier, names } of leadingImports(source)) {
      if (!/^\.\.?\//.test(specifier)) continue;
      const to = qualify(path.posix.dirname(from), specifier);
      if (!known.has(to) || to === from || seen.has(to)) continue;
      seen.add(to);
      incoming.set(to, (incoming.get(to) ?? 0) + 1);
      const identifiers = [...new Set(names.filter(safeSymbol))].sort().slice(0, 6);
      edges.push({ from, to, kind, ...(identifiers.length && { names: identifiers }) });
    }
  }
  signal?.throwIfAborted();
  candidates.sort((a, b) => b.priority - a.priority
    || (incoming.get(b.path) ?? 0) - (incoming.get(a.path) ?? 0) || order(a.path, b.path));
  const rank = new Map(candidates.map((file, index) => [file.path, index]));
  edges.sort((a, b) => rank.get(a.from) - rank.get(b.from) || rank.get(a.to) - rank.get(b.to));
  const report = {
    schemaVersion: 1,
    kind: 'repository-map',
    maxBytes,
    scan: {
      entries: structure.visitedEntries, inventoryLimited: structure.truncated,
      unreadableDirectories: risks.find(risk => risk.code === 'unreadable-directories')?.count ?? 0,
      sourceCandidates: sources.length, sourcesRead: read, paths: candidates.length, imports: edges.length
    },
    outputLimited: false,
    files: [],
    imports: []
  };
  return fit(report, candidates.map(({ path, role, basis }) => ({ path, role, basis })), edges, maxBytes);
}
