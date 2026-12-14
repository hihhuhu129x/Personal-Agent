import { lstat, opendir } from 'node:fs/promises';
import path from 'node:path';
import { looksSensitive, resolveLocalDirectory } from '../tools/github-agent.mjs';
import { normalizeDrive, readWindowsDriveType } from './windows-volume.mjs';

const nativeFs = { lstat, opendir };
const scanLimits = Object.freeze({ entries: 10000, depth: 6, scanMs: 2500, results: 20, relativePathBytes: 512 });
const usageLimits = Object.freeze({ ...scanLimits, scanMs: 4500, directories: 12 });
const sensitive = name => name.startsWith('.') || looksSensitive(name)
  || /^(?:\$recycle\.bin|system volume information)$/i.test(name);
const cacheName = /^(?:\.cache|cache|caches|code cache|gpucache|__pycache__|shadercache)$/i;
const skip = (name, usage) => sensitive(name) && !(usage && name.toLowerCase() === '.cache' && !looksSensitive(name));
const components = name => name.slice(path.parse(name).root.length).split(path.sep).filter(Boolean);
// Remote paths, Windows device namespaces and drive-relative syntax are rejected before filesystem access.
const invalidRoot = value => typeof value !== 'string' || !value.trim() || /[\p{Cc}\p{Cf}]/u.test(value)
  || /^(?:[\\/]{2}|[a-z][a-z\d+.-]*:\/\/|[a-z]:(?![\\/]))/i.test(value);
const rank = (a, b) => b.bytes - a.bytes || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const matchesDirectory = (current, original) => current.isDirectory() && current.dev === original.dev
  && current.ino === original.ino && current.birthtimeNs === original.birthtimeNs;

function classify(name, rootName) {
  const parts = name.split('/');
  const extension = path.extname(parts.pop()).toLowerCase();
  parts.unshift(rootName);
  if (['.gguf', '.safetensors', '.onnx'].includes(extension)) return ['ai-model', 'model-extension'];
  if (['.msi', '.msp', '.msix', '.msixbundle', '.appx', '.appxbundle'].includes(extension)) {
    return ['installer', 'installer-extension'];
  }
  if (parts.some(part => cacheName.test(part))) return ['cache', 'cache-directory-name'];
  if (/^\.(?:js|mjs|cjs|ts|tsx|jsx|py|c|h|cpp|cs|java|rs|go|rb|php|swift|html|css)$/u.test(extension)) {
    return ['source', 'source-extension'];
  }
  if (/^\.(?:pdf|docx?|xlsx?|pptx?|odt|jpg|jpeg|png|heic|mp4|mov|mp3|wav)$/u.test(extension)
    && parts.some(part => /^(?:documents|pictures|videos|music|desktop|tài liệu|hình ảnh)$/iu.test(part))) {
    return ['personal-data', 'document-media-in-user-folder'];
  }
  return ['unknown', 'insufficient-metadata'];
}

function ranked(list, item, limit) {
  list.push(item);
  list.sort(rank);
  if (list.length > limit) list.pop();
}

