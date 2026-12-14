import { execFile } from 'node:child_process';
import { locateWindowsPowerShell } from './windows-system-tool.mjs';

const limits = Object.freeze({ keysPerSource: 512, timeoutMs: 6000, probeStreamBytes: 2 * 1024 ** 2,
  queryBytes: 128, results: 40, evidencePerTool: 4 });
const fieldLimits = [160, 80, 120];
const sourceIds = ['machine-64', 'machine-32', 'user-64', 'user-32'];
const sourceStates = new Set(['ok', 'missing', 'access-denied', 'read-failed']);
const unavailable = code => ({ status: 'unavailable', code });
const fold = text => text.normalize('NFKC').toLowerCase().trim();
const byText = (a, b) => a < b ? -1 : a > b ? 1 : 0;

// Fixed local hives and views. Collect only display values and avoid expanding their environment tokens.
const script = String.raw`$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
function Read-DisplayValue($key, $field, $limit) {
  $value = $key.GetValue($field, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  if ($value -is [string] -and $value.Length -le $limit) { return $value }
  return $null
}
function Read-Source($hive, $view, $id) {
  $base = $null
  $root = $null
  $rows = [Collections.Generic.List[object]]::new()
  $state = 'ok'
  $skipped = 0
  $limited = $false
  try {
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
    $root = $base.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Uninstall', $false)
    if ($null -eq $root) { $state = 'missing' }
    else {
      $names = $root.GetSubKeyNames()
      $limited = $names.Length -gt ${limits.keysPerSource}
      foreach ($name in ($names | Select-Object -First ${limits.keysPerSource})) {
        $entry = $null
        try {
          $entry = $root.OpenSubKey($name, $false)
          if ($null -eq $entry) { $skipped++; continue }
          $rows.Add(@(
            (Read-DisplayValue $entry 'DisplayName' ${fieldLimits[0]}),
            (Read-DisplayValue $entry 'DisplayVersion' ${fieldLimits[1]}),
            (Read-DisplayValue $entry 'Publisher' ${fieldLimits[2]})
          ))
        } catch { $skipped++ }
        finally { if ($null -ne $entry) { $entry.Dispose() } }
      }
    }
  } catch [UnauthorizedAccessException] { $state = 'access-denied' }
    catch [System.Security.SecurityException] { $state = 'access-denied' }
    catch { $state = 'read-failed' }
  finally {
    if ($null -ne $root) { $root.Dispose() }
    if ($null -ne $base) { $base.Dispose() }
  }
  return @{ id = $id; status = $state; skipped = $skipped; limited = $limited; rows = $rows.ToArray() }
}
$sources = @(
  if ([Environment]::Is64BitOperatingSystem) {
    Read-Source 'LocalMachine' 'Registry64' 'machine-64'
    Read-Source 'CurrentUser' 'Registry64' 'user-64'
  }
  Read-Source 'LocalMachine' 'Registry32' 'machine-32'
  Read-Source 'CurrentUser' 'Registry32' 'user-32'
)
[Console]::WriteLine((ConvertTo-Json -InputObject $sources -Depth 5 -Compress))`;

export function normalizeAppQuery(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > limits.queryBytes
    || /[\p{Cc}\p{Cf}]/u.test(value)) return null;
  const text = fold(value);
  return text && Buffer.byteLength(text) <= limits.queryBytes ? text : null;
}

function displayText(value, max) {
  if (typeof value !== 'string' || value.length > max || /[\p{Cc}\p{Cf}]/u.test(value)) return null;
  const text = value.trim().normalize('NFC');
  // Publisher-controlled display fields sometimes contain paths. Keep labels only.
  if (!text || /[\\/]|%[^%]+%|\b(?:license\s+key|serial\s+(?:key|number)|password|credential)\s*[:=]/i.test(text)) return null;
  return text.length <= max ? text : null;
}

