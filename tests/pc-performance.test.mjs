import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { reportFolderUsage, reportLargeFiles } from '../core/pc-large-files.mjs';
import { measureWindowsProcesses, parseProcessSamples } from '../core/windows-processes.mjs';

const row = (pid, start, cpu, timestamp, ws = '4000', privateWs = '2000') =>
  [pid, 'fixture#' + pid, start, cpu, timestamp, ws, privateWs];

test('process CPU uses counter deltas and matching PID identity, and RAM keeps private resident bytes separate', () => {
  const first = '134404394752374861';
  const second = String(BigInt(first) + 10000000n);
  const result = parseProcessSamples(JSON.stringify([
    [row(1, '10', '90000000', first), row(2, '20', '90000000', first), row(3, '30', '90000000', first)],
    [row(1, '10', '95000000', second), row(2, '21', '30000000', second, '9000', '1000'), row(4, '40', '15000000', second)]
  ]), 4);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.topCpu, [{ pid: 1, name: 'fixture#1', sampleMs: 1000, cpuPercent: 12.5 }]);
  assert.deepEqual(result.topMemory[0], { pid: 2, name: 'fixture#2', workingSetBytes: 9000, privateWorkingSetBytes: 1000 });
  assert.deepEqual(result.coverage, { observed: 3, new: 1, disappeared: 1, identityChanged: 1, invalidCounters: 0, sampleLimited: false });
  assert.deepEqual(result.checks.map(({ pid }) => pid), [1, 2]);
});

