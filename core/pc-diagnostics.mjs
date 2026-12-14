import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeDrive, readWindowsVolume } from './windows-volume.mjs';

const unavailable = code => ({ status: 'unavailable', code });
const cleanLabel = value => typeof value === 'string'
  ? value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 160) || null : null;
const counter = value => Number.isSafeInteger(value) && value >= 0;

function observe(operation) {
  try { return operation(); } catch (error) {
    return unavailable(['EACCES', 'EPERM'].includes(error?.code) ? 'access-denied' : 'measurement-failed');
  }
}

export function cpuUtilization(before, after, windows) {
  if (!Array.isArray(before) || !Array.isArray(after) || !before.length || before.length !== after.length) return null;
  // On Windows libuv derives sys from kernel minus idle. Interrupt time is already part of kernel time.
  const fields = windows ? ['user', 'sys', 'idle'] : ['user', 'sys', 'idle', 'nice', 'irq'];
  let total = 0;
  let idle = 0;
  for (let i = 0; i < before.length; i++) {
    if (before[i]?.model !== after[i]?.model) return null;
    for (const field of fields) {
      const start = before[i]?.times?.[field];
      const end = after[i]?.times?.[field];
      if (!counter(start) || !counter(end) || end < start) return null;
      const delta = end - start;
      total += delta;
      if (field === 'idle') idle += delta;
    }
  }
  return total > 0 && Number.isSafeInteger(total) ? (total - idle) / total * 100 : null;
}

async function sampleCpu(system, windows, wait, now, signal) {
  const start = now();
  const before = observe(() => system.cpus());
  if (!Array.isArray(before) || before.length === 0) return unavailable(before?.code ?? 'cpu-counters-unavailable');
  await wait(500);
  signal?.throwIfAborted();
  const sampleMs = now() - start;
  const after = observe(() => system.cpus());
  const model = cleanLabel(before[0]?.model);
  const logicalProcessors = before.length;
  const utilizationPercent = cpuUtilization(before, after, windows);
  const data = { model, logicalProcessors, sampleMs: Number.isFinite(sampleMs) && sampleMs > 0 ? sampleMs : null };
  if (utilizationPercent === null || data.sampleMs === null) {
    return { ...unavailable(after?.code ?? 'cpu-counters-unavailable'), ...data };
  }
  return { status: 'ok', ...data, utilizationPercent };
}

function readMemory(system, windows) {
  const totalBytes = system.totalmem();
  const availableBytes = system.freemem();
  if (!counter(totalBytes) || totalBytes === 0 || !counter(availableBytes) || availableBytes > totalBytes
    || (windows && availableBytes === 0)) return unavailable('memory-counters-unavailable');
  const usedBytes = totalBytes - availableBytes;
  return { status: 'ok', totalBytes, availableBytes, usedBytes, usedPercent: usedBytes / totalBytes * 100,
    availableDefinition: windows ? 'windows-available-physical' : 'os-freemem' };
}

const rules = [
  ['cpu', 'utilizationPercent', 85, 'high-cpu-sample'],
  ['memory', 'usedPercent', 90, 'high-physical-memory-use'],
  ['disk', 'usedPercent', 90, 'low-volume-free-space']
];

export async function diagnosePc({ drive, system = os, readVolume = readWindowsVolume, wait = delay, includeOperatingSystem = true,
  includeCpu = true, includeMemory = true, now = () => performance.now(), clock = () => new Date(), signal } = {}) {
  signal?.throwIfAborted();
  if (drive !== undefined && normalizeDrive(drive) !== drive) throw new TypeError('Invalid drive letter.');
  const start = now();
  const platform = system.platform();
  const windows = platform === 'win32';
  const operatingSystem = includeOperatingSystem ? observe(() => {
    const details = { platform: cleanLabel(platform), type: cleanLabel(system.type()), release: cleanLabel(system.release()),
      architecture: cleanLabel(system.arch()) };
    return Object.values(details).every(Boolean) ? { status: 'ok', ...details } : unavailable('os-data-unavailable');
  }) : { status: 'not-requested' };
  const cpuStartedMs = now() - start;
  const cpu = includeCpu ? await sampleCpu(system, windows, wait, now, signal) : { status: 'not-requested' };
  const sampleTimes = {};
  if (cpu.status === 'ok') sampleTimes.cpu = clock().toISOString();
  signal?.throwIfAborted();
  const memory = includeMemory ? observe(() => readMemory(system, windows)) : { status: 'not-requested' };
  if (memory.status === 'ok') sampleTimes.memory = clock().toISOString();
  const memoryObservedMs = now() - start;
  const volume = drive ? await readVolume(drive, { signal }) : { status: 'not-requested', childProcessesStarted: 0 };
  const { childProcessesStarted, ...volumeData } = volume;
  const disk = drive ? { drive, scope: 'logical-volume', ...volumeData } : volumeData;
  const measurements = { operatingSystem, cpu, memory, disk };
  const findings = resourceFindings(measurements);
  const status = [operatingSystem, cpu, memory, disk].some(item => item.status === 'unavailable') ? 'partial' : 'completed';
  return { schemaVersion: 1, status, ...measurements, findings, sampleTimes,
    ...(!includeOperatingSystem && { timing: { cpuStartedMs, memoryObservedMs } }),
    diagnostics: { elapsedMs: now() - start, nodePeakRssBytes: process.resourceUsage().maxRSS * 1024, childProcessesStarted } };
}

export function resourceFindings(measurements) {
  return rules.flatMap(([metric, field, thresholdPercent, code]) => {
    const measure = measurements[metric];
    const valuePercent = measure?.[field];
    return measure?.status === 'ok' && Number.isFinite(valuePercent) && valuePercent >= thresholdPercent && valuePercent <= 100
      ? [{ code, metric, thresholdPercent, valuePercent, cause: 'unknown' }] : [];
  });
}
