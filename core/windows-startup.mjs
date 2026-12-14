import { execFile } from 'node:child_process';
import { locateWindowsPowerShell } from './windows-system-tool.mjs';
import { looksSensitive } from '../tools/github-agent.mjs';

const limits = Object.freeze({ timeoutMs: 5000, probeBytes: 96 * 1024, perSource: 24, results: 48 });
const script = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$commands = [Collections.Generic.Dictionary[string,int]]::new([StringComparer]::Ordinal)
$prefix = 'Software\Microsoft\Windows\CurrentVersion\'
function ReadKey($id, $hive, $view, $leaf) {
  $source = @{id=$id; status='ok'; items=@(); limited=$false; skipped=0}
  $base = $key = $null
  try {
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
    $key = $base.OpenSubKey($prefix + $leaf, $false)
    if (!$key) { $source.status = 'missing'; return $source }
    $names = @($key.GetValueNames() | Sort-Object)
    $source.limited = $names.Count -gt 24
    foreach ($name in ($names | Select-Object -First 24)) {
      if ($name.Length -gt 120) { $source.skipped++; continue }
      try {
        $kind = $key.GetValueKind($name)
        if ($kind -notin 'String','ExpandString') { $source.skipped++; continue }
        $command = $key.GetValue($name,$null,'DoNotExpandEnvironmentNames')
        if ($command -isnot [string] -or !$command.Trim() -or $command.Length -gt 2048) {
          $source.skipped++; continue
        }
        if (!$commands.ContainsKey($command)) { $commands.Add($command, $commands.Count + 1) }
        $source.items += @{name=$name; type='registry'; group=$commands[$command]}
      } catch { $source.skipped++ }
    }
  } catch [UnauthorizedAccessException], [System.Security.SecurityException] { $source.status = 'access-denied' }
    catch { $source.status = 'read-failed' }
  finally { if ($key) { $key.Dispose() }; if ($base) { $base.Dispose() } }
  return $source
}

