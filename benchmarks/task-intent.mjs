import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runTask } from '../core/agent.mjs';
import { classifyTaskRequest } from '../core/task-intent.mjs';
import { createMockBackend } from '../models/mock-backend.mjs';

const profiles = [
  ['summary', 'Phân tích tổng quan của kho mã này'],
  ['manifest', 'Kiem tra manifest va cau hinh'],
  ['map', 'Show the entry points and internal import graph']
];

function percentiles(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  const at = p => Number(sorted[Math.ceil(p * sorted.length) - 1].toFixed(3));
  return { p50: at(0.5), p95: at(0.95) };
}

const base = await mkdtemp(path.join(await realpath(os.tmpdir()), 'pa-intent-bench-'));
try {
  const repository = path.join(base, 'Benchmark repository');
  await mkdir(repository);
  await writeFile(path.join(repository, 'package.json'), '{"type":"module","main":"index.mjs"}');
  await writeFile(path.join(repository, 'index.mjs'), "import './dep.mjs';\n");
  await writeFile(path.join(repository, 'dep.mjs'), 'export const sample = 1;\n');
  const sameOptions = { repository, backend: createMockBackend(), logDirectory: path.join(base, 'logs') };

  async function sample(kind, request) {
    const start = performance.now();
    const selected = request === undefined ? kind : classifyTaskRequest(request).kind;
    const result = await runTask({ ...sameOptions, kind: selected });
    const durationMs = performance.now() - start;
    assert.equal(selected, kind);
    assert.equal(result.status, 'completed');
    return { durationMs, result };
  }

  const routingUs = [];
  for (let i = 0; i < 3000; i++) {
    const [kind, request] = profiles[i % profiles.length];
    const start = process.hrtime.bigint();
    const selected = classifyTaskRequest(request).kind;
    const durationUs = Number(process.hrtime.bigint() - start) / 1000;
    assert.equal(selected, kind);
    if (i >= 600) routingUs.push(durationUs);
  }

  const directMs = [];
  const routedMs = [];
  const pairedDeltaMs = [];
  for (let i = 0; i < 42; i++) {
    const [kind, request] = profiles[i % profiles.length];
    const directFirst = i % 2 === 0;
    const first = await sample(kind, directFirst ? undefined : request);
    const second = await sample(kind, directFirst ? request : undefined);
    const [direct, routed] = directFirst ? [first, second] : [second, first];
    assert.deepEqual(routed.result.facts, direct.result.facts);
    assert.equal(routed.result.steps, direct.result.steps);
    assert.equal(routed.result.peakContextBytes, direct.result.peakContextBytes);
    if (i < 6) continue;
    directMs.push(direct.durationMs);
    routedMs.push(routed.durationMs);
    pairedDeltaMs.push(routed.durationMs - direct.durationMs);
  }

  console.log(JSON.stringify({
    node: process.version, platform: process.platform,
    routingSamples: routingUs.length, pairs: directMs.length,
    routingUs: percentiles(routingUs), directMs: percentiles(directMs), routedMs: percentiles(routedMs),
    pairedDeltaMs: percentiles(pairedDeltaMs)
  }));
} finally {
  await rm(base, { recursive: true, force: true });
}
