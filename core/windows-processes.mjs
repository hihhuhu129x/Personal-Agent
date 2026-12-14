import { execFile } from 'node:child_process';
import os from 'node:os';
import { locateWindowsPowerShell } from './windows-system-tool.mjs';

const sampleWaitMs = 850;
const maxSampleRows = 1024;
const top = 10;
const unavailable = code => ({ status: 'unavailable', code });

// The WMI raw provider gives counters and process start identity in one row.
// UInt64 counters and timestamps cross JSON as decimal strings.
const script = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
  'function Read-Sample {',
  "  $fields = @('Name','IDProcess','ElapsedTime','PercentProcessorTime','Timestamp_Sys100NS','WorkingSet','WorkingSetPrivate')",
  "  $rows = Get-CimInstance -ClassName Win32_PerfRawData_PerfProc_Process -Property $fields -Filter 'IDProcess > 0' | Select-Object -First " + (maxSampleRows + 1),
  '  foreach ($p in $rows) {',
  "    $name = [string]$p.Name -replace '[\\p{Cc}\\p{Cf}]', ' '",
  '    if ($name.Length -gt 120) { $name = $name.Substring(0,120) }',
  '    ,@($p.IDProcess,$name,[string]$p.ElapsedTime,[string]$p.PercentProcessorTime,[string]$p.Timestamp_Sys100NS,[string]$p.WorkingSet,[string]$p.WorkingSetPrivate)',
  '  }',
  '}',
  '$first = @(Read-Sample)',
  'Start-Sleep -Milliseconds ' + sampleWaitMs,
  '$second = @(Read-Sample)',
  '[Console]::WriteLine((ConvertTo-Json -InputObject @($first,$second) -Compress -Depth 4))'
].join('\r\n');

function sample(rows) {
  if (!Array.isArray(rows) || rows.length > maxSampleRows + 1) throw new Error();
  const processes = new Map();
  let skipped = 0;
  for (const row of rows.slice(0, maxSampleRows)) {
    if (!Array.isArray(row) || row.length !== 7) throw new Error();
    const [pid, rawName, ...counters] = row;
    if (!Number.isInteger(pid) || pid < 1 || pid > 0xffffffff || processes.has(pid)
      || typeof rawName !== 'string' || rawName.length > 120) throw new Error();
    const name = rawName.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim();
    const [start, cpu, timestamp, workingSetBytes, privateWorkingSetBytes] = counters;
    if (!name || typeof start !== 'string' || !/^[1-9]\d{0,19}$/.test(start)
      || ![cpu, timestamp, workingSetBytes, privateWorkingSetBytes].every(value =>
        typeof value === 'string' && /^\d{1,20}$/.test(value))
      || [workingSetBytes, privateWorkingSetBytes].some(value => !Number.isSafeInteger(Number(value)))
      || Number(privateWorkingSetBytes) > Number(workingSetBytes)) {
      skipped++;
      continue;
    }
    processes.set(pid, { pid, name, start, cpu: BigInt(cpu), timestamp: BigInt(timestamp),
      workingSetBytes: Number(workingSetBytes), privateWorkingSetBytes: Number(privateWorkingSetBytes) });
  }
  return { processes, skipped, limited: rows.length > maxSampleRows };
}

export function parseProcessSamples(stdout, logicalProcessors, processName) {
  return summarizeProcessSamples(stdout, logicalProcessors, processName);
}

