import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { locateWindowsPowerShell } from '../core/windows-system-tool.mjs';

const sampler = `
$ErrorActionPreference = 'Stop'
$lastMemorySample = [Diagnostics.Stopwatch]::StartNew()
while ($true) {
  if ($lastMemorySample.ElapsedMilliseconds -ge 1000) {
    $memory = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory -Property AvailableMBytes,PagesInputPersec
    [Console]::WriteLine(('memory,{0},{1}' -f $memory.AvailableMBytes,$memory.PagesInputPersec))
    $lastMemorySample.Restart()
  }
  $owners = @(Get-Process -Name 'ollama*' -ErrorAction SilentlyContinue)
  $runnerIds = @(Get-CimInstance Win32_Process -Filter "Name = 'llama-server.exe'" -Property ProcessId,ParentProcessId |
    Where-Object { $owners.Id -contains $_.ParentProcessId } | Select-Object -ExpandProperty ProcessId)
  $runners = @()
  if ($runnerIds.Count -gt 0) { $runners = @(Get-Process -Id $runnerIds -ErrorAction SilentlyContinue) }
  $rows = @($owners + $runners | ForEach-Object {
    try { @([long]$_.Id, [long]$_.WorkingSet64, [long]$_.TotalProcessorTime.Ticks) -join ',' } catch {}
  })
  [Console]::WriteLine(($rows -join ';'))
  Start-Sleep -Milliseconds 250
}
`;

export async function watchOllama(onPressure) {
  const system = await locateWindowsPowerShell();
  if (!system.executable) throw new Error('windows-sampler-unavailable');
  const child = spawn(system.executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(sampler, 'utf16le').toString('base64')], {
    env: system.env, cwd: system.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let samples = 0;
  let idleWorkingSetBytes = 0;
  let peakWorkingSetBytes = 0;
  let memorySamples = 0;
  let peakPagesInputPerSecond = 0;
  let pagingSamples = 0;
  const seen = new Map();
  const exited = new Promise(resolve => child.once('close', resolve));
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('windows-sampler-timeout')), 4000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('close', () => { clearTimeout(timer); reject(new Error('windows-sampler-exited')); });
      lines.on('line', line => {
        const memory = /^memory,(\d+),(\d+)$/.exec(line);
        if (memory) {
          const [, available, pagesIn] = memory.map(Number);
          memorySamples++;
          peakPagesInputPerSecond = Math.max(peakPagesInputPerSecond, pagesIn);
          pagingSamples = available < 1536 && pagesIn >= 1000 ? pagingSamples + 1 : 0;
          if (available < 768) onPressure?.('low-available-ram');
          else if (pagingSamples >= 3) onPressure?.('sustained-paging');
          return;
        }
        if (!/^\d+,\d+,\d+(;\d+,\d+,\d+)*$/.test(line)) return;
        let workingSet = 0;
        for (const fields of line.split(';')) {
          const [id, rss, ticks] = fields.split(',').map(Number);
          if (!seen.has(id)) seen.set(id, { first: samples === 0 ? ticks : 0, last: ticks });
          seen.get(id).last = ticks;
          workingSet += rss;
        }
        if (samples === 0) idleWorkingSetBytes = workingSet;
        peakWorkingSetBytes = Math.max(peakWorkingSetBytes, workingSet);
        samples++;
        clearTimeout(timer);
        resolve();
      });
    });
  } catch (error) {
    child.kill();
    lines.close();
    await exited;
    throw error;
  }
  return {
    snapshot() {
      const cpuSeconds = [...seen.values()].reduce((sum, { first, last }) => sum + (last - first), 0) / 1e7;
      if (child.exitCode !== null || !memorySamples) throw new Error('windows-memory-sampler-unavailable');
      return { samples, memorySamples, peakPagesInputPerSecond, idleWorkingSetBytes, peakWorkingSetBytes, cpuSeconds };
    },
    async close() {
      child.kill();
      lines.close();
      await exited;
    }
  };
}
