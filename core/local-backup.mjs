import { createHash } from 'node:crypto';
import { lstat, mkdir, opendir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { looksSensitive, readBoundedFile, resolveLocalDirectory } from '../tools/github-agent.mjs';
import { exactKeys } from './tool-contract.mjs';
import { sensitiveRecord } from './knowledge/sensitive.mjs';
import { parseKnowledgeSnapshot } from './knowledge/store.mjs';

const kind = 'personal-agent-backup';
const maxFiles = 2048;
const maxTotal = 128 * 1024 * 1024;
const maxFile = 4 * 1024 * 1024;
const history = 'history.bundle';
const memory = 'memory/knowledge/records.json';
const required = ['package.json', 'README.md', 'core/cli.mjs'];
const rootFiles = ['.gitignore', 'AGENTS.md', 'DEVLOG.md', 'HANDOVER.md', 'README.md', 'RELEASE.md', 'V350-VALIDATION.md', 'package.json',
  'Open-Personal-Agent.cmd', 'desktop/AgentWindow.cs', 'desktop/SmartDiagnosticsPage.cs', 'desktop/trusted-release.sha256',
  'desktop/OptimizerWindows.cs', 'desktop/OptimizerPage.cs', 'desktop/CleanerWindows.cs', 'desktop/CleanerPage.cs',
  'desktop/StoragePolicy.cs', 'desktop/StorageScanContract.cs', 'desktop/StorageScanBridge.cs',
  'desktop/StorageWorkerLoader.cs', 'desktop/StorageWorker.ps1', 'desktop/StorageWindows.cs',
  'desktop/StorageScratch.cs', 'desktop/StoragePage.cs',
  'memory/README.md', 'projects/README.md'];
const trees = new Map([
  ['core', /\.mjs$/], ['tools', /\.mjs$/], ['models', /(?:\.mjs|\/README\.md)$/],
  ['tests', /\.mjs$/], ['benchmarks', /\.(?:mjs|json)$|^benchmarks\/(?:desktop-smoke|system-reliability-winforms)\.ps1$/],
  ['knowledge', /\.(?:md|jsonl)$/]
]);
const ignoredDirectories = new Set(['node_modules', 'dist', 'coverage', 'backups', 'projects']);
const reserved = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
// Check the newly supported punctuation as word boundaries in the existing privacy policy.
const sensitiveName = name => looksSensitive(name)
  || looksSensitive(name.normalize('NFC').replace(/[()#&+]/g, '-'));
const segment = name => /^[\p{L}\p{M}\p{N}_. ()#&+-]{1,120}$/u.test(name)
  && !/^[. ]|[. ]$/.test(name) && !reserved.test(name) && !sensitiveName(name);
const visibleSecrets = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{24,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16})\b|^\s*["']?(?:password|api[_-]?key|access[_-]?token|client[_-]?secret)["']?\s*[:=]\s*["']?[^\s"'[,}]{4}/imu;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const blob = index => String(index).padStart(5, '0');
const maxBytes = name => name === history ? 64 * 1024 * 1024 : name === memory ? 1024 * 1024 : maxFile;

export class BackupError extends Error {}

// Static application inventory. Release manifest entries never authorize additional reads.
const releaseFile = 'desktop/trusted-release.sha256';
const trustedFiles = new Set([
  'Open-Personal-Agent.cmd', 'desktop/AgentWindow.cs', 'desktop/SmartDiagnosticsPage.cs',
  'core/trusted-local.mjs', 'core/github-url.mjs', 'core/trusted-runtime.mjs',
  'core/trusted-snapshot.mjs', 'core/trusted-diagnostics.mjs', 'core/tool-contract.mjs',
  'core/windows-volume.mjs', 'core/windows-system-tool.mjs', 'core/knowledge/sensitive.mjs',
  'tools/github-agent.mjs', 'tools/repository-review.mjs', 'tools/review-documents.mjs',
  'tools/review-signals.mjs', 'tools/review-python.mjs', 'tools/node-version-range.mjs',
  'desktop/OptimizerPage.cs', 'desktop/OptimizerWindows.cs', 'core/pc-optimizer-read.mjs',
  'core/windows-processes.mjs', 'core/pc-diagnostics.mjs', 'desktop/CleanerPage.cs',
  'desktop/CleanerWindows.cs', 'desktop/StoragePolicy.cs', 'desktop/StorageScanContract.cs',
  'desktop/StorageScanBridge.cs', 'desktop/StorageWorkerLoader.cs', 'desktop/StorageWorker.ps1',
  'desktop/StorageWindows.cs', 'desktop/StorageScratch.cs', 'desktop/StoragePage.cs',
]);
const runtimeFiles = [
  releaseFile, ...trustedFiles,
  'knowledge/problem-solving/limits.md', 'knowledge/problem-solving/runtime.md', 'knowledge/problem-solving/windows.md',
  'core/action-plan-cli.mjs', 'core/agent.mjs', 'core/backend-contract.mjs',
  'core/cli-presentation.mjs', 'core/cli.mjs', 'core/desktop-bridge.mjs',
  'core/desktop-clauses.mjs', 'core/desktop-composite.mjs', 'core/desktop-context.mjs',
  'core/desktop-conversation.mjs', 'core/desktop-intent.mjs', 'core/desktop-obligations.mjs',
  'core/desktop-path.mjs', 'core/desktop-plan.mjs', 'core/desktop-routine.mjs',
  'core/desktop-task-state.mjs', 'core/desktop-task.mjs', 'core/doctor.mjs',
  'core/file-backup.mjs', 'core/knowledge/answer.mjs', 'core/knowledge/cli.mjs',
  'core/knowledge/desktop-memory.mjs', 'core/knowledge/documents.mjs', 'core/knowledge/personal-memory.mjs',
  'core/knowledge/retrieval-terms.mjs', 'core/knowledge/search.mjs', 'core/knowledge/snapshot.mjs',
  'core/knowledge/store.mjs', 'core/knowledge/write-lock.mjs', 'core/local-backup.mjs',
  'core/maintenance-cli.mjs', 'core/pc-checkup.mjs', 'core/pc-cli.mjs',
  'core/pc-intent.mjs', 'core/pc-large-files.mjs', 'core/personal-task-desktop.mjs',
  'core/personal-task-intent.mjs', 'core/personal-task-schema.mjs', 'core/personal-task-store.mjs',
  'core/problem-diagnosis.mjs', 'core/repository-review-cli.mjs', 'core/repository-tools.mjs',
  'core/task-evidence.mjs', 'core/task-findings.mjs', 'core/task-intent.mjs',
  'core/windows-apps.mjs', 'core/windows-file-metadata.mjs', 'core/windows-startup.mjs',
  'models/knowledge-ollama.mjs', 'models/local-model-profile.mjs', 'models/mock-backend.mjs',
  'models/ollama-backend.mjs', 'models/ollama-resource.mjs', 'models/pc-intent-ollama.mjs',
  'tools/action-plan.mjs', 'tools/approval-dry-run.mjs', 'tools/import-prefix.mjs',
  'tools/repository-map.mjs',
];

class ApplicationCheck {
  names = new Set();
  hashes = new Map();
  modern = false;
  manifest = '';

  observe(name, bytes) {
    this.names.add(name);
    if (name === 'package.json') {
      const { version } = JSON.parse(bytes.toString('utf8'));
      const match = /^(\d+)\.(\d+)\./.exec(version);
      this.modern = match && (+match[1] > 4 || (+match[1] === 4 && +match[2] >= 3));
    }
    if (name === releaseFile) this.manifest = bytes.toString('utf8').replaceAll('\r\n', '\n');
    if (trustedFiles.has(name)) this.hashes.set(name, hash(bytes.toString('utf8').replaceAll('\r\n', '\n')));
  }

  finish() {
    if (!this.modern && !this.names.has('desktop/StorageScanBridge.cs')) return;
    if (runtimeFiles.some(name => !this.names.has(name))) {
      throw new BackupError('Nguồn hoặc gói thiếu thành phần ứng dụng bắt buộc.');
    }
    const pending = new Map(this.hashes);
    for (const line of this.manifest.split('\n').filter(Boolean)) {
      const match = /^([a-f0-9]{64})  ([a-zA-Z0-9./-]+)$/.exec(line);
      if (!match || pending.get(match[2]) !== match[1]) throw new BackupError('Manifest integrity không khớp.');
      pending.delete(match[2]);
    }
    if (pending.size) throw new BackupError('Manifest integrity không đủ.');
  }
}

function allowed(name) {
  if (rootFiles.includes(name) || name === memory || name === history) return true;
  const parts = name.split('/');
  return parts.length >= 2 && parts.length <= 8 && parts.every(segment)
    && trees.get(parts[0])?.test(name) === true;
}

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

async function newDirectory(destination, forbidden) {
  if (typeof destination !== 'string' || !destination.trim() || /[\0\r\n]/.test(destination)
    || path.basename(destination) === '.' || path.basename(destination) === '..') {
    throw new BackupError('Chọn đường dẫn mới cho thư mục đích.');
  }
  const requested = path.resolve(destination);
  const name = path.basename(requested);
  if (!segment(name)) throw new BackupError('Tên thư mục đích không hợp lệ.');
  const parent = await resolveLocalDirectory(path.dirname(requested));
  const target = path.join(parent, name);
  if (forbidden.some(root => inside(root, target))) throw new BackupError('Thư mục đích phải nằm ngoài dự án và gói nguồn.');
  try {
    await mkdir(target, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'EEXIST') throw new BackupError('Thư mục đích đã tồn tại. Hãy chọn tên mới.');
    throw error;
  }
  return target;
}

async function entries(directory, limit) {
  const safe = await resolveLocalDirectory(directory);
  const result = [];
  for await (const entry of await opendir(safe)) {
    if (result.length === limit) throw new BackupError('Gói hoặc thư mục nguồn có quá nhiều mục.');
    result.push(entry);
  }
  return result;
}

async function read(file, limit) {
  const folder = await resolveLocalDirectory(path.dirname(file));
  const result = await readBoundedFile(path.join(folder, path.basename(file)), limit);
  if (result.status !== 'ok') throw new BackupError('Tệp thiếu, bị liên kết, không đọc được hoặc vượt giới hạn.');
  return result.buffer;
}

async function sourceNames(root) {
  const names = [];
  const present = new Set((await entries(root, maxFiles)).map(entry => entry.name));
  for (const name of rootFiles) {
    if (name.includes('/')) {
      const [directory] = name.split('/');
      if (!present.has(directory)) continue;
      await resolveLocalDirectory(path.join(root, directory));
      try {
        await lstat(path.join(root, name));
        names.push(name);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    } else if (present.has(name)) names.push(name);
  }
  let count = 0;
  let omittedEntries = 0;
  async function visit(relative) {
    for (const entry of await entries(path.join(root, relative), maxFiles)) {
      if (++count > maxFiles) throw new BackupError('Nguồn vượt số mục sao lưu.');
      const name = relative + '/' + entry.name;
      if (entry.isDirectory() && ignoredDirectories.has(entry.name.toLowerCase())) continue;
      const tree = relative.split('/')[0];
      if (!entry.isDirectory() && !entry.isSymbolicLink() && !trees.get(tree).test(name)) continue;
      if (!segment(entry.name) || (entry.isDirectory() && name.split('/').length >= 8)) {
        omittedEntries++;
      } else if (entry.isDirectory()) {
        await visit(name);
      } else if (entry.isFile() && allowed(name)) {
        names.push(name);
      } else {
        omittedEntries++;
      }
    }
  }
  for (const directory of trees.keys()) if (present.has(directory)) await visit(directory);
  return { names: names.sort(), omittedEntries };
}

function checkManifest(value) {
  const fields = ['kind', 'version', 'files'];
  const legacy = value?.version === 1;
  if (!legacy) fields.push('omittedEntries');
  if (!exactKeys(value, fields) || value.kind !== kind
    || (!legacy && (value.version !== 2 || !Number.isSafeInteger(value.omittedEntries)
      || value.omittedEntries < 0 || value.omittedEntries > maxFiles))
    || !Array.isArray(value.files) || value.files.length > maxFiles) throw new BackupError('Manifest sao lưu không hợp lệ.');
  const paths = new Map();
  let total = 0;
  for (const file of value.files) {
    if (!exactKeys(file, ['path', 'bytes', 'sha256']) || typeof file.path !== 'string' || !allowed(file.path)
      || !Number.isSafeInteger(file.bytes) || file.bytes < 0 || file.bytes > maxBytes(file.path)
      || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) {
      throw new BackupError('Mục tệp hoặc đường dẫn trong manifest không hợp lệ.');
    }
    total += file.bytes;
    const parts = file.path.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const name = parts.slice(0, i).join('/');
      const key = name.normalize('NFC').toLowerCase();
      const leaf = i === parts.length;
      const previous = paths.get(key);
      if (previous && (leaf || previous.leaf || previous.name !== name)) throw new BackupError('Đường dẫn trùng hoặc xung đột.');
      paths.set(key, { name, leaf });
    }
  }
  if (total > maxTotal || required.some(name => {
    const entry = paths.get(name.toLowerCase());
    return entry?.name !== name || !entry.leaf;
  })) {
    throw new BackupError('Gói thiếu tệp ứng dụng bắt buộc hoặc vượt ngân sách.');
  }
  return value.files;
}

export async function createBackup({ root, destination, includeMemory = false, gitBundle }) {
  root = await resolveLocalDirectory(root);
  const { names, omittedEntries } = await sourceNames(root);
  if (includeMemory) names.push(memory);
  if (gitBundle) names.push(history);
  if (required.some(name => !names.includes(name)) || names.length > maxFiles) throw new BackupError('Nguồn thiếu tệp bắt buộc hoặc quá lớn.');
  let snapshot;
  if (includeMemory) {
    snapshot = await read(path.join(root, memory), maxBytes(memory));
    let records;
    try { records = parseKnowledgeSnapshot(snapshot); }
    catch { throw new BackupError('Snapshot Bộ nhớ không hợp lệ. Hãy kiểm tra kho trước khi sao lưu.'); }
    if (records.some(sensitiveRecord)) throw new BackupError('Phát hiện dấu hiệu bí mật trong Bộ nhớ. Hãy rà soát trước khi sao lưu.');
  }
  const target = await newDirectory(destination, [root]);
  const data = path.join(target, 'data');
  await mkdir(data);
  const files = [];
  let total = 0;
  const application = new ApplicationCheck();
  for (const name of names) {
    const bytes = name === memory ? snapshot : await read(name === history ? path.resolve(gitBundle) : path.join(root, name), maxBytes(name));
    if (name === history && !/^# v[23] git bundle\r?\n/.test(bytes.subarray(0, 32).toString())) {
      throw new BackupError('Tệp lịch sử phải là Git bundle.');
    }
    if (name !== history && visibleSecrets.test(bytes.toString('utf8'))) throw new BackupError('Phát hiện dấu hiệu bí mật trong dữ liệu được chọn. Hãy rà soát nguồn.');
    application.observe(name, bytes);
    total += bytes.length;
    if (total > maxTotal) throw new BackupError('Gói vượt giới hạn tổng số byte.');
    await writeFile(path.join(await resolveLocalDirectory(data), blob(files.length)), bytes, { flag: 'wx', mode: 0o600 });
    files.push({ path: name, bytes: bytes.length, sha256: hash(bytes) });
  }
  application.finish();
  const manifest = { kind, version: 2, files, omittedEntries };
  checkManifest(manifest);
  await writeFile(path.join(await resolveLocalDirectory(target), 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n',
    { flag: 'wx', mode: 0o600 });
  return { ...completion('created', omittedEntries), files: files.length, bytes: total, history: Boolean(gitBundle), memory: includeMemory };
}

async function bundle(directory) {
  const root = await resolveLocalDirectory(directory);
  const names = (await entries(root, 2)).map(entry => entry.name).sort();
  if (names.join('/') !== 'data/manifest.json') throw new BackupError('Gói thiếu manifest hoặc có mục ngoài định dạng.');
  const bytes = await read(path.join(root, 'manifest.json'), maxFile);
  let manifest;
  try {
    manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new BackupError('Manifest sao lưu bị hỏng.');
  }
  const files = checkManifest(manifest);
  const data = await resolveLocalDirectory(path.join(root, 'data'));
  const namesOnDisk = (await entries(data, files.length)).map(entry => entry.name).sort();
  if (namesOnDisk.length !== files.length || namesOnDisk.some((name, index) => name !== blob(index))) {
    throw new BackupError('Gói thiếu dữ liệu hoặc có blob không hợp lệ.');
  }
  return { root, data, files, omittedEntries: manifest.omittedEntries };
}

async function checkedBlob(data, file, index) {
  const bytes = await read(path.join(data, blob(index)), file.bytes);
  if (bytes.length !== file.bytes || hash(bytes) !== file.sha256) throw new BackupError('Sai kích thước hoặc checksum SHA-256.');
  return bytes;
}

async function verify(directory) {
  const archive = await bundle(directory);
  const application = new ApplicationCheck();
  for (const [index, file] of archive.files.entries()) {
    application.observe(file.path, await checkedBlob(archive.data, file, index));
  }
  application.finish();
  return archive;
}

function completion(operation, omittedEntries) {
  if (omittedEntries === undefined) return { status: operation, omittedEntries: null };
  return { status: omittedEntries ? operation + '-partial' : operation, omittedEntries };
}

export async function verifyBackup(directory) {
  const { files, omittedEntries } = await verify(directory);
  return { ...completion('verified', omittedEntries), files: files.length, bytes: files.reduce((sum, file) => sum + file.bytes, 0),
    history: files.some(file => file.path === history), memory: files.some(file => file.path === memory) };
}

export async function restoreBackup({ root, directory, destination }) {
  const archive = await verify(directory);
  const target = await newDirectory(destination, [await resolveLocalDirectory(root), archive.root]);
  for (const [index, file] of archive.files.entries()) {
    const bytes = await checkedBlob(archive.data, file, index);
    const parts = file.path.split('/');
    const name = parts.pop();
    let parent = target;
    for (const component of parts) {
      parent = path.join(await resolveLocalDirectory(parent), component);
      try { await mkdir(parent, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    await writeFile(path.join(await resolveLocalDirectory(parent), name), bytes, { flag: 'wx', mode: 0o600 });
  }
  return { ...completion('restored', archive.omittedEntries), files: archive.files.length };
}
