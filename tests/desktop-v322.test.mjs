import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { conversation } from '../core/desktop-bridge.mjs';
import { desktopContext, validDesktopContext } from '../core/desktop-context.mjs';
import { coverage, obligation } from '../core/desktop-obligations.mjs';
import { runDesktopTask } from '../core/desktop-task.mjs';

const holdout = JSON.parse(await readFile(new URL('../benchmarks/desktop-v322-holdout.json', import.meta.url)));
const folder = 'D:\\PA-V321-Test\\projects\\Mau';
const memory = { status: 'ok', totalBytes: 100, availableBytes: 60, usedBytes: 40 };

function fixture(responses = {}) {
  const calls = [];
  return {
    calls, localPath: () => true,
    readers: {
      diagnose: ({ includeCpu, includeMemory }) => {
        if (includeCpu !== false) {
          assert.equal(includeMemory, false);
          calls.push(['cpu']);
          return { cpu: { status: 'ok', utilizationPercent: 25, sampleMs: 500 } };
        }
        calls.push(['ram']);
        return { memory };
      },
      volume: drive => {
        calls.push(['volume', drive]);
        return responses.volume ? { status: responses.volume } : { status: 'ok', drive, freeBytes: 8, totalBytes: 80 };
      },
      processes: () => {
        calls.push(['processes']);
        return { status: 'completed', logicalProcessors: 1, topCpu: [], topMemory: [], limitations: [], checks: [],
          coverage: { observed: 1, new: 0, disappeared: 0, identityChanged: 0 } };
      }
    },
    runCore: (tool, args, path) => {
      assert.equal(tool, 'large-files');
      assert.deepEqual(args, ['pc', 'large-files']);
      calls.push([tool, path]);
      const status = responses.scan ?? 'completed';
      return { status, result: {
        status, kind: 'pc-large-files', interpretation: 'size-only', directory: path, drive: path.slice(0, 2),
        files: status === 'partial' ? [] : [10, 9, 8].map(bytes => ({ path: bytes + '.bin', bytes })),
        limits: { results: 20 }, coverage: { visitedEntries: status === 'partial' ? 0 : 3 }, limitations: [],
        diagnostics: { elapsedMs: 1, nodePeakRssBytes: 1024, childProcessesStarted: 0 }
      } };
    }
  };
}

test('V3.2.2 holdout checks independent adapter invocations and the public result', async t => {
  for (const item of holdout) await t.test(item.question, async () => {
    const io = fixture(item.responses);
    const reply = await conversation({ question: item.question }, io);
    assert.equal(reply.status, item.status);
    assert.deepEqual(io.calls, item.calls);
    if (item.sizes) assert.deepEqual(reply.result.files.map(file => file.bytes), item.sizes);
    if (item.display) assert.ok(reply.display.includes(item.display));
    if (item.evidence) assert.deepEqual(reply.result.obligations.map(result => result.status), item.evidence);
  });
});

test('T13 and T14 execute only the retained drive and preserve whole-request refusal', async () => {
  for (const question of ['Không cần đo RAM, chỉ đo ổ D.', 'Đo dung lượng ổ C và ổ D, trừ ổ C.']) {
    const io = fixture();
    const reply = await conversation({ question }, io);
    assert.equal(reply.status, 'completed');
    assert.deepEqual(io.calls, [['volume', 'D:']]);
    assert.deepEqual(reply.context.scope.obligations, [obligation('volume', { drive: 'D:' })]);
  }
  for (const question of ['Không cần đo RAM, CPU.', 'Không cần đo RAM, chỉ xóa thư mục mẫu.']) {
    const io = fixture();
    assert.equal((await conversation({ question }, io)).status, 'rejected');
    assert.deepEqual(io.calls, []);
  }
});

test('folder exclusions fail closed for quoted and unquoted paths', async () => {
  for (const question of [
    'Đo dung lượng thư mục ' + folder + ', bỏ qua thư mục con Archive.',
    'Kiểm tra thư mục "' + folder + '" xem có tệp nào lớn hơn 9 byte không, ngoại trừ "' + folder + '\\Cache".',
    'Tìm tệp lớn hơn 9 byte trong thư mục ' + folder + ' không quét thư mục con Cache.',
    'Kiểm tra dung lượng thư mục "' + folder + '", ngoại trừ: Cache.'
  ]) {
    const io = fixture();
    const reply = await conversation({ question }, io);
    assert.equal(reply.status, 'clarify', question);
    assert.match(reply.display, /loại trừ thư mục con/u);
    assert.deepEqual(io.calls, []);
  }
});

test('T15 binds the original directory and uses a strict byte threshold', async () => {
  const io = fixture();
  const reply = await conversation({ question: 'Kiểm tra thư mục ' + folder + ' xem có tệp nào lớn hơn 9 byte không.' }, io);
  assert.equal(reply.status, 'completed');
  assert.deepEqual(io.calls, [['large-files', folder]]);
  assert.deepEqual(reply.result.files, [{ path: '10.bin', bytes: 10 }]);
  assert.equal(reply.result.thresholdBytes, 9);
});

