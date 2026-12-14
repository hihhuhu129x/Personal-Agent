import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { win32 as path } from 'node:path';
import { diagnosePc } from './pc-diagnostics.mjs';
import { exactKeys } from './tool-contract.mjs';
import { measureWindowsProcesses } from './windows-processes.mjs';
import { locateWindowsPowerShell } from './windows-system-tool.mjs';

const maxResponseBytes = 48 * 1024;
const run = promisify(execFile);

// A fixed local Security Center inventory. Product paths remain in the private desktop pipe.
const securityQuery = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
  '$rows = @(foreach ($class in @("AntiVirusProduct","FirewallProduct","AntiSpywareProduct")) {',
  '  try { Get-CimInstance -Namespace root/SecurityCenter2 -ClassName $class -OperationTimeoutSec 2',
  '  } catch { if ($class -ne "AntiSpywareProduct" -or $_.Exception.StatusCode -ne "InvalidClass") { throw } }',
  '})',
  'if ($rows.Count -gt 64) { throw "limit" }',
  '$paths = @(foreach ($row in $rows) {',
  '  if (!$row.pathToSignedProductExe -and !$row.pathToSignedReportingExe) { throw "missing path" }',
  '  $row.pathToSignedProductExe; $row.pathToSignedReportingExe',
  '})',
  '[Console]::WriteLine((ConvertTo-Json -InputObject $paths -Compress))'
].join('\r\n');

async function readSecurityLocations(signal) {
  try {
    const system = await locateWindowsPowerShell();
    if (system.code) return null;
    const { stdout, stderr } = await run(system.executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', securityQuery], {
      cwd: system.cwd, env: system.env, signal, windowsHide: true, timeout: 5000, maxBuffer: 32 * 1024, encoding: 'utf8'
    });
    if (stderr) return null;
    const values = JSON.parse(stdout);
    if (!Array.isArray(values) || values.length > 128) return null;
    const locations = [];
    for (const value of values) {
      if (value == null || value === '' || /^windowsdefender:\/\//i.test(value)) continue;
      if (typeof value !== 'string' || value.length > 512) return null;
      const file = value.trim().replace(/^"(.*)"$/, '$1');
      const expanded = file.replace(/^%ProgramFiles%/i, process.env.ProgramFiles ?? '%ProgramFiles%')
        .replace(/^%(?:windir|systemroot)%/i, process.env.SystemRoot ?? '%SystemRoot%');
      if (!/^[a-z]:\\[^\x00-\x1f"]+\.exe$/i.test(expanded)) return null;
      locations.push(path.normalize(expanded));
    }
    return [...new Set(locations)];
  } catch { return null; }
}

export async function readOptimizer(request) {
  if (!exactKeys(request, ['version', 'operation', 'scope']) || request.version !== 1
    || request.operation !== 'optimizer-read' || !['inventory', 'resources', 'security'].includes(request.scope)) {
    return { version: 1, status: 'rejected', code: 'invalid-optimizer-read' };
  }
  if (process.platform !== 'win32') return { version: 1, status: 'unavailable', code: 'requires-windows' };
  const signal = AbortSignal.timeout(11500);
  if (request.scope === 'security') {
    const locations = await readSecurityLocations(signal);
    return { version: 1, status: locations ? 'completed' : 'unavailable', result: { locations } };
  }
  const [system, inventory, locations] = await Promise.all([
    diagnosePc({ signal, includeOperatingSystem: false }).catch(() => null),
    request.scope === 'inventory' ? measureWindowsProcesses({ signal, inventory: true }) : null,
    request.scope === 'inventory' ? readSecurityLocations(signal) : null
  ]);
  const result = {
    schemaVersion: 1,
    cpu: system?.cpu.status === 'ok' ? {
      utilizationPercent: system.cpu.utilizationPercent, sampleMs: system.cpu.sampleMs
    } : null,
    memory: system?.memory.status === 'ok' ? {
      totalBytes: system.memory.totalBytes, availableBytes: system.memory.availableBytes
    } : null,
    inventory: inventory?.status === 'completed'
      ? { rows: inventory.rows, observed: inventory.observed, coverage: inventory.coverage, limit: inventory.limit }
      : null,
    inventoryCode: inventory?.code ?? null,
    locations
  };
  const reply = { version: 1, status: result.cpu && result.memory && (!inventory || result.inventory) ? 'completed' : 'partial', result };
  while (result.inventory?.rows.length && Buffer.byteLength(JSON.stringify(reply)) > maxResponseBytes) {
    result.inventory.rows.pop();
  }
  return reply;
}
