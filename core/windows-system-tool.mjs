import { lstat, realpath } from 'node:fs/promises';
import { win32 as path } from 'node:path';
import { resolveLocalDirectory } from '../tools/github-agent.mjs';

export async function locateWindowsPowerShell() {
  if (process.platform !== 'win32') return { code: 'requires-windows' };
  // SystemRoot is trusted host configuration. No caller or PATH selects the binary.
  const root = process.env.SystemRoot;
  const unavailable = { code: 'system-tool-unavailable' };
  if (!root || !/^[A-Za-z]:\\[^\\/:]+(?:\\[^\\/:]+)*$/.test(root) || path.normalize(root) !== root) return unavailable;
  const expected = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const directory = await resolveLocalDirectory(path.dirname(expected));
    if (directory.toLowerCase() !== path.dirname(expected).toLowerCase()) return unavailable;
    const file = await lstat(expected);
    const executable = await realpath(expected);
    if (!file.isFile() || file.isSymbolicLink() || executable.toLowerCase() !== expected.toLowerCase()) return unavailable;
    return { executable, cwd: directory, env: { SystemRoot: root, WINDIR: root, PSModulePath: '' } };
  } catch (error) {
    return ['EACCES', 'EPERM'].includes(error?.code) ? { code: 'access-denied' } : unavailable;
  }
}
