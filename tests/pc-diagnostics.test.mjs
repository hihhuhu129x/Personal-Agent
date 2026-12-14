import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cpuUtilization, diagnosePc } from '../core/pc-diagnostics.mjs';
import { normalizeDrive, parseVolumeResult, readWindowsVolume } from '../core/windows-volume.mjs';

const cpu = (user, sys, idle, irq = 0) => ({ model: 'Fixture CPU', times: { user, sys, idle, irq, nice: 0 } });
const denied = () => { throw Object.assign(new Error('private fixture detail'), { code: 'EACCES' }); };

test('CPU utilization weights logical CPUs by counter deltas and does not double count Windows interrupts', () => {
  const before = [cpu(5, 10, 50), cpu(6, 20, 60)];
  const after = [cpu(15, 40, 60, 20), cpu(11, 25, 90, 4)];
  assert.equal(cpuUtilization(before, after, true), 50 / 90 * 100);
  assert.equal(cpuUtilization(before, after, false), 74 / 114 * 100);
  assert.equal(cpuUtilization([cpu(0, 0, 0)], [cpu(0, 0, 500)], true), 0);
  assert.equal(cpuUtilization([cpu(0, 0, 0)], [cpu(0, 500, 0)], true), 100);
  for (const invalid of [[], before, [cpu(0, 1, 0), before[1]], [cpu(NaN, 0, 20), after[1]],
    [{ ...after[0], model: 'Another CPU' }, after[1]]]) {
    assert.equal(cpuUtilization(before, invalid, true), null);
  }
});

function fakeSystem(overrides = {}) {
  const snapshots = [[cpu(0, 0, 0)], [cpu(80, 10, 10)]];
  return { platform: () => 'win32', arch: () => 'x64', type: () => 'Windows_NT', release: () => '10.0.0',
    totalmem: () => 1000, freemem: () => 100, cpus: () => snapshots.shift(), ...overrides };
}

test('reports actual sample interval, physical RAM and independent threshold findings for a selected logical volume', async () => {
  let tick = 0;
  const system = fakeSystem({ freemem: () => { tick += 4; return 100; } });
  const report = await diagnosePc({ drive: 'C:', system, now: () => tick, clock: () => new Date(tick),
    wait: async requested => { assert.equal(requested, 500); tick += 523; },
    readVolume: async drive => {
      assert.equal(drive, 'C:');
      return { ...parseVolumeResult('3 40000 4000\r\n'), childProcessesStarted: 1 };
    } });
  assert.equal(report.status, 'completed');
  assert.equal(report.cpu.sampleMs, 523);
  assert.deepEqual(report.sampleTimes, { cpu: '1970-01-01T00:00:00.523Z', memory: '1970-01-01T00:00:00.527Z' });
  assert.equal(report.cpu.utilizationPercent, 90);
  assert.deepEqual(report.memory, { status: 'ok', totalBytes: 1000, availableBytes: 100, usedBytes: 900,
    usedPercent: 90, availableDefinition: 'windows-available-physical' });
  assert.equal(report.disk.scope, 'logical-volume');
  assert.equal(report.disk.freeBytes, 4000);
  assert.equal(report.diagnostics.childProcessesStarted, 1);
  assert.deepEqual(report.findings.map(({ code, cause }) => [code, cause]), [
    ['high-cpu-sample', 'unknown'], ['high-physical-memory-use', 'unknown'], ['low-volume-free-space', 'unknown']
  ]);
});

test('missing and denied counters produce partial reports and no fabricated measurements', async () => {
  const wait = async () => {};
  const noDisk = () => assert.fail('unselected volume was probed');
  for (const overrides of [{ totalmem: () => 0 }, { freemem: () => 0 }, { freemem: () => 1001 }, { freemem: () => NaN }]) {
    const report = await diagnosePc({ system: fakeSystem(overrides), wait, readVolume: noDisk });
    assert.equal(report.status, 'partial');
    assert.equal(report.memory.code, 'memory-counters-unavailable');
    assert.ok(!Object.hasOwn(report.sampleTimes, 'memory'));
    assert.equal(report.disk.status, 'not-requested');
  }
  const report = await diagnosePc({ drive: 'Z:', system: fakeSystem({ type: denied, cpus: denied, freemem: denied }), wait,
    readVolume: async () => ({ ...parseVolumeResult('7\n'), childProcessesStarted: 1 }) });
  assert.equal(report.status, 'partial');
  for (const section of ['operatingSystem', 'cpu', 'memory', 'disk']) assert.equal(report[section].code, 'access-denied');
  assert.deepEqual(report.findings, []);
  assert.doesNotMatch(JSON.stringify(report), /private fixture detail/);
});

