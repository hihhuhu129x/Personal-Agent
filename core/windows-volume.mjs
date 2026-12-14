import { execFile } from 'node:child_process';
import { locateWindowsPowerShell } from './windows-system-tool.mjs';

export function normalizeDrive(value) {
  return typeof value === 'string' && /^[A-Za-z]:[\\/]?$/.test(value)
    ? value[0].toUpperCase() + ':' : undefined;
}

const typeCodes = {
  0: 'unknown-drive', 1: 'drive-not-found', 2: 'removable-drive', 4: 'network-drive',
  5: 'optical-drive', 6: 'ram-drive', 7: 'access-denied', 8: 'volume-query-failed', 9: 'drive-type-changed'
};

export function parseVolumeResult(stdout) {
  const line = /^([0-9])(?: ([0-9]{1,16}) ([0-9]{1,16}))?\r?\n?$/.exec(stdout);
  if (!line) return { status: 'unavailable', code: 'invalid-volume-output' };
  const [, type, size, free] = line;
  if (type !== '3' && size === undefined && Object.hasOwn(typeCodes, type)) {
    return { status: 'unavailable', code: typeCodes[type] };
  }
  const totalBytes = Number(size);
  const freeBytes = Number(free);
  if (type !== '3' || !Number.isSafeInteger(totalBytes) || !Number.isSafeInteger(freeBytes)
    || totalBytes <= 0 || freeBytes > totalBytes) return { status: 'unavailable', code: 'invalid-volume-output' };
  return { status: 'ok', driveType: 'fixed', totalBytes, freeBytes, usedBytes: totalBytes - freeBytes,
    usedPercent: (totalBytes - freeBytes) / totalBytes * 100 };
}

function query({ executable, cwd, env }, drive, typeOnly, { signal, onSpawn }) {
  // A single validated ASCII drive letter is the only variable in this script.
  const script = "$ErrorActionPreference = 'Stop'; "
    + `try { $d = [IO.DriveInfo]::new('${drive}\\'); $t = [int]$d.DriveType; `
    + 'if ($t -ne 3) { [Console]::WriteLine($t); exit 0 }; '
    + (typeOnly ? '[Console]::WriteLine(3); ' : '$total = $d.TotalSize; $free = $d.TotalFreeSpace; '
      + 'if ([int]$d.DriveType -ne 3) { [Console]::WriteLine(9); exit 0 }; '
      + "[Console]::WriteLine([string]::Format([Globalization.CultureInfo]::InvariantCulture, '3 {0} {1}', $total, $free)); ")
    + '} catch [UnauthorizedAccessException] { [Console]::WriteLine(7) } catch { [Console]::WriteLine(8) }';
  return new Promise(resolve => {
    const child = execFile(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      cwd, env, signal,
      shell: false, windowsHide: true, timeout: 4000, maxBuffer: 4096, encoding: 'utf8'
    }, (error, stdout, stderr) => {
      const code = error?.code;
      const issue = code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'volume-output-limit'
        : error?.killed ? 'volume-timeout' : ['EACCES', 'EPERM'].includes(code) ? 'access-denied' : 'volume-query-failed';
      const result = error || stderr ? { status: 'unavailable', code: issue }
        : typeOnly && /^3\r?\n?$/.test(stdout) ? { status: 'ok', driveType: 'fixed' } : parseVolumeResult(stdout);
      resolve({ ...result, childProcessesStarted: Number(child.pid !== undefined) });
    });
    if (child.pid !== undefined) onSpawn?.();
  });
}

async function readDrive(drive, typeOnly, options = {}) {
  if (normalizeDrive(drive) !== drive || drive === undefined) throw new TypeError('Invalid drive letter.');
  const system = await locateWindowsPowerShell();
  if (system.code) return { status: 'unavailable', code: system.code, childProcessesStarted: 0 };
  try {
    options.signal?.throwIfAborted();
    return await query(system, drive, typeOnly, options);
  } catch (error) {
    return { status: 'unavailable', code: ['EACCES', 'EPERM'].includes(error?.code) ? 'access-denied' : 'system-tool-unavailable',
      childProcessesStarted: 0 };
  }
}

export const readWindowsVolume = (drive, options) => readDrive(drive, false, options);
export const readWindowsDriveType = (drive, options) => readDrive(drive, true, options);
