import assert from 'node:assert/strict';
import { checkupPc } from '../../core/pc-checkup.mjs';

const gib = 1024 ** 3;
const cpu = { status: 'ok', model: 'Fixture CPU', logicalProcessors: 8, sampleMs: 850, utilizationPercent: 87 };
const memory = { status: 'ok', totalBytes: 16 * gib, availableBytes: 4 * gib,
  usedBytes: 12 * gib, usedPercent: 75, availableDefinition: 'windows-available-physical' };
const system = { schemaVersion: 1, status: 'completed', operatingSystem: { status: 'ok', platform: 'win32',
  type: 'Windows_NT', release: 'fixture', architecture: 'x64' }, cpu, memory, disk: { status: 'not-requested' },
  findings: [{ code: 'high-cpu-sample', metric: 'cpu', thresholdPercent: 85, valuePercent: 87, cause: 'unknown' }],
  diagnostics: { elapsedMs: 850, nodePeakRssBytes: 1024, childProcessesStarted: 0 } };
const processData = { schemaVersion: 1, kind: 'pc-processes', status: 'completed', logicalProcessors: 8,
  coverage: { observed: 2, new: 0, disappeared: 0, identityChanged: 0, invalidCounters: 0, sampleLimited: false },
  limitations: [],
  topCpu: [{ pid: 101, name: 'cpu-fixture', sampleMs: 850, cpuPercent: 42 },
    { pid: 202, name: 'ram-fixture', sampleMs: 850, cpuPercent: 7 }],
  topMemory: [{ pid: 202, name: 'ram-fixture', workingSetBytes: 6 * gib, privateWorkingSetBytes: 3 * gib },
    { pid: 101, name: 'cpu-fixture', workingSetBytes: 2 * gib, privateWorkingSetBytes: gib }],
  checks: [], diagnostics: { elapsedMs: 850, childProcessesStarted: 1, nodePeakRssBytes: 1024 } };
const checkup = await checkupPc({}, { readers: {
  system: async () => ({ ...system, timing: { cpuStartedMs: 0, memoryObservedMs: 850 } }),
  processes: async () => processData,
  disk: () => assert.fail('disk reader must remain closed'),
  folder: () => assert.fail('folder reader must remain closed'),
  apps: () => assert.fail('apps reader must remain closed')
} });

export const diagnosticFixtures = { diagnose: system, processes: processData, checkup };
