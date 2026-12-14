import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const bridge = fileURLToPath(new URL('../core/desktop-bridge.mjs', import.meta.url));

function invoke(input, preload = '') {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  if (preload) env.NODE_OPTIONS = '--import=data:text/javascript;base64,' + Buffer.from(preload).toString('base64');
  const child = spawnSync(process.execPath, [bridge], {
    input: Buffer.isBuffer(input) ? input : Buffer.from(input), env, encoding: 'utf8', timeout: 17000
  });
  assert.equal(child.status, 0, child.error?.message ?? child.stderr);
  assert.equal(child.stderr, '');
  assert.ok(Buffer.byteLength(child.stdout) <= 60 * 1024 + 2);
  const reply = JSON.parse(child.stdout);
  assert.equal(reply.version, 1);
  return reply;
}

const request = (operation, data, preload) => invoke(JSON.stringify({ version: 1, operation, ...data }), preload);
const reject = { version: 1, status: 'rejected', code: 'invalid-request' };
const offline = [
  "import http from 'node:http'; import { syncBuiltinESMExports } from 'node:module';",
  "http.get = http.request = () => process.exit(93); syncBuiltinESMExports();"
].join('\n');

test('desktop bridge rejects malformed, oversized and out-of-scope requests before dispatch', () => {
  for (const input of ['', '{}{}', 'null', '[]', Buffer.from([0xff])]) {
    assert.deepEqual(invoke(input, offline), reject);
  }
  assert.deepEqual(invoke(' '.repeat(4097), offline), { ...reject, code: 'frame-input-limit' });
  assert.deepEqual(request('ask', { question: 'a'.repeat(513) }, offline), {
    ...reject, code: 'ask-input-limit', result: { limit: 'question', bytes: 512 },
    display: 'Câu hỏi vượt 512 byte UTF-8. Hãy tách thành các câu ngắn rồi gửi lại.'
  });
  for (const [operation, data] of [
    ['ask', { question: '--backend ollama' }],
    ['ask', { question: 'xem RAM', backend: 'ollama' }],
    ['ask', { question: 'xem RAM\nxem CPU' }],
    ['apps', { args: ['--query', 'x'] }],
    ['status', { endpoint: 'https://example.invalid' }],
    ['backup', { path: '.' }],
    ['repository-execute', { executable: 'node' }],
    ['run', { argv: ['-v'] }],
    ['file-backup', { path: '\\\\example.invalid\\folder\\note.txt' }],
    ['repository-review', { path: 'D:\\foo\\..\\bar' }],
    ['folder-usage', { path: '\\\\example.invalid\\open' }],
    ['startup', { path: 'D:\\' }]
  ]) assert.deepEqual(request(operation, data, offline), reject);
});

test('desktop bridge provides daily reports with the same Vietnamese presentation as CLI', () => {
  const sources = ['user-run', 'user-once', 'machine-run', 'machine-once', 'user-folder', 'machine-folder'];
  const startup = { status: 'completed', kind: 'pc-startup', observed: 0, entries: [],
    sources: sources.map(id => ({ id, status: 'ok', entries: 0 })),
    diagnostics: { elapsedMs: 4, childProcessesStarted: 1, nodePeakRssBytes: 1024 } };
  const stub = simulateCore('return { stdout: Buffer.from(' + JSON.stringify(JSON.stringify(startup)) + ') };');
  assert.match(request('startup', {}, stub).display, /Ứng dụng khởi động Windows/u);
  const directory = { ...startup, kind: 'pc-folder-usage', code: 'directory-unavailable', status: 'unavailable' };
  const miss = simulateCore('return { stdout: Buffer.from(' + JSON.stringify(JSON.stringify(directory)) + ') };');
  assert.match(request('folder-usage', { path: path.resolve('folder') }, miss).display, /Hãy kiểm tra đường dẫn hoặc chọn lại thư mục đang tồn tại/u);
});

test('desktop bridge uses Vietnamese host routing and preserves refusal and clarification', () => {
  assert.equal(request('ask', { question: 'Tôi không muốn kiểm tra tình trạng máy tính' }, offline).status, 'rejected');
  assert.equal(request('ask', { question: 'Xem CPU rồi đo RAM' }, offline).status, 'clarify');
  assert.equal(request('ask', { question: 'Kiểm tra CPU và RAM' }, offline).result.cpu.status, 'ok');
});

test('ask dispatches exactly one file scan and filters strictly above the requested size', () => {
  const report = { kind: 'pc-large-files', status: 'partial', limits: { results: 20 }, limitations: ['scan-time-limit'],
    directory: 'D:\\', drive: 'D:', interpretation: 'size-only',
    coverage: { visitedEntries: 3, eligibleFiles: 3, skippedLinks: 0, skippedSensitive: 0, skippedOtherVolume: 0, skippedNames: 0, unreadable: 0 },
    files: [{ path: 'above.bin', bytes: 1e9 + 1 }, { path: 'equal.bin', bytes: 1e9 }, { path: 'below.bin', bytes: 2 }],
    diagnostics: { elapsedMs: 6, nodePeakRssBytes: 1024, childProcessesStarted: 1 } };
  const reply = request('ask', { question: 'Tìm các tệp lớn hơn 1 GB trong ổ D' },
    simulateWindowsScan(['pc', 'large-files', 'D:\\', '--format', 'json'], report));
  assert.equal(reply.status, 'partial');
  assert.equal(reply.result.thresholdBytes, 1e9);
  assert.deepEqual(reply.result.files, [report.files[0]]);
  assert.match(reply.display, /Chỉ hiện tệp lớn hơn .* byte/u);
  assert.match(reply.display, /Đã đạt thời hạn quét/u);
  assert.doesNotMatch(reply.display, /equal\.bin|below\.bin/u);
});

