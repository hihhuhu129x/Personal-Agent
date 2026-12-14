import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const [argument, set = 'holdout'] = process.argv.slice(2);
if (!argument || !['development', 'holdout', 'final-holdout', 'seed'].includes(set)) {
  throw new Error('Usage: node benchmarks\\stability-v311.mjs <isolated-trusted-release-copy> [seed|development|holdout|final-holdout]');
}

const root = path.resolve(argument);
const { version } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
if (!['3.1.0', '3.1.1'].includes(version)) throw new Error('Expected a V3.1 release copy.');
const fixture = path.join(root, 'projects', 'stability-fixture');

async function seed() {
  const knowledge = path.join(root, 'memory', 'knowledge');
  const documents = path.join(root, 'memory', 'documents');
  await mkdir(knowledge, { recursive: true });
  const records = [
    ['LamThạch', 'Đối chiếu bản ghi phiên chiều trước khi đo lại.'],
    ['CPU LamNgọc', 'Đo lại lúc máy chậm rồi đối chiếu số liệu.'],
    ['Sông Nguyệt', 'Mở bản phác thảo mặt bằng trước cuộc họp.'],
    ['Lịch Cánh Diều', 'Hẹn sửa chiếc diều vào thứ bảy.'],
    ['Phiên bản npm', 'Ghi lại phiên bản của npm dùng trong buổi thử.']
  ].map(([title, text], index) => ({ id: '10000000-0000-4000-8000-00000000000' + index,
    scope: 'personal', title, text, source: 'fixture/stability', verification: 'unverified', expiresAt: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', kind: 'user-note', category: 'work' }));
  await writeFile(path.join(knowledge, 'records.json'), JSON.stringify({ schemaVersion: 1, records }), { flag: 'wx' });
  await mkdir(documents, { recursive: true });
  await writeFile(path.join(documents, 'unrelated.md'), '# Dự án thử khác\n\nDự án dùng Node.js, nhật ký npm và phép đo ổ đĩa.\n', { flag: 'wx' });
  for (const [folder, file] of [['literal!', 'giu-nguyen.txt'], ['literal', 'nham-lan.txt']]) {
    const directory = path.join(fixture, folder);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, file), 'Synthetic storage fixture.\n', { flag: 'wx' });
  }
}

function toolsUsed(reply) {
  if (reply.result?.steps) return reply.result.steps.filter(step => !['pending', 'not-run'].includes(step.status))
    .map(step => step.id);
  if (!reply.result) return [];
  if (reply.result.volume) return ['volume'];
  if (reply.result.cpu && reply.result.memory) return ['cpu', 'ram'];
  if (reply.result.kind === 'pc-folder-usage') return ['folder'];
  if (reply.result.kind === 'pc-startup') return ['startup'];
  if (reply.result.kind === 'pc-processes') return [reply.result.matched === undefined ? 'processes' : 'process-memory'];
  if (reply.result.processName) return ['process-memory'];
  if (reply.result.kind === 'pc-checkup') return ['health'];
  return ['other'];
}

if (set === 'seed') {
  await seed();
} else {
  const cases = JSON.parse(await readFile(new URL('./stability-v311-' + set + '.json', import.meta.url), 'utf8'));
  const paths = { desktop: path.join(root, 'desktop'), missing: path.join(fixture, 'missing'), literal: path.join(fixture, 'literal!') };
  const instrumentation = 'data:text/javascript,' + encodeURIComponent(
    "process.on('exit', () => console.error(process.resourceUsage().maxRSS));");
  const rows = [];
  for (const scenario of cases) {
    let followUp;
    const start = performance.now();
    const turns = scenario.turns.map(turn => {
      const question = turn.ask.replace(/\{(\w+)\}/gu, (_, key) => paths[key]);
      const child = spawnSync(process.execPath, ['--import=' + instrumentation, path.join(root, 'core', 'desktop-bridge.mjs')],
        { cwd: root, input: JSON.stringify({ version: 1, operation: 'ask', question, ...(followUp && { followUp }) }),
          encoding: 'utf8', windowsHide: true, timeout: 62000, maxBuffer: 64 * 1024 });
      if (child.status !== 0) throw new Error('Bridge failed in ' + scenario.id);
      const reply = JSON.parse(child.stdout);
      followUp = reply.followUp;
      const display = reply.display ?? '';
      const actualTools = toolsUsed(reply);
      const extra = actualTools.filter(tool => !turn.tools.includes(tool));
      const missing = turn.tools.filter(tool => !actualTools.includes(tool));
      return { status: reply.status, expectedStatus: turn.status, actualTools, extra, missing, expectedTools: turn.tools,
        matched: reply.status === turn.status && turn.required.every(marker => display.includes(marker))
          && !(turn.forbidden ?? []).some(marker => display.includes(marker)),
        chars: [...display].length, peakRssKiB: Number(child.stderr.trim()) || null };
    });
    rows.push({ id: scenario.id, elapsedMs: Math.round(performance.now() - start), turns });
  }
  const all = rows.flatMap(row => row.turns);
  const times = rows.map(row => row.elapsedMs).sort((a, b) => a - b);
  const median = (times[Math.floor((times.length - 1) / 2)] + times[Math.floor(times.length / 2)]) / 2;
  console.log(JSON.stringify({ version, set, platform: process.platform, node: process.version, medianMs: median,
    passed: rows.filter(row => row.turns.every(turn => turn.matched)).length,
    exactTools: all.filter(turn => !turn.extra.length && !turn.missing.length).length, turns: all.length,
    redundant: all.reduce((total, turn) => total + turn.extra.length, 0),
    toolCalls: all.reduce((total, turn) => total + turn.actualTools.length, 0),
    meanChars: Math.round(all.reduce((total, turn) => total + turn.chars, 0) / all.length),
    peakRssKiB: Math.max(...all.map(turn => turn.peakRssKiB ?? 0)), rows }, null, 2));
}