test('accepts only explicit drive roots and invariant fixed-volume results', async () => {
  for (const drive of ['c:', 'C:/', 'c:\\']) assert.equal(normalizeDrive(drive), 'C:');
  for (const invalid of ['C', 'C:relative', 'C:\\directory', 'C:\n', ' C:', '\\\\host\\share', 'https://example.invalid', 'C: &']) {
    assert.equal(normalizeDrive(invalid), undefined);
    await assert.rejects(readWindowsVolume(invalid), TypeError);
  }
  for (const [type, code] of [[0, 'unknown-drive'], [1, 'drive-not-found'], [2, 'removable-drive'], [4, 'network-drive'],
    [5, 'optical-drive'], [6, 'ram-drive'], [9, 'drive-type-changed']]) {
    assert.deepEqual(parseVolumeResult(`${type}\r\n`), { status: 'unavailable', code });
  }
  for (const invalid of ['3', '3 0 0', '3 10 11', '4 10 1', '3 1.000 200', '3 ١٠ ١', '3 9007199254740992 0', '3 10 0\nx']) {
    assert.equal(parseVolumeResult(invalid).code, 'invalid-volume-output');
  }
  assert.equal(parseVolumeResult('3 10 0\n').usedPercent, 100);
});

const cli = fileURLToPath(new URL('../core/cli.mjs', import.meta.url));
const guard = `import assert from 'node:assert/strict';
import net from 'node:net';
import childProcess from 'node:child_process';
import fs from 'node:fs/promises';
import { win32 as path } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const unexpected = () => { process.stderr.write('Unexpected side effect'); process.exit(99); };
net.Socket.prototype.connect = unexpected;
const fixture = process.env.PA_VOLUME_FIXTURE;
childProcess.execFile = fixture ? (file, args, options, callback) => {
  const expected = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  assert.equal(file.toLowerCase(), expected.toLowerCase());
  assert.deepEqual(args.slice(0, 4), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command']);
  assert.equal(args.length, 5);
  assert.ok(args[4].indexOf('$d.DriveType') < args[4].indexOf('$d.TotalSize'));
  assert.ok(args[4].includes('C:'));
  assert.equal(options.shell, false);
  assert.equal(options.timeout, 4000);
  assert.equal(options.maxBuffer, 4096);
  const error = fixture === 'timeout' ? { killed: true } : fixture === 'limit' ? { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' } : null;
  queueMicrotask(() => callback(error, fixture === 'network' ? '4\\r\\n' : '', ''));
  return { pid: 42 };
} : unexpected;
for (const method of ['mkdir','writeFile','open','readdir']) fs[method] = unexpected;
syncBuiltinESMExports();`;
const preload = 'data:text/javascript,' + encodeURIComponent(guard);
const invokeWithEnv = (env, args) => spawnSync(process.execPath, ['--import', preload, cli, 'pc', ...args], {
  encoding: 'utf8', timeout: 10_000, env
});
const invoke = (...args) => invokeWithEnv({ ...process.env, SystemRoot: '\\\\invalid\\Windows' }, args);

test('CLI reports in Vietnamese and JSON without network, logs or subprocesses by default', () => {
  const json = invoke('diagnose', '--format', 'json');
  assert.equal(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout);
  assert.equal(report.disk.status, 'not-requested');
  assert.ok(report.cpu.sampleMs >= 450);
  assert.ok(report.cpu.utilizationPercent >= 0 && report.cpu.utilizationPercent <= 100);
  assert.ok(report.memory.totalBytes >= report.memory.availableBytes);
  assert.ok(report.diagnostics.nodePeakRssBytes > 0);
  assert.equal(report.diagnostics.childProcessesStarted, 0);
  const text = invoke('diagnose');
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Chẩn đoán PC.*\nDữ kiện/u);
  const selected = invoke('diagnose', '--drive', 'C:', '--format', 'json');
  assert.equal(selected.status, 1, selected.stderr);
  const { disk } = JSON.parse(selected.stdout);
  assert.equal(disk.code, process.platform === 'win32' ? 'system-tool-unavailable' : 'requires-windows');
});

test('volume probe uses fixed invocation bounds and reports simulated network type, timeout and output caps', () => {
  const args = ['diagnose', '--drive', 'C:', '--format', 'json'];
  for (const [fixture, code] of [['network', 'network-drive'], ['timeout', 'volume-timeout'], ['limit', 'volume-output-limit']]) {
    const result = invokeWithEnv({ ...process.env, PA_VOLUME_FIXTURE: fixture }, args);
    assert.equal(result.status, 1, result.stderr);
    const { disk, diagnostics } = JSON.parse(result.stdout);
    assert.equal(disk.code, process.platform === 'win32' ? code : 'requires-windows');
    assert.equal(disk.totalBytes, undefined);
    assert.equal(diagnostics.childProcessesStarted, process.platform === 'win32' ? 1 : 0);
  }
});

test('CLI rejects invalid scope, extra flags and unknown actions without invoking probes', () => {
  for (const args of [[], ['repair'], ['diagnose', '--processes'], ['diagnose', '--backend', 'ollama'],
    ['diagnose', '--drive', 'C:\\subdir'], ['diagnose', '--drive', '\\\\host\\share'], ['diagnose', '--format', 'xml'],
    ['diagnose', '--format', 'text', '--format', 'json'], ['diagnose', '--drive']]) {
    const result = invoke(...args);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Cú pháp/u);
  }
});
