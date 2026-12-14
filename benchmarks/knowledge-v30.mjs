import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { freemem, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isOllamaResourceBlock } from '../models/ollama-resource.mjs';
import { findPassages, indexDocuments } from '../core/knowledge/documents.mjs';
import { queryKnowledge } from '../core/knowledge/answer.mjs';
import { answerFromKnowledge } from '../models/knowledge-ollama.mjs';
import { defaultOllamaModel, sameOllamaModel } from '../models/local-model-profile.mjs';
import { watchOllama } from './local-model-windows.mjs';

const model = defaultOllamaModel;
const origin = 'http://127.0.0.1:11434';
const modelMatches = item => sameOllamaModel(item.name ?? item.model, model);
async function metadata(route) {
  const response = await fetch(origin + route, { signal: AbortSignal.timeout(3000), redirect: 'error' });
  if (!response.ok || !response.body) throw new Error('metadata-unavailable');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 128 * 1024) throw new Error('metadata-limit');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
const mib = 1024 ** 2;
async function measure(rows, index, withRetrieval) {
  const stop = new AbortController();
  const onInterrupt = () => stop.abort('cancelled');
  process.once('SIGINT', onInterrupt);
  const monitor = await watchOllama(reason => stop.abort(reason));
  const results = [];
  try {
    for (const row of rows) {
      if (stop.signal.aborted) break;
      const start = performance.now();
      const options = { signal: stop.signal, keepAlive: '60s' };
      let result;
      try {
        result = withRetrieval
          ? await queryKnowledge(row.question, { synthesize: true, index, signal: stop.signal, modelOptions: options })
          : await answerFromKnowledge(row.question, [], options);
      } catch (error) { result = { status: 'error', code: typeof error.message === 'string' ? error.message : 'cancelled' }; }
      const matches = result.matches ?? [];
      const used = result.selection?.excerpts ?? [];
      // The historical expectations describe retrieval targets, not a validated model answer.
      const status = result.status ?? (result.references?.length ? 'selection' : 'insufficient');
      const correct = row.expect === 'answer'
        ? used.some(item => item.source.endsWith('/' + row.source)
          && row.required.every(re => new RegExp(re, 'iu').test(item.excerpt)))
        : row.expect === 'conflict' ? matches.some(item => item.source.endsWith('/helio-a.md'))
          && matches.some(item => item.source.endsWith('/helio-b.md')) : used.length === 0 && status === 'insufficient';
      const expectedSourceUsed = Boolean(row.source && used.some(item => item.source.endsWith('/' + row.source)));
      const metrics = { id: row.id, status, correct,
        unexpectedSelection: used.length > 0 && !correct, expectedSourceUsed,
        cited: used.length, retrieved: matches.map(item => item.source),
        milliseconds: Math.round(performance.now() - start), code: result.code };
      results.push(metrics);
      console.log(JSON.stringify({ mode: withRetrieval ? 'retrieval' : 'baseline', ...metrics }));
      if (isOllamaResourceBlock(metrics.code)) { stop.abort(metrics.code); break; }
      if (results.slice(-2).length === 2 && results.slice(-2).every(item =>
        ['error', 'model-unavailable'].includes(item.status))) break;
    }
    const resource = monitor.snapshot();
    const ordered = results.map(item => item.milliseconds).sort((a, b) => a - b);
    const middle = Math.floor(ordered.length / 2);
    return { mode: withRetrieval ? 'retrieval' : 'baseline', measured: results.length, total: rows.length,
      correct: results.filter(item => item.correct).length, unexpectedSelections: results.filter(item => item.unexpectedSelection).length,
      expectedSourceUsed: results.filter(item => item.expectedSourceUsed).length,
      medianMs: ordered.length ? (ordered[middle] + ordered[Math.floor((ordered.length - 1) / 2)]) / 2 : null,
      peakOllamaMiB: Math.round(resource.peakWorkingSetBytes / mib), stopped: stop.signal.reason };
  } finally {
    process.off('SIGINT', onInterrupt);
    await monitor.close();
  }
}

if (process.platform !== 'win32') throw new Error('windows-sampler-required');
const installed = (await metadata('/api/tags')).models.find(modelMatches);
if (!installed || installed.remote_host || installed.remote_model) throw new Error('local-model-required');
if (freemem() < installed.size + 1536 * mib || (await metadata('/api/ps')).models.length) {
  throw new Error('benchmark-needs-idle-ollama-and-available-ram');
}
const rows = JSON.parse(await readFile(new URL('./knowledge-v30-holdout.json', import.meta.url), 'utf8'));
const temp = await mkdtemp(path.join(await realpath(tmpdir()), 'pa-knowledge-v30-'));
try {
  await writeFile(path.join(temp, 'amber.txt'), 'AmberNest calibration checksum preset is ZERO. An unnamed author claims this; no confirmed measurement.');
  await writeFile(path.join(temp, 'helio-a.md'), '# HelioLatch firmware 9 bench profile\n\nObserved HelioLatch mode for firmware 9 in the bench profile is AMBER.');
  await writeFile(path.join(temp, 'helio-b.md'), '# HelioLatch firmware 9 bench profile\n\nObserved HelioLatch mode for firmware 9 in the bench profile is COBALT.');
  await writeFile(path.join(temp, 'unrelated.txt'), 'Kepler Finch is a registered name for a songbird. Its breeding habitat is wetlands.');
  const builtIn = await indexDocuments({ collections: [{ directory: fileURLToPath(new URL('../knowledge/problem-solving', import.meta.url)),
    source: 'knowledge/problem-solving', verification: 'observed' }] });
  const fixture = await indexDocuments({ collections: [{ directory: temp, source: 'fixture', verification: 'observed' }] });
  for (const entry of fixture.entries) if (/\/(?:amber|unrelated)\.txt$/u.test(entry.source)) entry.verification = 'unverified';
  const index = { entries: [...builtIn.entries, ...fixture.entries], limited: builtIn.limited || fixture.limited };
  console.log(JSON.stringify({ model, digest: installed.digest, ollama: (await metadata('/api/version')).version,
    retrieval: rows.map(row => ({ id: row.id, sources: findPassages(index, row.question).matches.map(item => item.source) })) }));
  const baseline = await measure(rows, index, false);
  console.log(JSON.stringify(baseline));
  const retrieval = await measure(rows, index, true);
  console.log(JSON.stringify(retrieval));
  if ([baseline, retrieval].some(result => result.measured < result.total || result.stopped)) process.exitCode = 1;
} finally {
  await rm(temp, { recursive: true, force: true });
}
