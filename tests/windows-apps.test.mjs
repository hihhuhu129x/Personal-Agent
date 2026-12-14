import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { formatFileSize } from '../core/pc-cli.mjs';
import { normalizeAppQuery, parseAppInventory, readWindowsApps, reportApps } from '../core/windows-apps.mjs';

const source = (id, rows = [], changes = {}) => ({ id, status: 'ok', limited: false, skipped: 0, rows, ...changes });
const twoViews = (machine, user = []) => JSON.stringify([source('machine-32', machine), source('user-32', user)]);
const unsupported = { status: 'unavailable', code: 'invalid-apps-output' };

test('registry parser merges equal labels across views and preserves same-name versions and publishers', () => {
  const row = ['Ứng dụng Café', '1.0', 'Nhà xuất bản'];
  const data = [
    source('machine-64', [row, ['Ứng dụng Café', '2.0', row[2]], ['Ứng dụng Café', '1.0', 'Khác']]),
    source('machine-32'), source('user-64', [['ỨNG DỤNG CAFE\u0301', '1.0', row[2]]]), source('user-32', [row])
  ];
  const report = parseAppInventory(JSON.stringify(data));
  assert.equal(report.status, 'completed');
  assert.equal(report.apps.length, 3);
  const [merged] = report.apps.filter(app => app.sources.length > 1);
  assert.equal(merged.version, '1.0');
  assert.equal(merged.publisher, row[2]);
  assert.deepEqual(merged.sources, ['machine-64', 'user-64', 'user-32']);
  assert.deepEqual(parseAppInventory(JSON.stringify(data.toReversed())), report);
});

test('registry parser discloses denied and limited sources and omits unusable display data', () => {
  const data = [
    source('machine-32', [[null, null, null], ['Ordinary', null, 'C:\\Users\\private'],
      ['Bad\u202Ename', '2', null], ['App', 'license key: sample', null]], { limited: true, skipped: 2 }),
    source('user-32', [], { status: 'access-denied' })
  ];
  const report = parseAppInventory(JSON.stringify(data));
  assert.equal(report.status, 'partial');
  assert.equal(report.sources[0].omittedLabels, 2);
  assert.equal(report.sources[0].skipped, 2);
  assert.equal(report.sources[1].status, 'access-denied');
  assert.deepEqual(report.apps, [
    { name: 'App', version: null, publisher: null, sources: ['machine-32'] },
    { name: 'Ordinary', version: null, publisher: null, sources: ['machine-32'] }
  ]);
  const missing = [source('machine-32', [], { status: 'missing' }), source('user-32')];
  assert.equal(parseAppInventory(JSON.stringify(missing)).status, 'completed');
});

test('registry parser rejects malformed source or row shapes and enforces its input cap', () => {
  for (const data of [{}, [source('machine-32')], [source('machine-32'), source('machine-32')],
    [source('machine-64'), source('user-32')], [source('machine-32', [], { status: 'unknown' }), source('user-32')],
    [source('machine-32', [['app', 4, null]]), source('user-32')],
    [source('machine-32', Array(513).fill(['app', null, null])), source('user-32')]]) {
    assert.deepEqual(parseAppInventory(JSON.stringify(data)), unsupported);
  }
  assert.deepEqual(parseAppInventory('{partial'), unsupported);
  assert.equal(parseAppInventory(' '.repeat(2 * 1024 ** 2 + 1)).code, 'apps-output-limit');
});

test('host filters names literally, reports omitted matches, and separates runtime from registrations', async () => {
  const records = [
    ['Node.js', '18.0', 'Fixture'], ['Python 3.14.10 (64-bit)', null, 'Fixture'],
    ['Python 3.14.10 Add to Path (64-bit)', '1.2', 'Fixture'], ['Python Launcher', '5', 'Fixture'],
    ['GitHub Desktop', '1.2', 'Fixture'], ['Ollama version 0.3', '0.3', 'Fixture'], ['Café [dev]*', null, null],
    ...Array.from({ length: 45 }, (_, i) => ['Fixture ' + i, null, null])
  ];
  const read = async () => ({ childProcessesStarted: 1, ...parseAppInventory(twoViews(records)) });
  const report = await reportApps('  CAFE\u0301 [dev]* ', read);
  assert.equal(report.matched, 1);
  assert.equal(report.apps[0].name, 'Café [dev]*');
  assert.equal(report.development.agentRuntime.version, process.versions.node);
  assert.deepEqual(report.development.tools.map(tool => [tool.name, tool.status, tool.versionStatus, tool.registered]), [
    ['Node.js', 'registered', 'registry-declared', 1], ['Python', 'registered', 'unverified', 1],
    ['Git', 'not-observed', 'unverified', 0], ['Ollama', 'registered', 'registry-declared', 1]
  ]);
  assert.ok(report.development.tools.every(tool => tool.installation === 'unverified'));
  assert.equal(report.development.tools[0].evidence[0].version, '18.0');
  const capped = await reportApps('Fixture', read);
  assert.equal(capped.apps.length, 40);
  assert.equal(capped.matched, 45);
  assert.equal(capped.omitted, 5);
  assert.ok(capped.notCovered.includes('microsoft-store-packages'));
  assert.equal((await reportApps('[x]; echo ok', read)).matched, 0);
  for (const query of ['', '   ', 'Python\n', 'a\u202Eb', 'é'.repeat(65), undefined]) {
    assert.equal(normalizeAppQuery(query), null);
  }
  await assert.rejects(reportApps('\n', () => assert.fail('invalid query reached adapter')), TypeError);
});