async function scan(root, identity, { io, resolveDirectory, limits, now, signal, usage }) {
  const deadline = now() + limits.scanMs;
  const files = [];
  const directories = [];
  const categories = new Map();
  const rootName = path.basename(root);
  let countedBytes = 0;
  const coverage = { visitedEntries: 0, eligibleFiles: 0, skippedLinks: 0, skippedSensitive: 0,
    skippedOtherVolume: 0, skippedNames: 0, unreadable: 0 };
  const limitations = new Set();
  const expired = () => {
    if (signal?.aborted) return true;
    if (now() < deadline) return false;
    limitations.add('scan-time-limit');
    return true;
  };
  const sameRoot = async () => {
    const current = await io.lstat(root, { bigint: true });
    if (!matchesDirectory(current, identity)) {
      limitations.add('scan-root-changed');
      return false;
    }
    return true;
  };

  async function walk(directory, relative, depth) {
    let handle;
    let observedBytes = 0;
    try {
      if (expired() || !await sameRoot()) return;
      if (await resolveDirectory(directory) !== directory) {
        coverage.skippedLinks++;
        return;
      }
      if (signal?.aborted) return;
      const metadata = await io.lstat(directory, { bigint: true });
      if (!metadata.isDirectory()) {
        coverage.skippedLinks++;
        return;
      }
      if (metadata.dev !== identity.dev) {
        coverage.skippedOtherVolume++;
        return;
      }
      if (expired()) return;
      handle = await io.opendir(directory, { bufferSize: 1 });
      if (signal?.aborted) return;
      if (!matchesDirectory(await io.lstat(directory, { bigint: true }), metadata)) {
        limitations.add('scan-directory-changed');
        return;
      }
      while (!expired() && !limitations.has('scan-root-changed')) {
        const entry = await handle.read();
        if (!entry || expired()) break;
        if (coverage.visitedEntries === limits.entries) {
          limitations.add('scan-entry-limit');
          break;
        }
        coverage.visitedEntries++;
        const name = relative ? relative + '/' + entry.name : entry.name;
        if (skip(entry.name, usage)) {
          coverage.skippedSensitive++;
        } else if (/[\p{Cc}\p{Cf}]/u.test(entry.name) || Buffer.byteLength(name) > limits.relativePathBytes) {
          coverage.skippedNames++;
        } else if (entry.isSymbolicLink()) {
          coverage.skippedLinks++;
        } else if (entry.isDirectory()) {
          if (depth === limits.depth) limitations.add('scan-depth-limit');
          else observedBytes += await walk(path.join(directory, entry.name), name, depth + 1) ?? 0;
          if (limitations.has('scan-entry-limit')) break;
        } else if (entry.isFile()) {
          try {
            if (await resolveDirectory(directory) !== directory) {
              limitations.add('scan-directory-changed');
              break;
            }
            if (signal?.aborted) break;
            if (!matchesDirectory(await io.lstat(directory, { bigint: true }), metadata)) {
              limitations.add('scan-directory-changed');
              break;
            }
            if (expired()) break;
            const stat = await io.lstat(path.join(directory, entry.name));
            if (expired()) break;
            if (stat.isSymbolicLink() || stat.nlink !== 1) coverage.skippedLinks++;
            else if (BigInt(stat.dev) !== identity.dev) coverage.skippedOtherVolume++;
            else if (stat.isFile() && Number.isSafeInteger(stat.size) && stat.size >= 0) {
              if (usage && !Number.isSafeInteger(countedBytes + stat.size)) {
                limitations.add('scan-size-overflow');
                continue;
              }
              coverage.eligibleFiles++;
              if (usage) {
                countedBytes += stat.size;
                const [category, evidence] = classify(name, rootName);
                const summary = categories.get(category) ?? { category, bytes: 0, files: 0 };
                summary.bytes += stat.size;
                summary.files++;
                categories.set(category, summary);
                observedBytes += stat.size;
                ranked(files, { path: name, bytes: stat.size, category, evidence }, limits.results);
              } else ranked(files, { path: name, bytes: stat.size }, limits.results);
            } else coverage.unreadable++;
          } catch {
            coverage.unreadable++;
          }
        }
      }
    } catch {
      coverage.unreadable++;
    } finally {
      if (handle) {
        try { await handle.close(); } catch { coverage.unreadable++; }
      }
    }
    if (usage && relative && observedBytes > 0) ranked(directories, { path: relative, bytes: observedBytes }, limits.directories);
    return observedBytes;
  }

  let observedBytes = await walk(root, '', 0) ?? 0;
  signal?.throwIfAborted();
  try {
    if (!await sameRoot()) files.length = 0;
  } catch {
    limitations.add('scan-root-changed');
    files.length = 0;
  }
  if (limitations.has('scan-root-changed')) {
    files.length = directories.length = observedBytes = 0;
    categories.clear();
  }
  if (coverage.unreadable) limitations.add('scan-unreadable');
  return { status: limitations.size ? 'partial' : 'completed', files, coverage,
    limitations: [...limitations], interpretation: usage ? 'observed-logical-bytes' : 'size-only',
    ...(usage && { observedBytes, directories, categories: [...categories.values()].sort((a, b) => b.bytes - a.bytes
      || a.category.localeCompare(b.category, 'en')) }) };
}

async function reportDirectory(directory, usage, { io = nativeFs, resolveDirectory = resolveLocalDirectory, signal, onSpawn,
  probeDrive = readWindowsDriveType, platform = process.platform, limits = usage ? usageLimits : scanLimits,
  now = () => performance.now() } = {}) {
  const started = now();
  let childProcessesStarted = 0;
  const report = detail => ({ schemaVersion: 1, kind: usage ? 'pc-folder-usage' : 'pc-large-files', limits, ...detail,
    diagnostics: { elapsedMs: now() - started, nodePeakRssBytes: process.resourceUsage().maxRSS * 1024, childProcessesStarted } });
  const unavailable = code => report({ status: 'unavailable', code });
  if (invalidRoot(directory)) return unavailable('invalid-local-directory');
  if (platform !== 'win32') return unavailable('requires-windows');
  const requested = path.resolve(directory);
  const drive = normalizeDrive(path.parse(requested).root);
  // Tests can exercise the native filesystem on Linux with an injected fixed-volume probe.
  if (!drive && path.sep === '\\') return unavailable('invalid-local-directory');
  if (components(requested).some(name => skip(name, usage))) return unavailable('sensitive-directory');
  signal?.throwIfAborted();
  const volume = await probeDrive(drive, { signal, onSpawn });
  signal?.throwIfAborted();
  childProcessesStarted = volume.childProcessesStarted;
  if (volume.status !== 'ok' || volume.driveType !== 'fixed') return unavailable(volume.code ?? 'unknown-drive');
  try {
    const root = await resolveDirectory(requested);
    signal?.throwIfAborted();
    if (components(root).some(name => skip(name, usage))) return unavailable('sensitive-directory');
    const identity = await io.lstat(root, { bigint: true });
    if (!identity.isDirectory() || identity.ino === 0n) return unavailable('directory-unavailable');
    return report({ ...await scan(root, identity, { io, resolveDirectory, limits, now, signal, usage }),
      directory: root, drive: normalizeDrive(path.parse(root).root) });
  } catch (error) {
    signal?.throwIfAborted();
    if (usage && error?.code === 'ENOENT') return unavailable('directory-not-found');
    return unavailable(['EACCES', 'EPERM'].includes(error?.code) ? 'access-denied' : 'directory-unavailable');
  }
}

export const reportLargeFiles = (directory, options) => reportDirectory(directory, false, options);
export const reportFolderUsage = (directory, options) => reportDirectory(directory, true, options);
