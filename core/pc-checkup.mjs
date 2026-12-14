import { setTimeout as delay } from 'node:timers/promises';
import { diagnosePc, resourceFindings } from './pc-diagnostics.mjs';
import { reportLargeFiles } from './pc-large-files.mjs';
import { readWindowsApps, reportApps } from './windows-apps.mjs';
import { measureWindowsProcesses, reportProcesses } from './windows-processes.mjs';
import { normalizeDrive, readWindowsVolume } from './windows-volume.mjs';
import { rulePcIntent } from './pc-intent.mjs';

const timeoutMs = 12000;
const topProcesses = 3;
const topFiles = 5;
const processCpuThreshold = 20;
const privateRamThreshold = 10;
const finished = new Set(['ok', 'completed', 'not-requested']);
const followups = {
  'high-cpu-sample': 'repeat-system-cpu-sample',
  'high-physical-memory-use': 'check-memory-pressure-over-time',
  'low-volume-free-space': 'review-selected-volume-free-space',
  'process-cpu-sample': 'resample-process-cpu',
  'process-private-working-set': 'compare-process-private-memory-over-time',
  'large-file-observed': 'verify-file-purpose'
};
const validPercent = value => Number.isFinite(value) && value >= 0 && value <= 100;

const probes = {
  system: ({ signal }) => diagnosePc({ signal, includeOperatingSystem: false, wait: ms => delay(ms, undefined, { signal }) }),
  processes: options => reportProcesses(() => measureWindowsProcesses(options)),
  disk: readWindowsVolume,
  folder: reportLargeFiles,
  apps: options => reportApps(undefined, () => readWindowsApps(options))
};

const fields = {
  system: ['cpu', 'memory', 'timing', 'sampleTimes'],
  processes: ['logicalProcessors', 'coverage', 'limitations', 'topCpu', 'topMemory'],
  disk: ['driveType', 'totalBytes', 'usedBytes', 'freeBytes', 'usedPercent'],
  folder: ['coverage', 'limits', 'limitations', 'files'],
  apps: ['sources', 'notCovered', 'registryRecords', 'development']
};

function summarize(name, report) {
  const data = { status: report.status, ...(report.code && { code: report.code }) };
  if (report.status === 'unavailable') return data;
  for (const field of fields[name]) {
    if (Object.hasOwn(report, field)) data[field] = report[field];
  }
  if (name === 'processes') {
    if (data.topCpu) data.topCpu = data.topCpu.slice(0, topProcesses);
    if (data.topMemory) data.topMemory = data.topMemory.slice(0, topProcesses);
  } else if (name === 'folder' && data.files) {
    data.reportedFiles = data.files.length;
    data.files = data.files.slice(0, topFiles);
  } else if (name === 'apps' && data.development) {
    const { agentRuntime, tools } = data.development;
    data.development = { agentRuntime, tools: tools.map(({ name, status, registered, installation, versionStatus }) =>
      ({ name, status, registered, installation, versionStatus })) };
  }
  return data;
}

export function assessCheckup({ system, processes, disk, folder }) {
  const { cpu, memory } = system;
  const findings = resourceFindings({ cpu, memory, disk }).map(finding => ({
    ...finding, priority: finding.metric === 'cpu' ? 'medium' : 'high'
  }));
  const observations = [];
  const leadCpu = processes.topCpu?.[0];
  if (leadCpu && validPercent(leadCpu.cpuPercent) && leadCpu.cpuPercent >= processCpuThreshold) {
    findings.push({ code: 'process-cpu-sample', priority: 'medium', cause: 'unknown', pid: leadCpu.pid, name: leadCpu.name,
      valuePercent: leadCpu.cpuPercent, thresholdPercent: processCpuThreshold });
  }

  if (cpu?.status === 'ok' && validPercent(cpu.utilizationPercent) && leadCpu && validPercent(leadCpu.cpuPercent)) {
    if (Number.isInteger(cpu.logicalProcessors) && Number.isInteger(processes.logicalProcessors)
      && cpu.logicalProcessors !== processes.logicalProcessors) observations.push('cpu-topology-differs');
    else if (leadCpu.cpuPercent - cpu.utilizationPercent >= 15) observations.push('cpu-samples-differ');
  }
  if (memory?.status === 'ok' && Number.isSafeInteger(memory.totalBytes) && memory.totalBytes > 0) {
    const rows = processes.topMemory?.filter(row => Number.isSafeInteger(row.privateWorkingSetBytes)
      && row.privateWorkingSetBytes >= 0 && row.privateWorkingSetBytes <= row.workingSetBytes) ?? [];
    if (rows.some(row => row.privateWorkingSetBytes > memory.totalBytes)) observations.push('private-ram-data-inconsistent');
    const candidate = rows.filter(row => row.privateWorkingSetBytes <= memory.totalBytes)
      .sort((a, b) => b.privateWorkingSetBytes - a.privateWorkingSetBytes || a.pid - b.pid)[0];
    const percent = candidate?.privateWorkingSetBytes / memory.totalBytes * 100;
    if (percent >= privateRamThreshold) {
      findings.push({ code: 'process-private-working-set', priority: 'medium', cause: 'unknown', pid: candidate.pid,
        name: candidate.name, privateWorkingSetBytes: candidate.privateWorkingSetBytes,
        valuePercent: percent, thresholdPercent: privateRamThreshold });
    }
  }
  if (folder.files?.[0]?.bytes >= 1024 ** 3) {
    findings.push({ code: 'large-file-observed', priority: 'low', cause: 'unknown', bytes: folder.files[0].bytes });
  }
  const priority = { high: 0, medium: 1, low: 2 };
  findings.sort((a, b) => priority[a.priority] - priority[b.priority]);
  return { findings, observations };
}

