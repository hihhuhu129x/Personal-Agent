import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { diagnosticFixtures } from './fixtures/desktop-v420.mjs';
import { parseVolumeResult } from '../core/windows-volume.mjs';

const bridge = fileURLToPath(new URL('../core/desktop-bridge.mjs', import.meta.url));
const gib = 1024 ** 3;
const { diagnose: system, processes: processData, checkup } = diagnosticFixtures;

test('AC02 GUI fixture JSON matches the reader fixture', async () => {
  const stored = JSON.parse(await readFile(new URL('./fixtures/desktop-v420.json', import.meta.url), 'utf8'));
  assert.deepEqual(stored.diagnose, system);
  assert.deepEqual(stored.processes, processData);
  assert.deepEqual(stored.checkup.scope, checkup.scope);
  assert.deepEqual(stored.checkup.measurements.system.cpu, cpuFrom(checkup));
  assert.deepEqual(stored.checkup.measurements.processes.topCpu, checkup.measurements.processes.topCpu);
  assert.deepEqual(stored.checkup.findings, checkup.findings);
});

function cpuFrom(report) { return report.measurements.system.cpu; }

function directRequest(operation, report) {
  const expected = ['pc', operation, '--format', 'json'];
  const preload = [
    "import child from 'node:child_process'; import fs from 'node:fs'; import fsp from 'node:fs/promises';",
    "import http from 'node:http'; import https from 'node:https'; import { syncBuiltinESMExports } from 'node:module';",
    'let calls = 0; const deny = () => { throw Error("unexpected side effect"); };',
    'child.execFile = () => {};',
    'child.execFile[Symbol.for("nodejs.util.promisify.custom")] = async (_node, args) => {',
    'if (++calls !== 1 || JSON.stringify(args.slice(1)) !== ' + JSON.stringify(JSON.stringify(expected)) + ') deny();',
    'return { stdout: Buffer.from(' + JSON.stringify(JSON.stringify(report)) + ') }; };',
    'child.spawn = deny; child.exec = deny; fs.writeFileSync = deny; fsp.writeFile = deny;',
    'http.request = http.get = https.request = https.get = deny; globalThis.fetch = deny;',
    'process.on("exit", () => { if (calls !== 1) process.exitCode = 91; }); syncBuiltinESMExports();'
  ].join('\n');
  const env = { ...process.env, NODE_OPTIONS: '--import=data:text/javascript;base64,' + Buffer.from(preload).toString('base64') };
  const result = spawnSync(process.execPath, [bridge], { input: JSON.stringify({ version: 1, operation }),
    env, encoding: 'utf8', timeout: 16000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message || 'bridge exited ' + result.status);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

test('AC02 direct operations keep fixed scope and reader data without model, disk scan or mutation', () => {
  for (const [operation, report] of Object.entries(diagnosticFixtures)) {
    const reply = directRequest(operation, report);
    assert.equal(reply.status, report.status);
    assert.deepEqual(reply.result, report);
  }
  assert.equal(system.cpu.utilizationPercent, 87);
  assert.equal(system.memory.totalBytes, 16 * gib);
  assert.equal(system.memory.availableBytes, 4 * gib);
  assert.equal(processData.topCpu[0].pid, 101);
  assert.equal(processData.topMemory[0].pid, 202);
  assert.deepEqual(checkup.scope, { folderRequested: false, appsRequested: false });
  assert.equal(checkup.measurements.disk.status, 'not-requested');
  assert.equal(checkup.measurements.folder.status, 'not-requested');
  assert.equal(checkup.measurements.apps.status, 'not-requested');
});

test('AC02 direct input has no conversational or scope fields', () => {
  for (const operation of Object.keys(diagnosticFixtures)) {
    for (const extra of [{ question: 'fake' }, { path: 'D:\\' }, { drive: 'D:' }, { localModel: true }]) {
      const reply = spawnSync(process.execPath, [bridge], { input: JSON.stringify({ version: 1, operation, ...extra }),
        encoding: 'utf8', timeout: 16000 });
      assert.equal(reply.status, 0);
      assert.deepEqual(JSON.parse(reply.stdout), { version: 1, status: 'rejected', code: 'invalid-request' });
    }
  }
});

test('AC04 direct diagnostics preserve verified partial sources and omit unreceived transport output', () => {
  const missingCpu = { ...system, status: 'partial', cpu: { status: 'unavailable', code: 'cpu-counters-unavailable' }, findings: [] };
  assert.deepEqual(directRequest('diagnose', missingCpu), { version: 1, status: 'partial', result: missingCpu });
  const timedOutProcesses = { ...checkup, status: 'partial', measurements: {
    ...checkup.measurements, processes: { status: 'unavailable', code: 'process-timeout' }
  }, findings: [], nextSteps: [] };
  const partial = directRequest('checkup', timedOutProcesses);
  assert.equal(partial.status, 'partial');
  assert.deepEqual(partial.result, timedOutProcesses);
  assert.match(partial.display, /process-timeout/u);
  for (const [fault, code] of [['timeout', 'core-timeout'], ['output', 'output-limit'], ['frame', 'core-unavailable']]) {
    const preload = [
      "import child from 'node:child_process'; import {syncBuiltinESMExports} from 'node:module';",
      "child.execFile=()=>{};child.execFile[Symbol.for('nodejs.util.promisify.custom')]=async()=>{",
      fault === 'timeout' ? "throw Object.assign(new Error('private'),{killed:true})"
        : fault === 'output' ? "throw Object.assign(new Error('private'),{code:'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'})"
          : 'return {stdout:Buffer.from([255])}',
      '};syncBuiltinESMExports();'
    ].join('');
    const env = { ...process.env, NODE_OPTIONS: '--import=data:text/javascript;base64,' + Buffer.from(preload).toString('base64') };
    const child = spawnSync(process.execPath, [bridge], { input: JSON.stringify({ version: 1, operation: 'diagnose' }),
      env, encoding: 'utf8', timeout: 16000 });
    assert.equal(child.status, 0, child.stderr || child.error?.message);
    assert.deepEqual(JSON.parse(child.stdout), { version: 1, status: 'failed', code });
  }
});

function scopedFiles(path, thresholdBytes, report) {
  const command = ['pc', 'large-files', path, '--format', 'json'];
  const preload = "import child from 'node:child_process'; import {syncBuiltinESMExports} from 'node:module';"
    + 'let count=0; child.execFile=()=>{};'
    + 'child.execFile[Symbol.for("nodejs.util.promisify.custom")]=async(_node,args)=>{'
    + 'if(++count!==1 || JSON.stringify(args.slice(1))!==' + JSON.stringify(JSON.stringify(command)) + ') process.exit(91);'
    + 'return {stdout:Buffer.from(' + JSON.stringify(JSON.stringify(report)) + ')}};'
    + 'process.on("exit",()=>{if(count!==1)process.exitCode=92});syncBuiltinESMExports();';
  const env = { ...process.env, NODE_OPTIONS: '--import=data:text/javascript;base64,' + Buffer.from(preload).toString('base64') };
  const input = { version: 1, operation: 'large-files', path, ...(thresholdBytes !== undefined && { thresholdBytes }) };
  const result = spawnSync(process.execPath, [bridge], { input: JSON.stringify(input), env, encoding: 'utf8', timeout: 16000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message || 'bridge exited ' + result.status);
  return JSON.parse(result.stdout);
}

const filesAt = directory => ({ schemaVersion: 1, kind: 'pc-large-files', status: 'partial',
  directory, drive: directory.slice(0, 2), interpretation: 'size-only',
  limits: { entries: 10000, depth: 6, scanMs: 2500, results: 20, relativePathBytes: 512 },
  coverage: { visitedEntries: 34, eligibleFiles: 25, skippedLinks: 2, skippedSensitive: 3,
    skippedOtherVolume: 1, skippedNames: 1, unreadable: 1 },
  limitations: ['scan-entry-limit'],
  files: [2000000001, 2000000000, 1999999999, ...Array.from({ length: 17 }, (_, i) => 900000000 - i)]
    .map((bytes, i) => ({ path: `file-${String(i).padStart(2, '0')}.bin`, bytes })) });

test('AC03 direct D/1 to C/1 to C/2 keeps scope and separates observed, displayed and verified counts', () => {
  for (const [directory, threshold, expected] of [['D:\\', 1e9, 3], ['C:\\', 1e9, 3], ['C:\\', 2e9, 1]]) {
    const reply = scopedFiles(directory, threshold, filesAt(directory));
    assert.equal(reply.status, 'partial');
    assert.equal(reply.result.directory, directory);
    assert.equal(reply.result.thresholdBytes, threshold);
    assert.equal(reply.result.displayedRows, expected);
    assert.equal(reply.result.observedFiles, 25);
    assert.equal(reply.result.verifiedAboveThreshold, expected);
    assert.equal(reply.result.files.length, expected);
    assert.ok(reply.result.files.every(file => file.bytes > threshold));
    assert.deepEqual(reply.result.limits, filesAt(directory).limits);
  }
  const legacy = scopedFiles('C:\\', undefined, filesAt('C:\\'));
  assert.equal(legacy.result.files.length, 20);
  assert.equal(legacy.result.displayedRows, 20);
  assert.equal(legacy.result.observedFiles, 25);
  assert.deepEqual(legacy.result.coverage, filesAt('C:\\').coverage);
});

test('AC03 direct file scan rejects bad threshold and mismatched reader scope before showing rows', () => {
  for (const thresholdBytes of [null, -1, 0.5, Number.MAX_SAFE_INTEGER, '1000000000']) {
    const input = JSON.stringify({ version: 1, operation: 'large-files', path: 'D:\\', thresholdBytes });
    const child = spawnSync(process.execPath, [bridge], { input, encoding: 'utf8', timeout: 16000 });
    assert.equal(child.status, 0);
    assert.deepEqual(JSON.parse(child.stdout), { version: 1, status: 'rejected', code: 'invalid-request' });
  }
  const report = filesAt('C:\\');
  assert.equal(scopedFiles('D:\\', 1e9, report).code, 'scope-mismatch');
  assert.equal(scopedFiles('D:\\', 1e9, { ...filesAt('D:\\'), limitations: ['scan-root-changed'] }).code, 'scope-mismatch');
  assert.equal(scopedFiles('D:\\', 1e9, { ...filesAt('D:\\'), files: [{ path: '../outside.bin', bytes: 2e9 }] }).code, 'scope-mismatch');
  assert.equal(scopedFiles('D:\\', 1e9, { ...filesAt('D:\\'), files: [{ path: 'C:/absolute.bin', bytes: 2e9 }] }).code, 'scope-mismatch');
  assert.equal(scopedFiles('D:\\', 1e9, { ...filesAt('D:\\'), files: [{ path: 'nested/./alias.bin', bytes: 2e9 }] }).code, 'scope-mismatch');
});

test('AC03 direct bridge closes unknown keys and nonfixed drive evidence', () => {
  for (const input of [
    { version: 1, operation: 'large-files', path: 'D:\\', thresholdBytes: 1e9, unexpected: true },
    { version: 1, operation: 'volume', drive: 'd:' },
    { version: 1, operation: 'volume', drive: 'D:\\' },
    { version: 1, operation: 'volume', drive: 'D:', thresholdBytes: 1e9 }
  ]) {
    const child = spawnSync(process.execPath, [bridge], { input: JSON.stringify(input), encoding: 'utf8', timeout: 16000 });
    assert.equal(child.status, 0);
    assert.deepEqual(JSON.parse(child.stdout), { version: 1, status: 'rejected', code: 'invalid-request' });
  }
  assert.equal(parseVolumeResult('4\n').code, 'network-drive');
  assert.equal(parseVolumeResult('2\n').code, 'removable-drive');
});

test('V421 rejects each malformed scan reader result at the desktop bridge', async t => {
  // Protocol adapter fixture. It does not simulate process.platform or claim to read a Windows volume.
  const root = 'C:\\';
  const threshold = 1e9;
  const accepted = report => ({ ...report, files: [report.files[0]] });
  const cases = {
    'visited below eligible': r => { r.coverage.visitedEntries = 24; return r; },
    'negative eligible': r => { r.coverage.eligibleFiles = -1; r.files = []; return r; },
    'wrong results limit': r => { r.limits.results = 21; return r; },
    'over twenty rows': r => { r.files.push({ path: 'overflow.bin', bytes: 1 }); return r; },
    'wrong scope': () => filesAt('D:\\'),
    'wrong threshold echo': r => ({ ...accepted(r), thresholdBytes: threshold + 1 }),
    'negative byte size': r => { r.files[0].bytes = -1; return r; },
    'fractional byte size': r => { r.files[0].bytes += 0.5; return r; },
    'out of range byte size': r => { r.files[0].bytes = Number.MAX_SAFE_INTEGER + 1; return r; },
    'untyped byte size': r => { r.files[0].bytes = '2000000001'; return r; },
    'echo cutoff violation': r => ({ ...accepted(r), thresholdBytes: threshold, files: [{ path: 'equal.bin', bytes: threshold }] }),
    'negative skipped counter': r => { r.coverage.skippedSensitive = -1; return r; }
  };
  assert.equal(scopedFiles(root, threshold, filesAt(root)).status, 'partial');
  for (const [name, mutate] of Object.entries(cases)) {
    await t.test(name, () => {
      assert.deepEqual(scopedFiles(root, threshold, mutate(filesAt(root))),
        { version: 1, status: 'failed', code: 'scope-mismatch' });
    });
  }
});