export function parseAppInventory(stdout) {
  if (typeof stdout !== 'string' || Buffer.byteLength(stdout) > limits.probeStreamBytes) return unavailable('apps-output-limit');
  try {
    const data = JSON.parse(stdout);
    if (!Array.isArray(data) || ![2, 4].includes(data.length)) throw new Error();
    const ids = data.length === 4 ? sourceIds : ['machine-32', 'user-32'];
    const sources = new Map();
    const unique = new Map();

    for (const { id, status, skipped, limited, rows } of data) {
      if (!ids.includes(id) || sources.has(id) || !sourceStates.has(status) || typeof limited !== 'boolean'
        || !Array.isArray(rows) || !Number.isInteger(skipped) || skipped < 0
        || rows.length + skipped > limits.keysPerSource || (status !== 'ok' && (rows.length || skipped || limited))) throw new Error();
      let accepted = 0;
      for (const row of rows) {
        if (!Array.isArray(row) || row.length !== 3 || row.some(value => value !== null && typeof value !== 'string')) throw new Error();
        const [name, version, publisher] = row.map((value, i) => displayText(value, fieldLimits[i]));
        if (!name) continue;
        accepted++;
        const labels = [name, version, publisher];
        const key = JSON.stringify(labels.map(value => value === null ? null : fold(value)));
        const existing = unique.get(key);
        if (existing) {
          existing.sources.add(id);
          if (byText(JSON.stringify(labels), JSON.stringify(existing.labels)) < 0) existing.labels = labels;
        } else {
          unique.set(key, { labels, sources: new Set([id]) });
        }
      }
      sources.set(id, { id, status, limited, skipped, accepted, omittedLabels: rows.length - accepted });
    }
    const coverage = ids.map(id => sources.get(id));
    const apps = [...unique.entries()].sort(([a], [b]) => byText(a, b))
      .map(([, { labels: [name, version, publisher], sources: origins }]) =>
        ({ name, version, publisher, sources: ids.filter(id => origins.has(id)) }));
    const incomplete = coverage.some(source => !['ok', 'missing'].includes(source.status) || source.limited || source.skipped > 0);
    return { status: incomplete ? 'partial' : 'completed', sources: coverage, apps };
  } catch {
    return unavailable('invalid-apps-output');
  }
}

export async function readWindowsApps({ locate = locateWindowsPowerShell, run = execFile, signal, onSpawn } = {}) {
  const system = await locate();
  signal?.throwIfAborted();
  if (system.code) return { ...unavailable(system.code), childProcessesStarted: 0 };
  const { executable, cwd, env } = system;
  try {
    return await new Promise(resolve => {
      const child = run(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
        cwd, env, signal, shell: false, windowsHide: true, timeout: limits.timeoutMs, maxBuffer: limits.probeStreamBytes, encoding: 'utf8'
      }, (error, stdout, stderr) => {
        const code = error?.code;
        const data = error || stderr
          ? unavailable(code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'apps-output-limit'
            : error?.killed ? 'apps-timeout' : ['EACCES', 'EPERM'].includes(code) ? 'access-denied' : 'apps-query-failed')
          : parseAppInventory(stdout);
        resolve({ ...data, childProcessesStarted: Number(child.pid !== undefined) });
      });
      if (child.pid !== undefined) onSpawn?.();
    });
  } catch (error) {
    return { ...unavailable(['EACCES', 'EPERM'].includes(error?.code) ? 'access-denied' : 'apps-query-failed'),
      childProcessesStarted: 0 };
  }
}

const developerNames = [
  ['Node.js', /^node\.js(?:$|\s+(?:v?\d|\([^)]+\)$))/],
  ['Python', /^python(?:\s+\d+(?:\.\d+)*(?:\s+core interpreter)?(?:\s+\((?:32-bit|64-bit|arm64)\))?)?$/],
  ['Git', /^git(?:$|\s+(?:(?:version\s+)?v?\d|for windows$))/],
  ['Ollama', /^ollama(?:$|\s+(?:version\s+)?v?\d)/]
];

export async function reportApps(query, read = readWindowsApps) {
  const start = performance.now();
  const search = query === undefined ? undefined : normalizeAppQuery(query);
  if (search === null) throw new TypeError('Invalid apps query.');
  const { childProcessesStarted, apps = [], sources = [], status, code } = await read();
  const matches = search === undefined ? apps : apps.filter(item => fold(item.name).includes(search));
  const developmentTools = developerNames.map(([name, pattern]) => {
    const registered = apps.filter(app => pattern.test(fold(app.name)));
    return { name, status: registered.length ? 'registered' : 'not-observed', installation: 'unverified',
      versionStatus: registered.some(app => app.version !== null) ? 'registry-declared' : 'unverified',
      evidence: registered.slice(0, limits.evidencePerTool), registered: registered.length };
  });
  return {
    schemaVersion: 1, kind: 'pc-apps', status, ...(code && { code }), sources,
    notCovered: ['portable-apps', 'microsoft-store-packages', 'other-user-hives', 'unregistered-software'],
    registryRecords: apps.length, matched: matches.length, omitted: Math.max(0, matches.length - limits.results),
    apps: matches.slice(0, limits.results),
    development: { agentRuntime: { name: 'Node.js', version: process.versions.node, source: 'running-agent' }, tools: developmentTools },
    limits, diagnostics: { elapsedMs: performance.now() - start, nodePeakRssBytes: process.resourceUsage().maxRSS * 1024, childProcessesStarted }
  };
}
