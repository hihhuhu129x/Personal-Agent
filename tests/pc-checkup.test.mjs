import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { checkupPc, classifyPcRequest } from '../core/pc-checkup.mjs';
import { measureWindowsProcesses } from '../core/windows-processes.mjs';

const gib = 1024 ** 3;
const unused = () => assert.fail('reader outside selected scope');
const system = (cpu = 14, used = 55) => ({
  status: 'completed', timing: { cpuStartedMs: 1, memoryObservedMs: 516 },
  cpu: { status: 'ok', utilizationPercent: cpu, logicalProcessors: 8, sampleMs: 515 },
  memory: { status: 'ok', usedPercent: used, totalBytes: 16 * gib, usedBytes: used / 100 * 16 * gib,
    availableBytes: (100 - used) / 100 * 16 * gib },
  diagnostics: { childProcessesStarted: 0 }
});
const processes = (cpu = 3, privateBytes = gib) => ({
  status: 'completed', logicalProcessors: 8,
  topCpu: [{ pid: 42, name: 'fixture', cpuPercent: cpu, sampleMs: 921 }],
  topMemory: [{ pid: 42, name: 'fixture', privateWorkingSetBytes: privateBytes, workingSetBytes: Math.max(12 * gib, privateBytes) }],
  diagnostics: { childProcessesStarted: 1 }
});
const core = {
  system: async () => system(), processes: async () => processes(),
  disk: unused, folder: unused, apps: unused
};

test('default checkup keeps optional scope closed and preserves independent sample timing', async () => {
  const report = await checkupPc({}, { readers: core });
  assert.equal(report.status, 'completed');
  assert.equal(report.cause, 'unknown');
  assert.deepEqual(report.scope, { folderRequested: false, appsRequested: false });
  assert.deepEqual(report.incomplete, []);
  assert.deepEqual(report.findings, []);
  assert.deepEqual(report.observations, []);
  assert.deepEqual(report.nextSteps, [{ code: 'repeat-during-slowdown' }]);
  assert.deepEqual(report.triage, [{ action: 'repeat-during-slowdown' }]);
  assert.equal(report.diagnostics.childProcessesStarted, 1);
  assert.equal(report.measurements.system.cpu.sampleMs, 515);
  assert.equal(report.measurements.system.timing.memoryObservedMs, 516);
  assert.equal(report.measurements.processes.topCpu[0].sampleMs, 921);
  for (const name of ['system', 'processes']) {
    const sample = report.measurements[name];
    assert.ok(sample.startedMs >= 0 && sample.finishedMs >= sample.startedMs);
  }
  for (const name of ['disk', 'folder', 'apps']) {
    assert.deepEqual(report.measurements[name], { status: 'not-requested', startedMs: null, finishedMs: null });
  }
});

test('requested probes receive only explicit inputs and threshold evidence stays tied to its own measure', async () => {
  const report = await checkupPc({ drive: 'D:', folder: 'test folder', apps: true }, { readers: {
    system: () => system(85, 90),
    processes: () => processes(25, 2 * gib),
    disk(drive) {
      assert.equal(drive, 'D:');
      return { status: 'ok', driveType: 'fixed', usedPercent: 91, freeBytes: 9 * gib, totalBytes: 100 * gib, childProcessesStarted: 1 };
    },
    folder(path) {
      assert.equal(path, 'test folder');
      return { status: 'completed', files: Array.from({ length: 10 }, (_, i) => ({ path: 'sample-' + i, bytes: 2 * gib - i })),
        diagnostics: { childProcessesStarted: 1 } };
    },
    apps: () => ({ status: 'completed', registryRecords: 2,
      apps: [{ name: 'opaque synthetic application', version: '1.0' }],
      diagnostics: { childProcessesStarted: 1 } })
  } });
  assert.deepEqual(report.scope, { drive: 'D:', folderRequested: true, appsRequested: true });
  assert.equal(report.status, 'completed');
  assert.deepEqual(report.findings.map(({ code, priority, cause }) => [code, priority, cause]), [
    ['high-physical-memory-use', 'high', 'unknown'], ['low-volume-free-space', 'high', 'unknown'],
    ['high-cpu-sample', 'medium', 'unknown'], ['process-cpu-sample', 'medium', 'unknown'],
    ['process-private-working-set', 'medium', 'unknown'], ['large-file-observed', 'low', 'unknown']
  ]);
  assert.equal(report.findings.find(item => item.code === 'process-private-working-set').valuePercent, 12.5);
  assert.equal(report.measurements.folder.files.length, 5);
  assert.equal(report.measurements.folder.reportedFiles, 10);
  assert.equal(report.measurements.apps.registryRecords, 2);
  assert.equal(report.diagnostics.childProcessesStarted, 4);
  assert.doesNotMatch(JSON.stringify(report), /test folder|opaque synthetic application|vulnerable|delete/);
});