test('ask removes only the folder question tail and keeps missing cases without a byte count', () => {
  const path = 'D:\\PA-Test-NotFound-314';
  const report = { kind: 'pc-folder-usage', status: 'unavailable', code: 'directory-not-found',
    diagnostics: { elapsedMs: 5, nodePeakRssBytes: 1024, childProcessesStarted: 1 } };
  const reply = request('ask', { question: 'Thư mục ' + path + ' chiếm bao nhiêu dung lượng?' },
    simulateWindowsScan(['pc', 'folder-usage', path, '--format', 'json'], report));
  assert.equal(reply.code, 'directory-not-found');
  assert.match(reply.display, /Không tìm thấy thư mục/u);
  assert.equal(Object.hasOwn(reply.result, 'observedBytes'), false);
  assert.deepEqual(reply.followUp, { wait: 'folder' });
});

test('desktop bridge transports literal paths, preserves both blocked plans and leaves fixture untouched', async t => {
  const parent = process.platform === 'win32' ? process.env.PA_TEST_FIXTURE_ROOT ?? os.homedir() : os.tmpdir();
  const base = await mkdtemp(path.join(await realpath(parent), 'pa-desktop-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const repo = path.join(base, 'repo & literal');
  await mkdir(repo);
  await writeFile(path.join(repo, 'package.json'), '{"name":"desktop-fixture","scripts":{"test":"node pretend.mjs"}}');
  await writeFile(path.join(repo, 'README.md'), '# Test\n\nSynthetic repository for the bridge.\n');
  const review = request('repository-review', { path: repo }, offline);
  assert.equal(review.result.kind, 'repository-review');
  const plan = request('repository-plan', { path: repo }, offline);
  assert.equal(plan.status, 'blocked');
  assert.equal(plan.result.preview.execution, 'closed');
  const file = path.join(base, 'sample.txt');
  await writeFile(file, 'synthetic');
  const backup = request('file-backup', { path: file }, offline);
  assert.equal(backup.status, 'blocked');
  assert.equal(backup.result.execution, 'closed');
  assert.equal(await readFile(file, 'utf8'), 'synthetic');
  await assert.rejects(readFile(path.join(repo, 'pretend.mjs')), { code: 'ENOENT' });
});

function simulateCore(body) {
  return "import child from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module';"
    + "child.execFile = () => {}; child.execFile[Symbol.for('nodejs.util.promisify.custom')] = async (_node, args) => {"
    + body + "}; syncBuiltinESMExports();";
}

function simulateWindowsScan(args, report) {
  return "Object.defineProperty(process, 'platform', { value: 'win32' });" + simulateCore(
    "if (globalThis.mockScan || JSON.stringify(args.slice(1)) !== " + JSON.stringify(JSON.stringify(args)) + ") process.exit(94);"
    + "globalThis.mockScan = true; return { stdout: Buffer.from(" + JSON.stringify(JSON.stringify(report)) + ") };");
}

test('diagnostic buttons use one direct core command without a question or model', () => {
  for (const [operation, command] of [
    ['diagnose', ['pc', 'diagnose', '--format', 'json']],
    ['processes', ['pc', 'processes', '--format', 'json']],
    ['checkup', ['pc', 'checkup', '--format', 'json']]
  ]) {
    const report = operation === 'checkup'
      ? { schemaVersion: 1, status: 'completed', kind: 'pc-checkup', scope: {}, measurements: {},
        findings: [], observations: [] }
      : { schemaVersion: 1, status: 'completed', kind: 'fixture-' + operation };
    const preload = simulateCore(
      "if (globalThis.called || JSON.stringify(args.slice(1)) !== "
      + JSON.stringify(JSON.stringify(command))
      + ") process.exit(94); globalThis.called = true;"
      + "return { stdout: Buffer.from(" + JSON.stringify(JSON.stringify(report)) + ") };"
    );
    const reply = request(operation, {}, preload);
    assert.equal(reply.status, 'completed');
    assert.deepEqual(reply.result, report);
  }
});

test('desktop bridge returns fixed transport failures and fails closed on malformed previews', () => {
  assert.deepEqual(request('apps', {}, simulateCore("throw Object.assign(new Error('secret'), { killed: true });")),
    { version: 1, status: 'failed', code: 'core-timeout' });
  assert.deepEqual(request('apps', {}, simulateCore("throw Object.assign(new Error('secret'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });")),
    { version: 1, status: 'failed', code: 'output-limit' });
  assert.deepEqual(request('apps', {}, simulateCore("return { stdout: Buffer.from([255]) };")),
    { version: 1, status: 'failed', code: 'core-unavailable' });
  assert.deepEqual(request('file-backup', { path: path.resolve('trial.txt') },
    simulateCore("return { stdout: Buffer.from(JSON.stringify({ status: 'completed', execution: 'open' })) };")),
    { version: 1, status: 'blocked', code: 'invalid-preview' });
});