test('system adapter uses fixed read-only arguments and classifies access, timeout and overflow', async () => {
  const system = { executable: 'fixture-system-exe', cwd: 'fixture-system-dir', env: { PSModulePath: '' } };
  let fixedScript;
  const adapter = (error, started = true) => () => readWindowsApps({
    locate: async () => system,
    run: (file, args, options, done) => {
      assert.equal(file, system.executable);
      assert.deepEqual(args.slice(0, -1), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command']);
      const script = args.at(-1);
      fixedScript ??= script;
      assert.equal(script, fixedScript);
      assert.doesNotMatch(script, /echo-unique|Win32_Product|UninstallString|InstallLocation|SetValue|OpenRemoteBaseKey/);
      assert.match(script, /OpenSubKey\('Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall', \$false\)/);
      assert.deepEqual([...script.matchAll(/Read-DisplayValue \$entry '(\w+)' /g)].map(match => match[1]),
        ['DisplayName', 'DisplayVersion', 'Publisher']);
      const { shell, timeout, maxBuffer, env } = options;
      assert.deepEqual({ shell, timeout, maxBuffer, env }, { shell: false, timeout: 6000, maxBuffer: 2097152, env: system.env });
      queueMicrotask(() => done(error, error ? 'private stdout' : twoViews([]), error ? 'private stderr' : ''));
      return started ? { pid: 1 } : {};
    }
  });
  assert.equal((await reportApps('echo-unique', adapter(null))).status, 'completed');
  for (const [error, code, started] of [[{ killed: true }, 'apps-timeout', true],
    [{ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true }, 'apps-output-limit', true],
    [{ code: 'EACCES' }, 'access-denied', false]]) {
    assert.deepEqual(await adapter(error, started)(), { status: 'unavailable', code, childProcessesStarted: Number(started) });
  }
  assert.deepEqual(await readWindowsApps({ locate: async () => ({ code: 'requires-windows' }),
    run: () => assert.fail('unavailable host started a process') }),
  { status: 'unavailable', code: 'requires-windows', childProcessesStarted: 0 });
});

test('apps CLI validates options before probing and reports unavailable hosts without payload leakage', () => {
  const cli = fileURLToPath(new URL('../core/cli.mjs', import.meta.url));
  const invoke = (...args) => spawnSync(process.execPath, [cli, 'pc', 'apps', ...args], {
    env: { ...process.env, SystemRoot: '\\\\invalid\\Windows' }, encoding: 'utf8', timeout: 8000
  });
  for (const args of [['--query'], ['--query', ''], ['--query', '--format'], ['--query', 'Python', '--query', 'Git'],
    ['--format', 'yaml'], ['--query', 'a'.repeat(129)], ['--format', 'json', '--format', 'text']]) {
    assert.equal(invoke(...args).status, 2);
  }
  const result = invoke('--query', 'x[];echo-sensitive', '--format', 'json');
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.kind, 'pc-apps');
  assert.equal(report.status, 'unavailable');
  assert.equal(report.diagnostics.childProcessesStarted, 0);
  assert.doesNotMatch(result.stdout, /echo-sensitive/);
  assert.match(invoke().stdout, /Kiểm kê phần mềm Windows/u);
});

test('large-file text sizes use binary units without rounding nonempty files to zero', () => {
  for (const [bytes, formatted] of [[0, '0 B'], [1, '1 B'], [1023, '1.023 B'],
    [1024, '1 KiB'], [1536, '1,5 KiB'], [1048576, '1 MiB'], [1073741824, '1 GiB']]) {
    assert.equal(formatFileSize(bytes), formatted);
  }
});
