import { createHash } from 'node:crypto';
import { lstat, mkdir, opendir, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { reviewSignals } from './review-signals.mjs';

const limits = { depth: 4, entries: 10000, rootNames: 100, manifestBytes: 256 * 1024 };
const maxAnalyzeBytes = 64 * 1024;
const ignoredDirectories = new Set([
  'node_modules', 'vendor', 'dist', 'build', 'coverage', 'backups', 'memory', 'models', 'projects', '__pycache__'
]);
const languagesByExtension = {
  '.js': 'JavaScript', '.mjs': 'JavaScript', '.cjs': 'JavaScript', '.jsx': 'JavaScript',
  '.ts': 'TypeScript', '.tsx': 'TypeScript', '.mts': 'TypeScript', '.cts': 'TypeScript',
  '.py': 'Python', '.go': 'Go', '.rs': 'Rust', '.java': 'Java', '.kt': 'Kotlin',
  '.rb': 'Ruby', '.php': 'PHP', '.cs': 'C#', '.c': 'C', '.cpp': 'C++',
  '.sh': 'Shell', '.ps1': 'PowerShell', '.bat': 'Batch', '.cmd': 'Batch',
  '.html': 'HTML', '.css': 'CSS', '.sql': 'SQL'
};
const markers = {
  'package.json': 'Node.js', 'tsconfig.json': 'TypeScript', 'pyproject.toml': 'Python',
  'requirements.txt': 'Python', 'go.mod': 'Go', 'Cargo.toml': 'Rust',
  'pom.xml': 'Maven', 'build.gradle': 'Gradle', 'build.gradle.kts': 'Gradle',
  'Gemfile': 'Ruby', 'composer.json': 'PHP', 'Dockerfile': 'Docker',
  'compose.yaml': 'Docker Compose', 'compose.yml': 'Docker Compose',
  'docker-compose.yml': 'Docker Compose', 'docker-compose.yaml': 'Docker Compose',
  '.github/workflows': 'GitHub Actions'
};
const lockManagers = {
  'package-lock.json': 'npm', 'npm-shrinkwrap.json': 'npm', 'pnpm-lock.yaml': 'pnpm',
  'yarn.lock': 'yarn', 'bun.lock': 'bun', 'bun.lockb': 'bun'
};
const dependencyFields = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const lifecycle = /^(?:(?:pre|post)?(?:install|prepare|publish|version|start|stop|restart|test)|prepublishOnly|prepack|postpack|dependencies)$/;
const scriptSignals = [
  ['network-or-fetch', /\b(curl|wget|invoke-webrequest|invoke-restmethod|iwr|irm|fetch|npx|dlx)\b|https?:\/\//i],
  ['shell-or-evaluation', /\b(powershell|pwsh|bash|sh|cmd|eval)\b|\bnode\s+(?:-e\b|--eval\b)|[|;&<>]/i],
  ['destructive-command', /\b(rm|rmdir|del|erase|remove-item|format|diskpart)\b/i],
  ['privilege-or-container', /\b(sudo|runas|docker|podman)\b/i]
];
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const remotePath = value => /^(?:[\\/]{2}|[a-z][a-z\d+.-]*:\/\/)/i.test(value);
const scopeRoots = new WeakMap();
const sensitive = /(?:^|[.@$/ :_-])(?:credentials?|secrets?|tokens?|passwords?|passwd|auth|api[-_ ]?keys?|private[-_ ]?keys?|wallets?|keypairs?|cookies?)(?:[.@$/ :_-]|$)/i;
const tokenShape = /(?:sk-(?:(?:proj|test|live)-)?[a-z\d_-]{12,}|gh[pousr]_[a-z\d]{16,}|(?:AKIA|ASIA)[A-Z\d]{16})/i;

export function looksSensitive(name) {
  return sensitive.test(name.replace(/([a-z\d])([A-Z])/g, '$1-$2'))
    || /^(?:credentials|secrets|id_rsa|id_ed25519)/i.test(name)
    || /\.(?:pem|key|pfx|p12)$/i.test(name)
    || tokenShape.test(name);
}

export const allowedPathName = name => /^[\w. -]{1,100}$/.test(name) && !looksSensitive(name);
const allowedScriptName = name => /^[\w.:-]{1,100}$/.test(name) && !looksSensitive(name);
const allowedDependencyName = name => name.length <= 214
  && /^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) && !looksSensitive(name);

async function inventory(root, risks, collectFiles, signal) {
  const rootFiles = new Set();
  const files = [];
  const rootDirectories = new Set();
  const technologies = new Set();
  const languageCounts = new Map();
  const pending = [{ directory: root, relative: '', depth: 0 }];
  let visitedEntries = 0;
  let skippedLinks = 0;
  let unreadableDirectories = 0;
  let truncated = false;

  while (pending.length && visitedEntries < limits.entries) {
    signal?.throwIfAborted();
    const { directory, relative, depth } = pending.pop();
    const children = [];
    // Canonicalize before opening a discovered directory to skip aliases and junctions.
    try {
      if ((await realpath(directory)) !== directory || !(await lstat(directory)).isDirectory()) {
        skippedLinks++;
        continue;
      }
      signal?.throwIfAborted();
      for await (const entry of await opendir(directory)) {
        signal?.throwIfAborted();
        if (visitedEntries === limits.entries) {
          truncated = true;
          break;
        }
        visitedEntries++;
        const name = entry.name;
        const item = relative ? relative + '/' + name : name;
        if (entry.isSymbolicLink()) {
          skippedLinks++;
          continue;
        }
        if (item === '.git' && (entry.isDirectory() || entry.isFile())) {
          technologies.add('Git');
          continue;
        }
        if (item === '.github/workflows' && entry.isDirectory()) {
          technologies.add(markers[item]);
        }
        if ((name.startsWith('.') && item !== '.github' && item !== '.github/workflows')
          || !allowedPathName(name)) continue;
        if (entry.isDirectory() && !ignoredDirectories.has(name.toLowerCase())) {
          if (depth === 0) rootDirectories.add(name);
          if (depth < limits.depth) {
            children.push({ directory: path.join(directory, name), relative: item, depth: depth + 1 });
          } else {
            truncated = true;
          }
        }
        if (entry.isFile()) {
          if (collectFiles) files.push(item);
          if (depth === 0) rootFiles.add(name);
          if (Object.hasOwn(markers, name)) technologies.add(markers[name]);
          if (name.endsWith('.csproj')) technologies.add('.NET');
          const language = languagesByExtension[path.extname(name).toLowerCase()];
          if (language) languageCounts.set(language, (languageCounts.get(language) ?? 0) + 1);
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (depth === 0) throw error;
      unreadableDirectories++;
    }
    children.sort((a, b) => a.relative < b.relative ? 1 : a.relative > b.relative ? -1 : 0);
    pending.push(...children);
  }
  truncated ||= pending.length > 0;
  if (skippedLinks) risks.push({ code: 'links-skipped', count: skippedLinks });
  if (unreadableDirectories) risks.push({ code: 'unreadable-directories', count: unreadableDirectories });
  return {
    files, rootFiles, technologies, languageCounts,
    structure: {
      directories: [...rootDirectories].sort().slice(0, limits.rootNames),
      files: [...rootFiles].sort().slice(0, limits.rootNames),
      rootListingTruncated: rootDirectories.size > limits.rootNames || rootFiles.size > limits.rootNames,
      visitedEntries, truncated
    }
  };
}

export async function readBoundedFile(filename, maxBytes, signal) {
  let status;
  try {
    signal?.throwIfAborted();
    const metadata = await lstat(filename);
    if (!metadata.isFile() || metadata.nlink !== 1 || (await realpath(filename)) !== filename) {
      status = 'skipped';
    } else if (metadata.size > maxBytes) {
      status = 'too-large';
    } else {
      signal?.throwIfAborted();
      const file = await open(filename, 'r');
      try {
        const opened = await file.stat();
        if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== metadata.ino || opened.dev !== metadata.dev) {
          return { status: 'skipped' };
        }
        const buffer = Buffer.alloc(maxBytes + 1);
        let length = 0;
        while (length < buffer.length) {
          signal?.throwIfAborted();
          const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
          if (!bytesRead) break;
          length += bytesRead;
        }
        if (length > maxBytes) {
          status = 'too-large';
        } else {
          return { status: 'ok', buffer: buffer.subarray(0, length) };
        }
      } finally {
        await file.close();
      }
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error.code === 'ENOENT') return { status: 'missing' };
    status = 'unreadable';
  }
  return { status };
}

function manifestFingerprint(result) {
  return result.status === 'ok'
    ? 'sha256:' + createHash('sha256').update(result.buffer).digest('hex')
    : result.status;
}

export async function readRepositoryManifest(root, maxBytes, signal, observeManifest) {
  const result = await readBoundedFile(path.join(root, 'package.json'),
    observeManifest ? limits.manifestBytes : maxBytes, signal);
  const bounded = result.status === 'ok' && result.buffer.length > maxBytes ? { status: 'too-large' } : result;
  observeManifest?.(manifestFingerprint(result), bounded.status);
  return bounded;
}

async function readManifest(root, risks, signal, observeManifest) {
  const result = await readRepositoryManifest(root, limits.manifestBytes, signal, observeManifest);
  signal?.throwIfAborted();
  let { status } = result;
  if (status === 'ok') {
    try {
      const manifest = JSON.parse(result.buffer.toString('utf8').replace(/^\uFEFF/, ''));
      if (record(manifest)) return { status, manifest };
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    status = 'invalid';
  }
  if (status === 'missing') return { status };
  risks.push({ code: 'manifest-' + status, file: 'package.json' });
  return { status };
}

function summarizeManifest(manifest, risks, review) {
  const dependencies = {};
  let filteredNames = 0;
  for (const field of dependencyFields) {
    if (!Object.hasOwn(manifest, field)) continue;
    if (!record(manifest[field])) {
      risks.push({ code: 'invalid-manifest-field', field });
      continue;
    }
    dependencies[field] = [];
    for (const name of Object.keys(manifest[field]).sort()) {
      if (!allowedDependencyName(name)) {
        filteredNames++;
        continue;
      }
      const spec = manifest[field][name];
      if (typeof spec === 'string' && spec.length <= 120 && spec.trim() && /^(?:[*~^<>=| .xX\d-]+|latest)$/.test(spec)) {
        dependencies[field].push({ name, version: spec });
        continue;
      }
      const kind = typeof spec !== 'string' ? 'invalid' : 'unclassified';
      if (kind === 'invalid' || /^(?:https?:|git|ssh:|file:|link:|github:|gitlab:|bitbucket:|[.\\/])|[/:]/i.test(spec)) {
        risks.push({ code: kind === 'invalid' ? 'invalid-dependency' : 'unusual-dependency-source', field, name });
      }
      dependencies[field].push({ name, kind });
    }
  }

  const scripts = [];
  if (Object.hasOwn(manifest, 'scripts') && !record(manifest.scripts)) {
    risks.push({ code: 'invalid-manifest-field', field: 'scripts' });
  }
  const declaredScripts = record(manifest.scripts) ? manifest.scripts : {};
  for (const name of Object.keys(declaredScripts).sort()) {
    if (!allowedScriptName(name)) {
      filteredNames++;
      continue;
    }
    const command = declaredScripts[name];
    if (typeof command !== 'string' || !command.trim()) {
      risks.push({ code: 'invalid-script', name });
      continue;
    }
    const signals = scriptSignals.filter(([, pattern]) => pattern.test(command)).map(([signal]) => signal);
    const base = /^(?:pre|post)(.+)$/.exec(name)?.[1];
    const paired = base && Object.hasOwn(declaredScripts, base)
      && typeof declaredScripts[base] === 'string' && declaredScripts[base].trim();
    if (lifecycle.test(name) || paired) signals.unshift('lifecycle-script');
    for (const code of signals) risks.push({ code, script: name });
    if (review) {
      if (command.length > 1024) risks.push({ code: 'script-scan-limited', script: name });
      for (const code of reviewSignals(command.slice(0, 1024))) {
        if (!signals.includes(code)) risks.push({ code, script: name });
      }
    }
    scripts.push({ name, signals, placeholder: name === 'test' && /no test specified/i.test(command) });
  }
  if (filteredNames) risks.push({ code: 'manifest-names-filtered', count: filteredNames });
  const runtime = {};
  if (manifest.type === 'module' || manifest.type === 'commonjs') runtime.moduleType = manifest.type;
  const nodeEngine = manifest.engines?.node;
  if (typeof nodeEngine === 'string' && nodeEngine.length <= 120 && /^(?:\*|(?=.*\d)[*~^<>=| .xX\d-]+)$/.test(nodeEngine)) {
    runtime.nodeEngine = nodeEngine;
  }
  return { dependencies, scripts, ...(Object.keys(runtime).length && { runtime }),
    ...(review && { declarations: reviewDeclarations(manifest) }) };
}

function reviewDeclarations(manifest) {
  const select = (field, vocabulary) => {
    if (!Object.hasOwn(manifest, field)) return { status: 'missing' };
    const values = manifest[field];
    if (!Array.isArray(values) || !values.length || values.length > 24
      || !values.every(value => typeof value === 'string' && vocabulary.includes(value.replace(/^!/, '')))) {
      return { status: 'unclassified' };
    }
    return { status: 'declared', values };
  };
  const license = manifest.license;
  let licenseClaim = { status: Object.hasOwn(manifest, 'license') ? 'unclassified' : 'missing' };
  if (typeof license === 'string' && license.length <= 96 && !looksSensitive(license)) {
    if (/^SEE LICENSE IN /i.test(license)) licenseClaim = { status: 'file-reference' };
    else if (/^[A-Za-z0-9][A-Za-z0-9.+() -]*$/.test(license)) licenseClaim = { status: 'declared', value: license };
  }
  return {
    license: licenseClaim,
    workspaces: Object.hasOwn(manifest, 'workspaces'),
    os: select('os', ['win32', 'linux', 'darwin', 'freebsd', 'openbsd', 'aix', 'sunos', 'android', 'any']),
    cpu: select('cpu', ['x64', 'ia32', 'arm', 'arm64', 'ppc64', 's390x', 'riscv64', 'loong64', 'any'])
  };
}

function suggestedCommands(data, manifest, lockfiles, risks) {
  const managers = new Set(lockfiles.map(name => lockManagers[name]));
  const declared = /^(npm|pnpm|yarn|bun)@/.exec(
    typeof manifest.packageManager === 'string' ? manifest.packageManager : ''
  )?.[1];
  if (managers.size > 1 || (declared && managers.size && !managers.has(declared))) {
    risks.push({ code: 'package-manager-conflict' });
    return null;
  }
  if (Object.hasOwn(manifest, 'packageManager') && !declared) {
    risks.push({ code: 'unrecognized-package-manager' });
    return null;
  }
  const manager = declared ?? [...managers][0] ?? 'npm';
  const names = new Set(data.scripts.filter(script => !script.placeholder).map(script => script.name));
  const runScript = name => names.has(name) ? manager + ' run ' + name : null;
  return {
    manager,
    basis: declared ? 'packageManager' : lockfiles.length ? 'lockfile' : 'default',
    install: manager === 'npm' && lockfiles.length ? 'npm ci' : manager + ' install',
    run: runScript('start') ?? runScript('dev'),
    test: runScript('test')
  };
}

function localPath(location, base = process.cwd()) {
  if (typeof location !== 'string' || !location || location.includes('\0')
    || remotePath(location) || (process.platform === 'win32' && /^[a-z]:(?![\\/])/i.test(location))) {
    throw new Error('Use a local directory path.');
  }
  const requested = path.resolve(base, location);
  if (remotePath(requested)) throw new Error('Use a local directory path.');
  return requested;
}

async function canonicalDirectory(requested) {
  const { root: volume } = path.parse(requested);
  let directory = volume;
  for (const component of requested.slice(volume.length).split(path.sep).filter(Boolean)) {
    directory = path.join(directory, component);
    const metadata = await lstat(directory);
    if (metadata.isSymbolicLink()) throw new Error('Directory path traverses a symlink or junction.');
    if (!metadata.isDirectory()) throw new Error('Use a local directory path.');
  }
  const root = await realpath(requested);
  if (remotePath(root)) throw new Error('Use a local directory path.');
  if (path.relative(requested, root) !== '') {
    throw new Error('Directory path traverses a symlink or junction. Use its canonical path.');
  }
  return root;
}

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

export async function ensureLocalDirectory(location) {
  const requested = localPath(location);
  try {
    return await canonicalDirectory(requested);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const parent = await canonicalDirectory(path.dirname(requested));
  try {
    await mkdir(path.join(parent, path.basename(requested)), { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  return canonicalDirectory(requested);
}

export function resolveLocalDirectory(location) {
  return canonicalDirectory(localPath(location));
}

// Read only the local ref. Git configuration, hooks, alternates and worktree
// pointers are intentionally outside this metadata read.
export async function readRepositoryCommit(location, signal) {
  try {
    const root = await resolveLocalDirectory(location);
    const git = await canonicalDirectory(path.join(root, '.git'));
    const read = (name, limit) => readBoundedFile(path.join(git, name), limit, signal);
    const commit = /^[a-f0-9]{40}$/u;
    const head = await read('HEAD', 512);
    if (head.status !== 'ok') return null;
    const value = head.buffer.toString('utf8').trim();
    if (commit.test(value)) return value;
    const ref = /^ref: (refs\/heads\/(?:[a-z0-9_-][a-z0-9_.-]*\/)*[a-z0-9_-][a-z0-9_.-]*)$/iu.exec(value)?.[1];
    if (!ref || ref.includes('..')) return null;
    const direct = await read(ref, 128);
    if (direct.status === 'ok') {
      const id = direct.buffer.toString('utf8').trim();
      return commit.test(id) ? id : null;
    }
    if (direct.status !== 'missing') return null;
    const packed = await read('packed-refs', 32 * 1024);
    if (packed.status !== 'ok') return null;
    for (const line of packed.buffer.toString('utf8').split(/\r?\n/u)) {
      if (line.slice(41) === ref && line[40] === ' ' && commit.test(line.slice(0, 40))) return line.slice(0, 40);
    }
    return null;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

export async function createRepositoryScope(allowedRoot) {
  const root = await resolveLocalDirectory(allowedRoot);
  const scope = Object.freeze({});
  scopeRoots.set(scope, root);
  return scope;
}

export async function readScopedRootFile(scope, name, maxBytes, signal) {
  signal?.throwIfAborted();
  const root = scopeRoots.get(scope);
  if (!root || typeof name !== 'string' || name.startsWith('.') || !allowedPathName(name)
    || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 65536) {
    throw new TypeError('Expected a scoped root filename and bounded read.');
  }
  await canonicalDirectory(root);
  return readBoundedFile(path.join(root, name), maxBytes, signal);
}

export async function repositoryIdentity(scope, signal) {
  signal?.throwIfAborted();
  const root = scopeRoots.get(scope);
  if (!root) throw new TypeError('Expected a trusted repository scope.');
  await canonicalDirectory(root);
  const stat = await lstat(root, { bigint: true });
  if (!stat.isDirectory() || stat.ino === 0n) throw new Error('Repository identity unavailable.');
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}

export async function repositoryCheckpoint(scope, signal) {
  const identity = await repositoryIdentity(scope, signal);
  const root = scopeRoots.get(scope);
  const manifest = await readBoundedFile(path.join(root, 'package.json'), limits.manifestBytes, signal);
  return {
    root: identity,
    manifest: manifestFingerprint(manifest)
  };
}

export async function inspectRepository(location, { collectFiles = false, scope, signal } = {}) {
  signal?.throwIfAborted();
  const allowedRoot = scopeRoots.get(scope);
  if (scope !== undefined && !allowedRoot) throw new TypeError('Expected a trusted repository scope.');
  const requested = localPath(location, allowedRoot);
  if (allowedRoot && !isWithin(allowedRoot, requested)) throw new Error('Directory is outside the allowed root.');
  const root = await canonicalDirectory(requested);
  if (allowedRoot && !isWithin(allowedRoot, root)) throw new Error('Directory is outside the allowed root.');
  const risks = [];
  const listing = await inventory(root, risks, collectFiles, signal);
  return { root, risks, ...listing };
}

function boundAnalyze(report) {
  const bytes = () => Buffer.byteLength(JSON.stringify(report, null, 2)) + 1;
  report.maxBytes = maxAnalyzeBytes;
  report.outputLimited = false;
  if (bytes() <= maxAnalyzeBytes) return report;

  report.outputLimited = true;
  report.omitted = {};
  const lists = [];
  function addGroup(container, key, label, sort) {
    const values = container?.[key];
    if (!values?.length) return;
    if (sort) values.sort(sort);
    lists.push({ container, key, label, values });
    container[key] = [];
    report.omitted[label] = values.length;
  }
  addGroup(report.structure, 'directories', 'structure.directories');
  addGroup(report.structure, 'files', 'structure.files');
  addGroup(report, 'rootMarkers', 'rootMarkers');
  addGroup(report, 'risks', 'risks', (a, b) => Number(Boolean(a.script || a.name)) - Number(Boolean(b.script || b.name)));
  const preferred = script => script.signals.length > 0 || ['start', 'dev', 'test'].includes(script.name);
  addGroup(report.manifest, 'scripts', 'manifest.scripts', (a, b) => Number(preferred(b)) - Number(preferred(a)));
  for (const field of dependencyFields) addGroup(report.manifest.dependencies, field, 'manifest.' + field);

  if (bytes() > maxAnalyzeBytes) throw new RangeError('Repository metadata exceeds the analyze report budget.');
  for (const [index, { container, key, label, values }] of lists.entries()) {
    const used = bytes();
    const ceiling = used + Math.floor((maxAnalyzeBytes - used) / (lists.length - index));
    let low = 0;
    let high = values.length;
    while (low < high) {
      const count = Math.ceil((low + high) / 2);
      container[key] = values.slice(0, count);
      report.omitted[label] = values.length - count;
      if (bytes() <= ceiling) low = count;
      else high = count - 1;
    }
    container[key] = values.slice(0, low);
    if (low === values.length) delete report.omitted[label];
    else report.omitted[label] = values.length - low;
  }
  return report;
}

export async function analyzeRepository(location, { scope, signal, observeManifest, review = false } = {}) {
  const { root, risks, rootFiles, technologies, languageCounts, structure } = await inspectRepository(location, { scope, signal });
  const rootMarkers = [...rootFiles].filter(name => Object.hasOwn(markers, name) || name.endsWith('.csproj')).sort();
  const lockfiles = [...rootFiles].filter(name => Object.hasOwn(lockManagers, name)).sort();
  const { status, manifest } = await readManifest(root, risks, signal, observeManifest);
  const summary = manifest ? summarizeManifest(manifest, risks, review) : null;
  if (rootFiles.has('binding.gyp')) risks.push({ code: 'native-build', file: 'binding.gyp' });
  for (const name of [...rootFiles].sort()) {
    if (/^Dockerfile$|^compose\.ya?ml$|^docker-compose\.ya?ml$/.test(name)) {
      risks.push({ code: 'container-configuration', file: name });
    }
  }
  if (technologies.has('GitHub Actions')) risks.push({ code: 'workflow-present', path: '.github/workflows' });
  return boundAnalyze({
    schemaVersion: 1, root, structure,
    languages: [...languageCounts.keys()].sort().map(name => ({ name, files: languageCounts.get(name) })),
    technologies: [...technologies].sort(),
    rootMarkers, lockfiles,
    manifest: { status, ...summary },
    commands: manifest ? suggestedCommands(summary, manifest, lockfiles, risks) : null,
    risks
  });
}