// Separate bounded inventory for the local optimizer. These counters confer no action authority.
export const optimizerProcessRows = 240;
function summarizeProcessSamples(stdout, logicalProcessors, processName, inventory = false) {
  if (!Number.isSafeInteger(logicalProcessors) || logicalProcessors <= 0) return unavailable('cpu-count-unavailable');
  let before, after;
  try {
    const samples = JSON.parse(stdout);
    if (!Array.isArray(samples) || samples.length !== 2) throw new Error();
    [before, after] = samples.map(sample);
  } catch {
    return unavailable('invalid-process-output');
  }
  if (!after.processes.size) return unavailable('process-sample-unavailable');
  if (processName) {
    const counters = [...after.processes.values()].filter(row =>
      row.name.toLowerCase().replace(/#\d+$/u, '').replace(/\.exe$/u, '') === processName);
    const incomplete = after.limited || after.skipped > 0;
    return {
      status: incomplete ? 'partial' : 'completed', processName,
      matched: counters.length, observed: after.processes.size,
      privateBytes: counters.reduce((total, row) => total + row.privateWorkingSetBytes, 0),
      workingSetBytes: counters.reduce((total, row) => total + row.workingSetBytes, 0),
      limitations: [...(after.limited ? ['process-sample-limit'] : []),
        ...(after.skipped ? ['invalid-process-counters'] : [])]
    };
  }
  const ram = [];
  const cpu = [];
  const coverage = { observed: after.processes.size, new: 0, disappeared: 0, identityChanged: 0,
    invalidCounters: before.skipped + after.skipped, sampleLimited: before.limited || after.limited };
  for (const { pid, name, start, cpu: ticks, timestamp, workingSetBytes, privateWorkingSetBytes } of after.processes.values()) {
    ram.push({ pid, name, workingSetBytes, privateWorkingSetBytes });
    const earlier = before.processes.get(pid);
    if (!earlier) {
      coverage.new++;
      continue;
    }
    if (earlier.start !== start) {
      coverage.identityChanged++;
      continue;
    }
    const elapsed = timestamp - earlier.timestamp;
    const delta = ticks - earlier.cpu;
    if (elapsed <= 0n || delta < 0n || delta > elapsed * BigInt(logicalProcessors)) {
      coverage.invalidCounters++;
      continue;
    }
    cpu.push({ pid, name, sampleMs: Number(elapsed) / 10000, cpuPercent: Number(delta) / Number(elapsed) / logicalProcessors * 100 });
  }
  for (const pid of before.processes.keys()) {
    if (!after.processes.has(pid)) coverage.disappeared++;
  }
  ram.sort((a, b) => b.workingSetBytes - a.workingSetBytes || a.pid - b.pid);
  cpu.sort((a, b) => b.cpuPercent - a.cpuPercent || a.pid - b.pid);
  if (inventory) {
    const memoryByPid = new Map(ram.map(row => [row.pid, row]));
    const cpuByPid = new Map(cpu.map(row => [row.pid, row]));
    const selected = new Set();
    for (let i = 0; i < ram.length && selected.size < optimizerProcessRows; i++) {
      if (cpu[i]?.cpuPercent > 0) selected.add(cpu[i].pid);
      if (selected.size < optimizerProcessRows) selected.add(ram[i].pid);
    }
    const rows = [...selected].map(pid => {
      const { name, workingSetBytes } = memoryByPid.get(pid);
      const measurement = cpuByPid.get(pid);
      return { pid, name: [...name].slice(0, 48).join(''), workingSetBytes,
        cpuPercent: measurement ? Math.round(measurement.cpuPercent * 1000) / 1000 : null,
        sampleMs: measurement ? Math.round(measurement.sampleMs) : null };
    });
    return { status: 'completed', rows, observed: ram.length, coverage, limit: optimizerProcessRows };
  }
  const limitations = [];
  if (coverage.sampleLimited) limitations.push('process-sample-limit');
  if (coverage.invalidCounters) limitations.push('invalid-process-counters');
  if (!cpu.length) limitations.push('cpu-sample-unavailable');
  const checks = [];
  if (cpu[0]?.cpuPercent > 0) checks.push({ code: 'resample-top-cpu', pid: cpu[0].pid, cpuPercent: cpu[0].cpuPercent });
  if (ram[0].workingSetBytes > 0) checks.push({ code: 'inspect-top-working-set', ...ram[0] });
  return { status: limitations.length ? 'partial' : 'completed', logicalProcessors, coverage, limitations,
    topCpu: cpu.slice(0, top), topMemory: ram.slice(0, top), checks };
}

// Only the fixed system query above can reach this adapter.
export async function measureWindowsProcesses({ locate = locateWindowsPowerShell, run = execFile, signal, onSpawn,
  cpuCount = () => os.cpus().length, processName, inventory = false } = {}) {
  const system = await locate();
  signal?.throwIfAborted();
  if (system.code) return { ...unavailable(system.code), childProcessesStarted: 0 };
  const { executable, cwd, env } = system;
  const before = cpuCount();
  return new Promise(resolve => {
    const child = run(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      cwd, env, signal, shell: false, windowsHide: true, timeout: 10000, maxBuffer: 512 * 1024, encoding: 'utf8'
    }, (error, stdout, stderr) => {
      const code = error?.code;
      const count = error || signal?.aborted ? 0 : cpuCount();
      const data = error || stderr
        ? unavailable(code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'process-output-limit'
          : error?.killed ? 'process-timeout' : ['EACCES', 'EPERM'].includes(code) ? 'access-denied' : 'process-query-failed')
        : summarizeProcessSamples(stdout, before === count ? count : 0, processName, inventory);
      resolve({ ...data, childProcessesStarted: Number(child.pid !== undefined) });
    });
    if (child.pid !== undefined) onSpawn?.();
  });
}

export async function reportProcesses(measure = measureWindowsProcesses) {
  const start = performance.now();
  const { childProcessesStarted, ...report } = await measure();
  return { schemaVersion: 1, kind: 'pc-processes', ...report,
    diagnostics: { elapsedMs: performance.now() - start, nodePeakRssBytes: process.resourceUsage().maxRSS * 1024, childProcessesStarted } };
}