test('invalid counter rows, topology and malformed process output fail closed with bounded rankings', () => {
  const before = Array.from({ length: 15 }, (_, i) => row(i + 1, '10', '10', '10000000'));
  const after = before.map(item => row(item[0], '10', '1000010', '20000000'));
  after[0][3] = '9';
  after[1][6] = '4001';
  after[2][4] = '10000000';
  const result = parseProcessSamples(JSON.stringify([before, after]), 1);
  assert.equal(result.status, 'partial');
  assert.equal(result.coverage.invalidCounters, 3);
  assert.equal(result.topCpu.length, 10);
  assert.equal(result.topMemory.length, 10);
  assert.deepEqual(result.topCpu.map(item => item.pid), [4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  assert.equal(parseProcessSamples(JSON.stringify([before, after]), 0).code, 'cpu-count-unavailable');
  assert.equal(parseProcessSamples('[[],[],[]]', 1).code, 'invalid-process-output');
  assert.equal(parseProcessSamples('[[],[]]', 1).code, 'process-sample-unavailable');
  const capped = Array.from({ length: 1025 }, (_, i) => row(i + 1, '10', '10', '10000000'));
  const limited = parseProcessSamples(JSON.stringify([capped, capped.map(item => row(item[0], '10', '15', '20000000'))]), 1);
  assert.ok(limited.limitations.includes('process-sample-limit'));
  assert.equal(limited.coverage.observed, 1024);
});

test('process adapter uses a fixed query and reports timeout and buffer overflow without the raw payload', async () => {
  const location = { executable: 'fixture-system-exe', cwd: 'fixture-system-dir', env: { PSModulePath: '' } };
  for (const [error, expected] of [[{ killed: true }, 'process-timeout'],
    [{ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true }, 'process-output-limit'],
    [{ code: 'EACCES' }, 'access-denied']]) {
    const result = await measureWindowsProcesses({
      locate: async () => location, cpuCount: () => 12,
      run: (file, args, options, done) => {
        assert.equal(file, location.executable);
        assert.deepEqual(args.slice(0, -1), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command']);
        assert.doesNotMatch(args.at(-1), /CommandLine|UserName|Environment|Credential|Start-Process/i);
        assert.equal(options.shell, false);
        assert.equal(options.timeout, 10000);
        assert.equal(options.maxBuffer, 512 * 1024);
        queueMicrotask(() => done(error, 'raw stdout', 'raw stderr'));
        return error.code === 'EACCES' ? {} : { pid: 100 };
      }
    });
    assert.deepEqual(result, { status: 'unavailable', code: expected, childProcessesStarted: Number(error.code !== 'EACCES') });
  }
});

const fixed = { platform: 'win32', probeDrive: async () => ({ status: 'ok', driveType: 'fixed', childProcessesStarted: 1 }) };
const limits = { entries: 100, depth: 6, scanMs: 5000, results: 20, relativePathBytes: 512 };

async function directories(t) {
  const base = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'pa-v15-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'scope');
  const outside = path.join(base, 'sibling');
  await fs.mkdir(root);
  await fs.mkdir(outside);
  return { root, outside };
}

test('folder usage ranks nested totals and classifies from metadata without claiming unknown files', async t => {
  const { root, outside } = await directories(t);
  for (const dir of ['bundle', 'bundle/Pictures', 'bundle/.cache']) await fs.mkdir(path.join(root, dir));
  for (const [file, size] of Object.entries({
    'bundle/setup.msi': 150, 'bundle/Pictures/ảnh.jpg': 120, 'bundle/.cache/entry.bin': 30,
    'local.gguf': 200, 'main.mjs': 80, 'opaque.exe': 20, '.env': 500
  })) await fs.writeFile(path.join(root, file), Buffer.alloc(size));
  await fs.writeFile(path.join(outside, 'external.bin'), Buffer.alloc(9000));
  await fs.link(path.join(outside, 'external.bin'), path.join(root, 'hard.bin'));
  await fs.symlink(outside, path.join(root, 'junction'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = await reportFolderUsage(root, fixed);
  assert.equal(result.status, 'completed');
  assert.equal(result.observedBytes, 600);
  assert.deepEqual(result.directories, [
    { path: 'bundle', bytes: 300 }, { path: 'bundle/Pictures', bytes: 120 }, { path: 'bundle/.cache', bytes: 30 }
  ]);
  assert.deepEqual(result.files.map(({ category }) => category), ['ai-model', 'installer', 'personal-data', 'source', 'cache', 'unknown']);
  assert.equal(result.categories.reduce((total, row) => total + row.bytes, 0), 600);
  assert.equal(result.coverage.skippedLinks, 2);
  assert.equal(result.coverage.skippedSensitive, 1);
  assert.equal((await fs.stat(path.join(outside, 'external.bin'))).size, 9000);
});

test('folder usage returns observed bytes for a depth limit and closes a directory on abort', async t => {
  const { root } = await directories(t);
  await fs.mkdir(path.join(root, 'nested'));
  await fs.writeFile(path.join(root, 'top.pdf'), 'abc');
  await fs.writeFile(path.join(root, 'nested', 'unseen.bin'), '12345');
  const partial = await reportFolderUsage(root, { ...fixed, limits: { ...limits, directories: 12, depth: 0 } });
  assert.equal(partial.status, 'partial');
  assert.equal(partial.observedBytes, 3);
  assert.equal(partial.files[0].category, 'unknown');
  assert.deepEqual(partial.limitations, ['scan-depth-limit']);
  const controller = new AbortController();
  let closed = false;
  const io = { lstat: fs.lstat, async opendir(dir, flags) {
    const handle = await fs.opendir(dir, flags);
    controller.abort();
    return { async close() { await handle.close(); closed = true; } };
  } };
  await assert.rejects(reportFolderUsage(root, { ...fixed, signal: controller.signal, io }), { name: 'AbortError' });
  assert.equal(closed, true);
});

test('large-files ranks metadata locally, excludes links, junctions and sensitive paths, and caps results', async t => {
  const { root, outside } = await directories(t);
  await fs.writeFile(path.join(outside, 'canary.bin'), Buffer.alloc(8192));
  await fs.link(path.join(outside, 'canary.bin'), path.join(root, 'hard.bin'));
  await fs.symlink(outside, path.join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  await fs.writeFile(path.join(root, '.env'), Buffer.alloc(2048));
  await fs.mkdir(path.join(root, 'nested'));
  for (let i = 0; i < 24; i++) await fs.writeFile(path.join(root, 'nested', 'fixture-' + i + '.bin'), Buffer.alloc(i + 1));
  const io = {};
  for (const operation of ['opendir', 'lstat']) {
    io[operation] = (file, ...args) => {
      assert.doesNotMatch(file, /canary|[\\/]alias|\.env/);
      assert.ok(file === root || file.startsWith(root + path.sep));
      return fs[operation](file, ...args);
    };
  }
  const report = await reportLargeFiles(root, { ...fixed, io, limits });
  assert.equal(report.status, 'completed');
  assert.equal(report.files.length, 20);
  assert.deepEqual(report.files[0], { path: 'nested/fixture-23.bin', bytes: 24 });
  assert.equal(report.coverage.eligibleFiles, 24);
  assert.equal(report.coverage.skippedLinks, 2);
  assert.equal(report.coverage.skippedSensitive, 1);
  assert.equal(report.diagnostics.childProcessesStarted, 1);
  assert.equal((await reportLargeFiles(path.join(root, 'alias'), fixed)).code, 'directory-unavailable');
});

test('Windows native capacity scan reports capped coverage without naming excluded entries', { skip: process.platform !== 'win32' }, async t => {
  const { root, outside } = await directories(t);
  await fs.mkdir(path.join(root, 'normal'));
  await fs.mkdir(path.join(root, '.excluded-fixture'));
  await fs.writeFile(path.join(root, '.excluded-fixture', 'excluded-child.bin'), 'hidden');
  await fs.writeFile(path.join(root, '.env-fixture'), 'synthetic');
  await fs.writeFile(path.join(outside, 'hard-source.bin'), 'outside');
  await fs.link(path.join(outside, 'hard-source.bin'), path.join(root, 'hard-link.bin'));
  await fs.symlink(outside, path.join(root, 'other-directory'), 'junction');
  for (let i = 1; i <= 23; i++) await fs.writeFile(path.join(root, 'normal', 'sample-' + i + '.bin'), Buffer.alloc(i));
  const bridge = fileURLToPath(new URL('../core/desktop-bridge.mjs', import.meta.url));
  const scan = operation => {
    const child = spawnSync(process.execPath, [bridge], { input: JSON.stringify({ version: 1, operation, path: root }),
      encoding: 'utf8', timeout: 16000 });
    assert.equal(child.status, 0, child.stderr || child.error?.message);
    const packet = JSON.parse(child.stdout);
    assert.equal(packet.status, 'completed', child.stdout);
    return packet;
  };
  for (const operation of ['large-files', 'folder-usage']) {
    const reply = scan(operation);
    assert.deepEqual(reply.result.coverage, { visitedEntries: 28, eligibleFiles: 23, skippedLinks: 2, skippedSensitive: 2,
      skippedOtherVolume: 0, skippedNames: 0, unreadable: 0 });
    assert.equal(reply.result.displayedRows, 20);
    assert.equal(reply.result.observedFiles, 23);
    assert.equal(reply.result.files[0].bytes, 23);
    assert.doesNotMatch(JSON.stringify(reply), /excluded-fixture|excluded-child|\.env-fixture|hard-link|hard-source|other-directory/u);
  }
});

test('UNC, mapped network and sensitive roots are rejected before touching scan metadata', async t => {
  const { root } = await directories(t);
  const never = () => assert.fail('must not touch scan metadata');
  const options = { ...fixed, io: { lstat: never, opendir: never }, resolveDirectory: never };
  for (const value of ['\\\\server\\share', 'https://example.invalid', 'D:relative', '\\\\?\\C:\\Windows']) {
    assert.equal((await reportLargeFiles(value, { ...options, probeDrive: never })).code, 'invalid-local-directory');
  }
  assert.equal((await reportLargeFiles(path.join(root, 'credentials'), { ...options, probeDrive: never })).code,
    'sensitive-directory');
  const mapped = await reportLargeFiles(root, { ...options,
    probeDrive: async () => ({ status: 'unavailable', code: 'network-drive', childProcessesStarted: 1 }) });
  assert.equal(mapped.code, 'network-drive');
});

test('folder usage distinguishes an absent folder from a denied folder without returning a size', async t => {
  const { root } = await directories(t);
  const absent = await reportFolderUsage(path.join(root, 'absent'), fixed);
  assert.equal(absent.code, 'directory-not-found');
  const denied = await reportFolderUsage(root, { ...fixed, resolveDirectory: async () => {
    throw Object.assign(new Error('fixture permission denied'), { code: 'EACCES' });
  } });
  assert.equal(denied.code, 'access-denied');
  for (const report of [absent, denied]) {
    assert.equal(report.status, 'unavailable');
    assert.equal(Object.hasOwn(report, 'observedBytes'), false);
  }
});

test('large-files discloses unreadable directories and closes handles at entry, depth and time limits', async t => {
  const { root } = await directories(t);
  await fs.mkdir(path.join(root, 'nested'));
  await fs.writeFile(path.join(root, 'nested', 'one.bin'), '1');
  await fs.writeFile(path.join(root, 'two.bin'), '22');
  let closed = 0;
  const io = { lstat: fs.lstat, opendir: async (dir, opts) => {
    if (dir !== root) throw Object.assign(new Error('private details'), { code: 'EACCES' });
    const handle = await fs.opendir(dir, opts);
    return { read: () => handle.read(), close: async () => { closed++; await handle.close(); } };
  } };
  const run = (overrides, now) => reportLargeFiles(root, { ...fixed, io, limits: { ...limits, ...overrides }, now });
  const denied = await run({});
  assert.equal(denied.status, 'partial');
  assert.deepEqual(denied.limitations, ['scan-unreadable']);
  assert.equal(denied.coverage.unreadable, 1);
  assert.doesNotMatch(JSON.stringify(denied), /private details/);
  assert.ok((await run({ entries: 1 })).limitations.includes('scan-entry-limit'));
  assert.deepEqual((await run({ depth: 0 })).limitations, ['scan-depth-limit']);
  let tick = 0;
  assert.ok((await run({ scanMs: 4 }, () => tick++)).limitations.includes('scan-time-limit'));
  assert.equal(closed, 4);
});

test('performance CLI validates syntax and emits local JSON and Vietnamese text for an unavailable directory', () => {
  const cli = fileURLToPath(new URL('../core/cli.mjs', import.meta.url));
  const invoke = (...args) => spawnSync(process.execPath, [cli, 'pc', ...args], { encoding: 'utf8', timeout: 10000 });
  for (const args of [['processes', '--drive', 'C:'], ['large-files'], ['large-files', 'test', '--format', 'xml']]) {
    assert.equal(invoke(...args).status, 2);
  }
  const result = invoke('large-files', '\\\\server\\share', '--format', 'json');
  assert.equal(result.status, 1);
  const json = JSON.parse(result.stdout);
  assert.equal(json.code, 'invalid-local-directory');
  assert.equal(json.diagnostics.childProcessesStarted, 0);
  assert.match(invoke('large-files', '\\\\server\\share').stdout, /Hãy chọn một thư mục/);
});
