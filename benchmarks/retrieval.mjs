import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [sizeArgument = '4', suite = 'k1', roundsArgument = '24', modulePath] = process.argv.slice(2);
const size = Number(sizeArgument);
const rounds = Number(roundsArgument);
assert.ok([4, 32, 128].includes(size));
assert.ok(Number.isInteger(rounds) && rounds > 0);
assert.ok(['k1', 'v05', 'holdout'].includes(suite));

const { searchKnowledge } = await import(modulePath
  ? pathToFileURL(path.resolve(modulePath)) : '../core/knowledge/search.mjs');
const scope = 'retrieval-benchmark';
const stamp = '2026-11-28T00:00:00.000Z';
const lessonSources = ['backend', 'evidence', 'retry', 'context']
  .map(anchor => 'knowledge/agent-architecture/lessons.md#' + anchor);

async function k1Notes() {
  const document = await readFile(new URL('../knowledge/agent-architecture/lessons.md', import.meta.url), 'utf8');
  const titles = [...document.matchAll(/^## \d+\. (.+)$/gm)].map(match => match[1].trim());
  const excerpts = [...document.matchAll(/^> (.+)$/gm)].map(match => match[1].trim());
  assert.equal(titles.length, 4);
  assert.deepEqual(excerpts.map(text => Buffer.byteLength(text)), [173, 209, 221, 219]);
  return lessonSources.map((source, i) => [titles[i], excerpts[i], source]);
}

async function k1Queries() {
  const document = await readFile(new URL('../knowledge/agent-architecture/evaluation.md', import.meta.url), 'utf8');
  const queries = [...document.matchAll(/^\| ([ABCDN][12]) \| ([^|]+) \|/gm)];
  assert.equal(queries.length, 10);
  return queries.map(([, id, query]) => ({
    id, query: query.trim(), source: lessonSources['ABCD'.indexOf(id[0])] ?? null,
    paraphrase: id[1] === '2' && id[0] !== 'N'
  }));
}

// Reconstruct the V0.5 public evaluation from the research notes and DEVLOG.
const v05Notes = [
  ['PNG RGBA correctness và benchmark', 'Kiểm tra ảnh PNG RGBA bằng đối chiếu byte-exact. Record wall time, score and peak RSS for each trial.', 'knowledge/makefun-research.md#png'],
  ['Diff V4 và chứng chỉ chia', 'Diff uses a split certificate to partition and keeps the fallback when no valid certificate is available.', 'knowledge/makefun-research.md#diff'],
  ['Aider Repository Map', 'Aider xếp hạng bản đồ repository theo đồ thị phụ thuộc. Rank paths using the dependency graph within the context budget.', 'knowledge/aider-repository-map.md'],
  ['p-limit runtime và điểm vào', 'p-limit có exports.default trỏ đến index.js, exports.types trỏ đến index.d.ts, runtime Node.js >=20 và 4 cạnh import nội bộ.', 'knowledge/p-limit-validation.md']
];
const v05Queries = [
  ['Kiểm tra ảnh PNG RGBA có trùng byte bằng cách nào?', 0, 'byte-exact'],
  ['Which PNG metrics matter besides wall time and score?', 0, 'peak RSS'],
  ['Nếu không có chứng chỉ chia thì Diff làm gì?', 1, 'fallback'],
  ['Which approach uses a split certificate and fallback?', 1, 'split certificate'],
  ['Aider xếp hạng bản đồ repository theo đồ thị gì?', 2, 'đồ thị phụ thuộc'],
  ['How does the dependency graph fit a repository map into context?', 2, 'context budget'],
  ['p-limit khai báo điểm vào bằng exports nào?', 3, 'exports.default'],
  ['Which p-limit runtime and internal import edges were observed?', 3, '4 cạnh'],
  ['What is the escape hatch when a partition cannot be proven safe?', 1, 'fallback'],
  ['Ưu tiên mẩu điều hướng mã theo tiêu chí nào?', 2, 'đồ thị phụ thuộc'],
  ['recipes for chocolate cake'],
  ['công thức nấu bánh khoai lang']
].map(([query, index, excerpt], i) => ({
  id: i + 1, query, source: v05Notes[index]?.[2] ?? null, excerpt, paraphrase: i === 8 || i === 9
}));

const decoys = [
  ['HTTP status dashboard', 'Track percentiles for latency, request volume and server status.'],
  ['Map layers', 'Separate map observations of road surfaces, water depth and pavement markings.'],
  ['Journal binding', 'Choose a notebook, cover material and paper weight for the local climate.'],
  ['Runtime inventory', 'Record version, entry point and node location of each warehouse scanner.'],
  ['Access log', 'Log tool identifiers, timestamp and host machine for each workshop session.'],
  ['Upload limits', 'Check the byte count before storing photographs in a shared album.'],
  ['Mô hình thời tiết', 'Tổng hợp số liệu quan sát nhiệt độ và lượng mưa theo mùa.'],
  ['Bản đồ công viên', 'Ghi chú lối vào, khu vực giới hạn và thời gian mở cổng.']
];
const notes = suite === 'v05' ? v05Notes : await k1Notes();
const queries = suite === 'v05' ? v05Queries : suite === 'k1' ? await k1Queries()
  : JSON.parse(await readFile(new URL('./retrieval-holdout.json', import.meta.url), 'utf8'))
    .map(({ lesson, ...item }) => ({ ...item, source: lesson === null ? null : lessonSources[lesson] }));
const root = await mkdtemp(path.join(os.tmpdir(), 'personal-agent-retrieval-'));
const params = { root, scope, limit: 2, maxBytes: 1152, excerptBytes: 320 };
const records = Array.from({ length: size }, (_, i) => {
  const [category, body] = decoys[i % decoys.length];
  const [title, text, source] = notes[i] ?? [
    category + ' ' + i, body + ' Reference issue ' + i + '.', 'fixtures/decoy-' + i + '.md'
  ];
  return {
    id: '00000000-0000-4000-8000-' + i.toString(16).padStart(12, '0'),
    scope, title, text, source, createdAt: stamp, updatedAt: stamp, expiresAt: null,
    verification: i < notes.length ? 'observed' : 'unverified'
  };
});

function percentile(values, fraction) {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.ceil(values.length * fraction) - 1];
}

const directory = path.join(root, 'knowledge');
const snapshot = path.join(directory, 'records.json');
const data = JSON.stringify({ schemaVersion: 1, records }) + '\n';
await mkdir(directory);
try {
  await writeFile(snapshot, data);
  const latencies = [];
  const contextBytes = [];
  const details = [];
  let peakHeap = 0;
  for (let round = -1; round < rounds; round++) {
    for (const { id, query, source, excerpt, paraphrase } of queries) {
      const start = performance.now();
      const result = await searchKnowledge({ ...params, query });
      const elapsed = performance.now() - start;
      const bytes = Buffer.byteLength(JSON.stringify(result) + '\n');
      assert.ok(bytes <= params.maxBytes);
      assert.ok(result.matches.every(match => Buffer.byteLength(match.excerpt) <= params.excerptBytes));
      if (round === -1) {
        const rank = source === null ? null : result.matches.findIndex(match =>
          match.source === source && (!excerpt || match.excerpt.includes(excerpt))) + 1;
        details.push({ id, rank, matches: result.matches.map(match => match.source), paraphrase });
      } else {
        latencies.push(elapsed);
        contextBytes.push(bytes);
        peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
      }
    }
  }
  assert.equal(await readFile(snapshot, 'utf8'), data);
  const count = condition => details.filter(condition).length;
  console.log(JSON.stringify({
    suite, size, samples: latencies.length, snapshotBytes: Buffer.byteLength(data),
    accuracy: {
      top1: count(item => item.rank === 1),
      top2: count(item => item.rank > 0),
      relevant: count(item => item.rank !== null),
      paraphraseTop2: count(item => item.paraphrase && item.rank > 0),
      paraphrases: count(item => item.paraphrase),
      empty: count(item => item.rank === null && item.matches.length === 0),
      irrelevant: count(item => item.rank === null)
    },
    milliseconds: { median: percentile(latencies, 0.5), p95: percentile(latencies, 0.95) },
    ramKiB: { maxRss: process.resourceUsage().maxRSS, sampledHeap: Math.ceil(peakHeap / 1024) },
    contextBytes: { median: percentile(contextBytes, 0.5), max: Math.max(...contextBytes) },
    details
  }));
} finally {
  await rm(snapshot, { force: true });
  await rmdir(directory);
  await rmdir(root);
}