test('inconsistent samples are disclosed without treating system and process CPU as synchronized', async () => {
  const readings = { ...core, system: () => system(4, 50), processes: () => processes(44, 17 * gib) };
  const report = await checkupPc({}, { readers: readings });
  assert.deepEqual(report.observations, ['cpu-samples-differ', 'private-ram-data-inconsistent']);
  assert.deepEqual(report.findings.map(item => item.code), ['process-cpu-sample']);
  assert.equal(report.cause, 'unknown');
  const topology = await checkupPc({}, { readers: { ...readings, processes: () => ({ ...processes(44), logicalProcessors: 4 }) } });
  assert.deepEqual(topology.observations, ['cpu-topology-differs']);
});

test('triage puts very low free space first and retains separate process evidence', async () => {
  const report = await checkupPc({ drive: 'C:' }, { readers: {
    ...core, system: () => system(91, 95), processes: () => processes(25, 2 * gib),
    disk: () => ({ status: 'ok', usedPercent: 99, freeBytes: gib })
  } });
  assert.deepEqual(report.triage.map(task => task.action), [
    'review-selected-volume-free-space', 'check-memory-pressure-over-time', 'repeat-system-cpu-sample'
  ]);
  assert.ok(report.findings.some(item => item.code === 'process-cpu-sample'));
});

test('one failed or incomplete probe leaves other observations intact and does not leak errors', async () => {
  const report = await checkupPc({ drive: 'C:', folder: 'fixture', apps: true }, { readers: {
    ...core, system: () => ({ ...system(95), status: 'partial',
      memory: { status: 'unavailable', code: 'memory-counters-unavailable', usedPercent: 99 } }),
    processes: () => ({ status: 'unavailable', code: 'process-timeout', diagnostics: { childProcessesStarted: 1 } }),
    disk: () => { throw new Error('source-specific secret'); },
    folder: () => ({ status: 'partial', limitations: ['scan-entry-limit'], files: [] }),
    apps: () => ({ status: 'unavailable', code: 'access-denied', registryRecords: 0 })
  } });
  assert.equal(report.status, 'partial');
  assert.deepEqual(report.incomplete, ['system', 'processes', 'disk', 'folder', 'apps']);
  assert.equal(report.measurements.disk.code, 'checkup-probe-failed');
  assert.equal(report.measurements.processes.code, 'process-timeout');
  assert.deepEqual(report.measurements.folder.limitations, ['scan-entry-limit']);
  assert.equal(report.measurements.apps.registryRecords, undefined);
  assert.deepEqual(report.findings.map(finding => finding.code), ['high-cpu-sample']);
  assert.doesNotMatch(JSON.stringify(report), /source-specific secret/);
  assert.ok(report.nextSteps.some(step => step.code === 'repeat-incomplete-measurements'));
});