function ReadFolder($id, $folder) {
  $source = @{id=$id; status='ok'; items=@(); limited=$false; skipped=0}
  try {
    $location = [Environment]::GetFolderPath($folder, 'DoNotVerify')
    if (!$location) { $source.status = 'missing'; return $source }
    if ($location -notmatch '^[a-zA-Z]:\\[^:]*$' -or [IO.Path]::GetFullPath($location) -ne $location -or
        [IO.DriveInfo]::new($location.Substring(0,3)).DriveType -ne 'Fixed') {
      $source.status = 'outside-scope'; return $source
    }
    $current = $location.Substring(0,3)
    foreach ($part in $location.Substring(3).Split('\')) {
      $current = [IO.Path]::Combine($current,$part)
      $attr = [IO.File]::GetAttributes($current)
      if (($attr -band [IO.FileAttributes]::ReparsePoint) -or !($attr -band [IO.FileAttributes]::Directory)) {
        $source.status = 'outside-scope'; return $source
      }
    }
    $seen = 0
    foreach ($file in [IO.Directory]::EnumerateFiles($location)) {
      if (++$seen -gt 24) { $source.limited = $true; break }
      $name = [IO.Path]::GetFileName($file)
      if ($name -ieq 'desktop.ini') { continue }
      try {
        $attr = [IO.File]::GetAttributes($file)
        if ($name.Length -gt 120 -or ($attr -band 0x1406)) { $source.skipped++; continue }
        $type = if ([IO.Path]::GetExtension($name) -ieq '.lnk') { 'shortcut' } else { 'file' }
        $source.items += @{name=$name; type=$type}
      } catch { $source.skipped++ }
    }
  } catch [IO.DirectoryNotFoundException], [IO.FileNotFoundException] { $source.status = 'missing' }
    catch [UnauthorizedAccessException], [System.Security.SecurityException] { $source.status = 'access-denied' }
    catch { $source.status = 'read-failed' }
  return $source
}
$machineView = if ([Environment]::Is64BitOperatingSystem) { 'Registry64' } else { 'Default' }
$rows = @(
  ReadKey 'user-run' CurrentUser Default Run
  ReadKey 'user-once' CurrentUser Default RunOnce
  ReadKey 'machine-run' LocalMachine $machineView Run
  ReadKey 'machine-once' LocalMachine $machineView RunOnce
  if ([Environment]::Is64BitOperatingSystem) {
    # Select both machine views even if the PowerShell host is 32-bit.
    ReadKey 'machine32-run' LocalMachine Registry32 Run
    ReadKey 'machine32-once' LocalMachine Registry32 RunOnce
  }
  ReadFolder 'user-folder' Startup
  ReadFolder 'machine-folder' CommonStartup
)
[Console]::WriteLine((ConvertTo-Json -InputObject $rows -Compress -Depth 5))
`;

const identifiers = new Set(['user-run', 'user-once', 'machine-run', 'machine-once',
  'machine32-run', 'machine32-once', 'user-folder', 'machine-folder']);
const sourceStates = ['ok', 'missing', 'access-denied', 'read-failed', 'outside-scope'];
const unavailable = code => ({ status: 'unavailable', code });

export function parseStartupInventory(raw) {
  try {
    const rows = JSON.parse(raw);
    if (!Array.isArray(rows) || ![6, 8].includes(rows.length)
      || new Set(rows.map(row => row.id)).size !== rows.length
      || [...identifiers].filter(id => !id.startsWith('machine32')).some(id => !rows.some(row => row.id === id))) {
      throw new Error();
    }
    const entries = [];
    const sources = [];
    const groups = new Map();
    for (const { id, status, items, limited, skipped } of rows) {
      if (!identifiers.has(id) || !sourceStates.includes(status) || !Array.isArray(items) || items.length > limits.perSource
        || typeof limited !== 'boolean' || !Number.isInteger(skipped) || skipped < 0 || skipped > limits.perSource) throw new Error();
      const fromFolder = id.endsWith('-folder');
      let visible = 0;
      for (const { name, type, group } of items) {
        if (typeof name !== 'string' || name.length > 120 || /[\p{Cc}\p{Cf}]/u.test(name) || looksSensitive(name)) continue;
        if (fromFolder ? !['shortcut', 'file'].includes(type)
          : (type !== 'registry' || !Number.isInteger(group) || group < 1 || group > identifiers.size * limits.perSource)) throw new Error();
        const item = { name: name || '(Mặc định)', source: id, type };
        entries.push(item);
        if (type === 'registry' && id.endsWith('-run')) {
          const siblings = groups.get(group) ?? [];
          siblings.push(item);
          groups.set(group, siblings);
        }
        visible++;
      }
      sources.push({ id, status, limited, skipped: skipped + items.length - visible, entries: visible });
    }
    for (const siblings of groups.values()) {
      if (siblings.length > 1) for (const item of siblings) item.repeatedCommand = true;
    }
    entries.sort((a, b) => Number(!!b.repeatedCommand) - Number(!!a.repeatedCommand));
    const partial = sources.some(source => !['ok', 'missing'].includes(source.status) || source.limited || source.skipped)
      || entries.length > limits.results;
    return { status: partial ? 'partial' : 'completed', sources, observed: entries.length,
      omitted: Math.max(0, entries.length - limits.results), entries: entries.slice(0, limits.results),
      repeatedEntries: entries.filter(entry => entry.repeatedCommand).length,
      runOnceEntries: entries.filter(entry => entry.source.endsWith('-once')).length };
  } catch {
    return unavailable('invalid-startup-output');
  }
}

export async function readWindowsStartup({ signal, locate = locateWindowsPowerShell, run = execFile } = {}) {
  const system = await locate();
  signal?.throwIfAborted();
  if (system.code) return { ...unavailable(system.code), childProcessesStarted: 0 };
  const { executable, cwd, env } = system;
  return new Promise(resolve => {
    const child = run(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64')], {
      cwd, env, signal, shell: false, windowsHide: true, timeout: limits.timeoutMs, maxBuffer: limits.probeBytes, encoding: 'utf8'
    }, (error, stdout, stderr) => {
      const result = error || stderr ? unavailable(error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'startup-output-limit'
        : error?.killed ? 'startup-timeout' : 'startup-query-failed') : parseStartupInventory(stdout);
      resolve({ ...result, childProcessesStarted: Number(child.pid !== undefined) });
    });
  });
}

export async function reportStartup({ signal, read = readWindowsStartup } = {}) {
  const start = performance.now();
  const { childProcessesStarted, ...report } = await read({ signal });
  signal?.throwIfAborted();
  return { schemaVersion: 1, kind: 'pc-startup', ...report, limits,
    diagnostics: { elapsedMs: performance.now() - start, nodePeakRssBytes: process.resourceUsage().maxRSS * 1024, childProcessesStarted } };
}
