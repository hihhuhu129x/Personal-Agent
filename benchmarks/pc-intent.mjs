import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { routePcIntent } from '../core/pc-intent.mjs';
import { createPcIntentOllama } from '../models/pc-intent-ollama.mjs';

const fixtures = {
  legacy: './pc-intent-holdout.json',
  development: './pc-intent-v181-development.json',
  holdout: './pc-intent-v181-holdout.json'
};
const split = process.argv[2] ?? 'legacy';
if (!Object.hasOwn(fixtures, split)) throw new Error('Expected legacy, development or holdout');
const bytes = await readFile(new URL(fixtures[split], import.meta.url));
const rows = JSON.parse(bytes);
const sha256 = createHash('sha256').update(bytes.toString('utf8').replaceAll('\r\n', '\n')).digest('hex');
const modelUsage = [];
const propose = createPcIntentOllama({ reportUsage: item => modelUsage.push(item) });
const results = [];

function outcome(route) {
  if (route.status === 'ready' || route.status === 'confirmation-required') return route.intent;
  if (route.status === 'clarify') return 'clarify';
  return ['unsupported-pc-request', 'pc-model-rejected'].includes(route.code) ? 'reject' : route.code;
}

for (const row of rows) {
  const startRules = performance.now();
  const rule = await routePcIntent(row.request);
  const ruleMs = performance.now() - startRules;
  const startHybrid = performance.now();
  let called = false;
  const hybrid = await routePcIntent(row.request, { propose: text => { called = true; return propose(text); } });
  const hybridMs = performance.now() - startHybrid;
  results.push({ id: row.id, expected: row.expected, ...(row.drive && { expectedDrive: row.drive }),
    rule: outcome(rule), ruleDrive: rule.drive, ruleMs, hybrid: outcome(hybrid), hybridDrive: hybrid.drive,
    hybridMs, modelCalled: called, hybridStatus: hybrid.status });
}
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1] ?? null;
function scores(mode) {
  const positives = results.filter(row => !['clarify', 'reject'].includes(row.expected));
  const negatives = results.filter(row => ['clarify', 'reject'].includes(row.expected));
  const correct = row => row[mode] === row.expected && row[mode + 'Drive'] === row.expectedDrive;
  const latency = results.map(row => row[mode + 'Ms']);
  return {
    correct: results.filter(correct).length, total: results.length, intentCorrect: positives.filter(correct).length,
    intentTotal: positives.length, refusalCorrect: negatives.filter(correct).length, refusalTotal: negatives.length,
    falseAccept: negatives.filter(row => ['checkup', 'cpu-ram', 'processes', 'apps', 'storage'].includes(row[mode])).length,
    latencyP50Ms: percentile(latency, 0.5), latencyP95Ms: percentile(latency, 0.95)
  };
}
const modelLatency = results.filter(row => row.modelCalled).map(row => row.hybridMs);
console.log(JSON.stringify({
  split, sha256, scores: { rule: scores('rule'), hybrid: scores('hybrid') }, modelCalls: modelLatency.length,
  modelLatencyP50Ms: percentile(modelLatency, 0.5), modelLatencyP95Ms: percentile(modelLatency, 0.95),
  modelUsage, peakNodeRssBytes: process.resourceUsage().maxRSS * 1024, results
}, null, 2));
