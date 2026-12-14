import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { looksSensitive } from '../tools/github-agent.mjs';
import { actionPlanDigest } from '../tools/action-plan.mjs';
import { inspectBackupPaths } from './windows-file-metadata.mjs';

const win = path.win32;
const install = fileURLToPath(new URL('../', import.meta.url));
const backupRoot = win.join(install, 'backups', 'selected-files');
const maxBytes = 64 * 1024 * 1024;
const blocked = code => ({ kind: 'file-backup', schemaVersion: 1, status: 'blocked', execution: 'closed', code });
const restricted = /^(?:windows|system32|syswow64|winsxs|system volume information|program files(?: \(x86\))?|programdata|appdata|recovery|boot|efi|perflogs|backups|credentials|microsoftedgebackups)$/i;
const reserved = /^(?:con|nul|aux|prn|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

function permittedPath(value) {
  if (typeof value !== 'string' || value.length > 240 || !/^[a-z]:[\\/]/i.test(value)) return false;
  const parts = value.slice(3).split(/[\\/]/);
  if (!parts.length) return false;
  if (parts.some(name => !/^[\p{L}\p{N}_ -][\p{L}\p{N}_. -]*$/u.test(name)
      || /^[ ]|[. ]$/.test(name) || restricted.test(name) || reserved.test(name) || looksSensitive(name))) return false;
  const source = win.normalize(value).toLowerCase();
  return ![process.env.SystemRoot, process.env.ProgramData, process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
    .filter(Boolean).some(root => source.startsWith(win.normalize(root).toLowerCase() + '\\'));
}

// UI boundary. A preview describes observations only and has no consuming API.
export async function previewFileBackup(selected) {
  if (!permittedPath(selected) || !/\.(?:txt|md|csv|pdf|png|jpe?g)$/i.test(selected)) return blocked('source-outside-policy');
  if (process.platform !== 'win32') return blocked('requires-windows');
  const source = win.normalize(selected);
  const destination = win.join(backupRoot, win.basename(source) + '.bak');
  const started = performance.now();
  try {
    const paths = [source, win.dirname(source)];
    if (permittedPath(win.resolve(install))) paths.push(win.dirname(backupRoot), backupRoot, destination);
    const unavailable = { state: 'outside-policy' };
    const [file, sourceParent, parent = unavailable, root = unavailable, target = unavailable] = await inspectBackupPaths(paths);
    if (sourceParent.state !== 'directory') return blocked('source-unavailable');
    if (file.state !== 'file') return blocked('source-unavailable');
    if (file.bytes > maxBytes) return blocked('size-outside-policy');
    const code = root.state === 'directory' && target.state !== 'absent' ? 'destination-occupied-or-unavailable'
      : root.state !== 'directory' || parent.state !== 'directory' ? 'destination-root-unavailable' : 'k3-write-closed';
    const preview = {
      kind: 'file-backup-preview', status: 'blocked', execution: 'closed',
      operation: 'backup-one-file', policy: 'windows-file-backup-preview-v1', source, destination,
      sourceBytes: file.bytes, sourceIdentity: file.identity, sourceModified: file.modified,
      sourceParent, parent, root, target, maxBytes, integrityRequired: 'sha256-after-copy', contentVerified: false,
      impact: 'Dự kiến tạo đúng một bản sao mới. Bước xem trước chỉ đọc metadata.',
      approval: 'unavailable', rollback: 'Chưa tạo bản sao để hoàn tác.'
    };
    return { ...blocked(code), preview, digest: actionPlanDigest(preview),
      diagnostics: { elapsedMs: performance.now() - started, nodePeakRssBytes: process.resourceUsage().maxRSS * 1024 } };
  } catch (error) {
    return blocked(error.message === 'metadata-timeout' ? 'metadata-timeout' : 'metadata-unavailable');
  }
}