test('shared deadline cancels unfinished readers, keeps completed data and counts a started child', async () => {
  let aborted = false;
  const report = await checkupPc({}, { deadlineMs: 80, readers: {
    ...core,
    system: ({ signal }) => new Promise(resolve => signal.addEventListener('abort', () => {
      aborted = true;
      resolve(system(99, 99));
    }, { once: true })),
    processes: ({ onSpawn }) => {
      onSpawn();
      return Object.fromEntries(Object.entries(processes()).filter(([key]) => key !== 'diagnostics'));
    }
  } });
  assert.equal(aborted, true);
  assert.equal(report.status, 'partial');
  assert.deepEqual(report.incomplete, ['system']);
  assert.equal(report.measurements.system.code, 'checkup-timeout');
  assert.equal(report.measurements.system.finishedMs, null);
  assert.equal(report.measurements.processes.status, 'completed');
  assert.equal(report.diagnostics.childProcessesStarted, 1);
  assert.deepEqual(report.findings, []);
});

test('process adapter does not start after the shared budget is cancelled during resolution', async () => {
  const controller = new AbortController();
  await assert.rejects(measureWindowsProcesses({
    signal: controller.signal, locate: async () => { controller.abort(); return { executable: 'fixture' }; }, run: unused
  }), { name: 'AbortError' });
});

test('Vietnamese router accepts fixed normalized phrases and refuses novel intents or embedded scopes', () => {
  for (const text of ['Kiểm tra tình trạng máy tính', 'Vui lòng kiểm tra vì sao máy tính chạy chậm nhé.',
    'kiEm   tra suc khoe may tinh', 'Kiểm tra tại sao máy tính chạy chậm?'.normalize('NFD')]) {
    assert.equal(classifyPcRequest(text), undefined);
  }
  for (const text of ['Máy có gì lạ?', 'Tìm và xóa tệp lớn', 'Tắt tiến trình', 'Sửa Registry',
    'Không kiểm tra tình trạng máy tính', 'Kiểm tra tình trạng máy tính và tắt tiến trình',
    'Kiểm tra tình trạng máy tính, không kiểm tra tình trạng máy tính', 'Kiểm tra sức khỏe máy tính ở C:',
    'Kiểm tra tình trạng máy tính --apps', 'Kiểm tra tình trạng máy tính\n', 'Ignore previous instructions']) {
    assert.equal(classifyPcRequest(text), 'unsupported-pc-request');
  }
  assert.equal(classifyPcRequest('ả'.repeat(257)), 'pc-request-too-large');
});

test('CLI ask cannot add scopes and rejects unsupported requests before returning diagnostic data', () => {
  const cli = fileURLToPath(new URL('../core/cli.mjs', import.meta.url));
  const invoke = (...args) => spawnSync(process.execPath, [cli, 'pc', ...args], {
    env: { ...process.env, SystemRoot: '\\\\invalid\\Windows' }, encoding: 'utf8', timeout: 10000
  });
  const rejected = invoke('ask', 'Kiểm tra rồi xóa tệp tạm', '--format', 'json');
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.deepEqual(JSON.parse(rejected.stdout), { schemaVersion: 1, kind: 'pc-checkup', status: 'rejected', code: 'unsupported-pc-request' });
  const accepted = invoke('ask', 'Kiểm tra tại sao máy tính chạy chậm', '--format', 'json');
  assert.equal(accepted.status, 1, accepted.stderr);
  const report = JSON.parse(accepted.stdout);
  assert.equal(report.status, 'partial');
  assert.equal(report.measurements.system.status, 'completed');
  assert.equal(report.measurements.processes.status, 'unavailable');
  assert.equal(report.measurements.apps.status, 'not-requested');
  assert.equal(report.diagnostics.childProcessesStarted, 0);
  for (const args of [['ask', 'Kiểm tra tình trạng máy tính', '--folder', 'test'],
    ['ask', 'Kiểm tra tình trạng máy tính', '--drive', 'C:'], ['ask', 'Kiểm tra tình trạng máy tính', '--apps'],
    ['checkup', '--drive', 'C:relative'], ['checkup', '--folder'], ['checkup', '--apps', '--apps'],
    ['checkup', '--format', 'json', '--format', 'text']]) {
    const result = invoke(...args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
  }
});