function prioritize(findings, disk, incomplete) {
  const byCode = new Map(findings.map(item => [item.code, item]));
  const order = ['high-physical-memory-use', 'low-volume-free-space', 'high-cpu-sample',
    'process-cpu-sample', 'process-private-working-set', 'large-file-observed'];
  if (disk.status === 'ok' && Number.isFinite(disk.freeBytes) && disk.freeBytes <= 2 * 1024 ** 3) {
    order.splice(1, 1);
    order.unshift('low-volume-free-space');
  }
  const tasks = [];
  for (const code of order) {
    const item = byCode.get(code);
    if (!item) continue;
    // System-wide pressure comes first. Related process samples remain in the evidence.
    if (code === 'process-cpu-sample' && byCode.has('high-cpu-sample')
      || code === 'process-private-working-set' && byCode.has('high-physical-memory-use')) continue;
    tasks.push({ finding: item, action: followups[code] });
  }
  if (incomplete.length) tasks.push({ action: 'repeat-incomplete-measurements', measurements: incomplete });
  if (!tasks.length) tasks.push({ action: 'repeat-during-slowdown' });
  return tasks;
}

export async function checkupPc({ drive, folder, apps = false } = {},
  { readers = probes, deadlineMs = timeoutMs, signal: parent, admit = () => true } = {}) {
  if (drive !== undefined && normalizeDrive(drive) !== drive) throw new TypeError('Invalid drive letter.');
  if (folder !== undefined && (typeof folder !== 'string' || !folder.trim())) throw new TypeError('Invalid folder.');
  if (typeof apps !== 'boolean') throw new TypeError('Invalid apps selection.');

  const start = performance.now();
  const elapsed = () => performance.now() - start;
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const jobs = {
    system: options => readers.system(options),
    processes: options => readers.processes(options),
    disk: drive === undefined ? null : options => readers.disk(drive, options),
    folder: folder === undefined ? null : options => readers.folder(folder, options),
    apps: apps ? options => readers.apps(options) : null
  };
  const samples = Object.fromEntries(Object.entries(jobs).map(([name, run]) => [name, {
    pending: Boolean(run), data: { status: run ? 'timed-out' : 'not-requested' }, startedMs: null, finishedMs: null, children: 0
  }]));
  async function collect(name, run) {
    if (signal.aborted || elapsed() >= deadlineMs) return;
    const sample = samples[name];
    if (!admit()) {
      sample.pending = false;
      sample.data = { status: 'unavailable', code: 'task-budget' };
      return;
    }
    sample.startedMs = elapsed();
    let data;
    try {
      const report = await run({ signal, onSpawn: () => sample.children++ });
      if (signal.aborted || elapsed() >= deadlineMs) return;
      sample.children = Math.max(sample.children, report.diagnostics?.childProcessesStarted ?? report.childProcessesStarted ?? 0);
      data = summarize(name, report);
    } catch {
      if (signal.aborted || elapsed() >= deadlineMs) return;
      data = { status: 'unavailable', code: 'checkup-probe-failed' };
    }
    sample.data = data;
    sample.pending = false;
    sample.finishedMs = elapsed();
  }

  let timer, finish;
  const deadline = new Promise(resolve => {
    finish = resolve;
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', finish, { once: true });
    timer = setTimeout(() => {
      controller.abort();
      resolve();
    }, deadlineMs);
  });
  try {
    const work = Promise.all(Object.entries(jobs).filter(([, run]) => run).map(([name, run]) => collect(name, run)));
    await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', finish);
    controller.abort();
  }

  const measurements = Object.fromEntries(Object.entries(samples).map(([name, sample]) => [name, {
    ...sample.data, ...(sample.pending && { code: 'checkup-timeout' }), startedMs: sample.startedMs, finishedMs: sample.finishedMs
  }]));
  const incomplete = Object.entries(measurements).filter(([, measure]) => !finished.has(measure.status))
    .map(([name]) => name);
  const { findings, observations } = assessCheckup(measurements);
  const nextSteps = findings.map(({ code, pid }) => ({ code: followups[code], ...(pid !== undefined && { pid }) }));
  if (incomplete.length) nextSteps.push({ code: 'repeat-incomplete-measurements', measurements: incomplete });
  if (observations.length || nextSteps.length === 0) nextSteps.push({ code: 'repeat-during-slowdown' });
  return {
    schemaVersion: 1, kind: 'pc-checkup', status: incomplete.length ? 'partial' : 'completed', cause: 'unknown',
    scope: { ...(drive !== undefined && { drive }), folderRequested: folder !== undefined, appsRequested: apps },
    measurements, findings, observations, nextSteps, incomplete, triage: prioritize(findings, measurements.disk, incomplete),
    limits: { deadlineMs, topProcesses, topFiles },
    diagnostics: { elapsedMs: elapsed(), nodePeakRssBytes: process.resourceUsage().maxRSS * 1024,
      childProcessesStarted: Object.values(samples).reduce((sum, sample) => sum + sample.children, 0) }
  };
}

export function classifyPcRequest(request) {
  const route = rulePcIntent(request);
  return route.status === 'ready' ? undefined : route.code;
}
