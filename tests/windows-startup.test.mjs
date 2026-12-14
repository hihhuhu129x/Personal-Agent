import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseStartupInventory, readWindowsStartup, reportStartup } from '../core/windows-startup.mjs';

const sourceIds = ['user-run', 'user-once', 'machine-run', 'machine-once',
  'machine32-run', 'machine32-once', 'user-folder', 'machine-folder'];
const row = (name, group) => ({ name, group, type: 'registry' });
function sources() {
  const entries = {
    'user-run': [row('Ứng dụng A', 1), row('Private\u202eName', 9)],
    'user-once': [row('Lượt cập nhật', 1)],
    'machine-run': [row('Ứng dụng B', 1), row('Tiện ích', 2)],
    'user-folder': [{ name: 'Thư mục làm việc.lnk', type: 'shortcut', target: 'untrusted target' }]
  };
  return sourceIds.map(id => ({ id, status: 'ok', items: entries[id] ?? [], limited: false, skipped: 0 }));
}

test('startup inventory compares exact Run groups and keeps source and uncertainty without command data', () => {
  const input = sources();
  input.find(source => source.id === 'machine-folder').status = 'access-denied';
  const result = parseStartupInventory(JSON.stringify(input));
  assert.equal(result.status, 'partial');
  assert.equal(result.repeatedEntries, 2);
  assert.equal(result.runOnceEntries, 1);
  assert.equal(result.observed, 5);
  assert.deepEqual(result.entries.slice(0, 2).map(entry => entry.name), ['Ứng dụng A', 'Ứng dụng B']);
  assert.equal(result.entries.find(entry => entry.source === 'user-once').repeatedCommand, undefined);
  assert.equal(result.sources[0].skipped, 1);
  assert.doesNotMatch(JSON.stringify(result), /Untrusted target|PrivateName|"group"/iu);
  assert.equal(parseStartupInventory(JSON.stringify([...input.slice(0, -1), input[0]])).code, 'invalid-startup-output');
});

test('startup runs one fixed read-only probe, sanitizes failures and propagates cancellation', async () => {
  const locate = async () => ({ executable: 'PowerShell', cwd: 'fixed', env: {} });
  const run = (exe, args, options, done) => {
    assert.equal(exe, 'PowerShell');
    assert.equal(options.shell, false);
    assert.equal(options.timeout, 5000);
    assert.deepEqual(args.slice(0, 4), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
    const script = Buffer.from(args[4], 'base64').toString('utf16le');
    assert.match(script, /OpenSubKey\(\$prefix \+ \$leaf, \$false\)/u);
    assert.match(script, /DoNotExpandEnvironmentNames/u);
    assert.doesNotMatch(script, /SetValue|DeleteValue|CreateSubKey|Start-Process/u);
    setImmediate(() => done({ killed: true }, '', 'sensitive error'));
    return { pid: 101 };
  };
  const partial = await reportStartup({ read: options => readWindowsStartup({ ...options, locate, run }) });
  assert.equal(partial.code, 'startup-timeout');
  assert.equal(partial.diagnostics.childProcessesStarted, 1);
  assert.doesNotMatch(JSON.stringify(partial), /sensitive error/u);
  await assert.rejects(readWindowsStartup({ locate, signal: AbortSignal.abort(),
    run: () => assert.fail('must not spawn after cancel') }), { name: 'AbortError' });
});
