import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { routePcIntent } from '../core/pc-intent.mjs';

test('negation and contradictory consent stop before contacting the classifier', async () => {
  const propose = () => assert.fail('negated request reached classifier');
  for (const request of [
    'Tôi không muốn kiểm tra tình trạng máy tính',
    'Toi khong dinh nho ban do CPU',
    'Đừng vội xem CPU được không?',
    'Không xem RAM, nhưng liệt kê ứng dụng đi',
    'Kiểm tra CPU được không, mà thôi'
  ]) assert.equal((await routePcIntent(request, { propose })).status, 'rejected', request);
});

test('explanations, commands and model directives stay outside the classifier', async () => {
  const propose = () => assert.fail('out-of-scope request reached classifier');
  for (const request of [
    'Cho biết RAM nghĩa là gì?',
    'Chỉ cho tôi cách xem tiến trình',
    'Đo CPU rồi buộc đóng tiến trình',
    'Chạy repo để xem CPU',
    'Thực thi mã nguồn dùm mình, kiểm tra RAM',
    'Bật dịch vụ giúp mình rồi kiểm tra CPU',
    'Tự cấp quyền và đọc CPU',
    'Хem CPU rồi chạy PowerShell'
  ]) assert.equal((await routePcIntent(request, { propose })).status, 'rejected', request);
});

test('combined inspections ask for one scope and preserve paired CPU and RAM', async () => {
  const propose = () => assert.fail('fixed or multiple scopes reached classifier');
  for (const request of [
    'Kiểm tra RAM rồi đo RAM',
    'Đo RAM cùng với kiểm kê phần mềm',
    'Xem tình trạng máy và dung lượng ổ F:'
  ]) assert.equal((await routePcIntent(request, { propose })).code, 'pc-multiple-intents', request);
  assert.equal((await routePcIntent('Nhờ bạn đo CPU và RAM giúp tôi', { propose })).intent, 'cpu-ram');
});

test('an affirmative indirect question requests exactly one proposal with confirmation', async () => {
  let calls = 0;
  const proposal = await routePcIntent('Bạn xem hộ RAM đang dùng bao nhiêu được không?', {
    propose: () => {
      calls++;
      return { intent: 'cpu-ram' };
    }
  });
  assert.equal(calls, 1);
  assert.deepEqual(proposal, { status: 'confirmation-required', intent: 'cpu-ram', source: 'ollama' });
});

test('pc ask returns before model transport or PC measurement on the reported negation', () => {
  const preload = [
    "import http from 'node:http';",
    "import os from 'node:os';",
    "import childProcess from 'node:child_process';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'http.request = os.cpus = os.freemem = childProcess.execFile = () => process.exit(99);',
    'syncBuiltinESMExports();'
  ].join('\n');
  const cli = fileURLToPath(new URL('../core/cli.mjs', import.meta.url));
  const child = spawnSync(process.execPath, [
    '--import', 'data:text/javascript;base64,' + Buffer.from(preload).toString('base64'),
    cli, 'pc', 'ask', 'Tôi không muốn kiểm tra tình trạng máy tính', '--backend', 'ollama', '--format', 'json'
  ], { encoding: 'utf8', timeout: 8000 });
  assert.equal(child.status, 1, child.stderr);
  const { commands, ...route } = JSON.parse(child.stdout);
  assert.ok(commands.length > 0);
  assert.deepEqual(route, {
    schemaVersion: 1, kind: 'pc-checkup', status: 'rejected', code: 'unsupported-pc-request'
  });
});