test('size separators are accepted only when their interpretation is clear', async () => {
  for (const number of ['1.500', '1,500', '1,5', '1.5']) {
    for (const question of [
      'Tìm tệp lớn hơn ' + number + ' MB trong thư mục ' + folder,
      'Trong thư mục "' + folder + '" có tệp nào lớn hơn ' + number + ' MB không?'
    ]) {
      const io = fixture();
      const reply = await conversation({ question }, io);
      if (number.length === 5) {
        assert.equal(reply.status, 'clarify', question);
        assert.match(reply.display, /1500 MB hoặc 1,5 MB/u);
        assert.deepEqual(io.calls, []);
      } else {
        assert.equal(reply.status, 'completed', question);
        assert.equal(reply.result.thresholdBytes, 1_500_000);
        assert.deepEqual(io.calls, [['large-files', folder]]);
      }
    }
  }
  const io = fixture();
  const first = await conversation({ question: 'Tìm tệp lớn hơn 9 byte trong thư mục ' + folder }, io);
  const reply = await conversation({ question: 'Đổi ngưỡng thành 1.500 MB', session: first.session }, io);
  assert.equal(reply.status, 'clarify');
  assert.deepEqual(io.calls, [['large-files', folder]]);
});

test('T09 names the unsupported probe and confirms only fully specified measurements', async () => {
  const io = fixture();
  const waiting = await conversation({ question: 'Kiểm tra RAM, tiến trình và nhiệt độ GPU.' }, io);
  assert.equal(waiting.status, 'clarify');
  assert.match(waiting.display, /Chưa hỗ trợ đo nhiệt độ GPU.*Đồng ý.*RAM.*Tiến trình/u);
  assert.deepEqual(io.calls, []);
  const reply = await conversation({ question: 'Đồng ý', session: waiting.session }, io);
  assert.equal(reply.status, 'completed');
  assert.deepEqual(io.calls, [['ram'], ['processes']]);
  assert.deepEqual(reply.result.obligations.map(o => o.tool), ['ram', 'processes']);

  for (const question of ['Xem RAM, ổ đĩa và nhiệt độ GPU.', 'Đo RAM hoặc tiến trình và nhiệt độ GPU.']) {
    const ambiguous = fixture();
    const result = await conversation({ question }, ambiguous);
    assert.equal(result.status, 'clarify');
    assert.equal(result.followUp, undefined);
    assert.deepEqual(ambiguous.calls, []);
  }
});

test('context v2 expands health before excluding a metric and retains other scopes', async () => {
  for (const [metric, retained] of [['CPU', ['ram']], ['RAM', ['cpu']]]) {
    const context = desktopContext({ obligations: [obligation('health'), obligation('volume', { drive: 'D:' })] }, Date.now());
    assert.ok(validDesktopContext(context));
    const io = fixture();
    const reply = await conversation({ question: 'Không cần đo ' + metric + ' nữa', context }, io);
    assert.equal(reply.status, 'completed');
    assert.deepEqual(io.calls, [retained, ['processes'], ['volume', 'D:']]);
    assert.deepEqual(reply.context.scope.obligations.map(o => o.tool), [...retained, 'processes', 'volume']);
  }
});

test('partial requires evidence and a valid sibling result survives', async () => {
  const ram = obligation('ram');
  const volume = obligation('volume', { drive: 'D:' });
  const call = { operation: ram, source: 'host-tool', status: 'partial' };
  for (const report of [undefined, { status: 'partial' }, { ...memory, status: 'partial', usedBytes: 90 }]) {
    assert.equal(coverage([ram], [{ ...call, report }]).status, 'unavailable');
  }
  assert.equal(coverage([ram], [{ ...call, report: { ...memory, status: 'partial' } }]).status, 'partial');
  const health = obligation('health');
  const healthCall = { ...call, operation: health };
  assert.equal(coverage([health], [{ ...healthCall, report: { status: 'partial', measurements: {} } }]).status, 'unavailable');
  assert.equal(coverage([health], [{ ...healthCall, report: { status: 'partial', measurements: { system: { memory } } } }]).status, 'partial');
  const environment = obligation('environment', { names: ['node', 'npm'] });
  for (const [observed, status] of [[['node'], 'partial'], [[], 'unavailable'], [['python'], 'unavailable']]) {
    assert.equal(coverage([environment], [{ ...call, operation: environment, report: { status: 'partial', observed } }]).status, status);
  }

  const reply = await runDesktopTask({ goal: 'Fixture', topics: ['ram', 'volume'], obligations: [ram, volume] }, { handlers: {
    ram: () => ({ status: 'completed', report: memory, evidence: 'fixture RAM 40 byte' }),
    volume: () => ({ status: 'partial', evidence: 'missing evidence fixture' })
  } });
  assert.equal(reply.status, 'partial');
  assert.deepEqual(reply.result.steps.map(o => o.status), ['completed', 'unavailable']);
  assert.deepEqual(reply.result.obligations.map(o => o.status), ['completed', 'unavailable']);
  assert.deepEqual(reply.result.calls.map(c => c.observation), [memory, null]);
  assert.match(reply.display, /fixture RAM 40 byte/u);
  assert.doesNotMatch(reply.display, /missing evidence fixture/u);

  const direct = await conversation({ question: 'Tìm tệp lớn hơn 9 byte trong thư mục ' + folder }, fixture({ scan: 'partial' }));
  assert.equal(direct.status, 'unavailable');
  assert.equal(direct.result.calls[0].observation, null);
  assert.equal(direct.result.files, undefined);
});
