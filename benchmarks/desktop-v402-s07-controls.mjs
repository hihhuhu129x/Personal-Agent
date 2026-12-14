import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const planner = 'core/desktop-plan.mjs';
const controls = [
  ['wide-recall', planner, '^S07 A', 'A01 planner admitted recall', [
    ['  if (!log && continuationScope(text)) return null;\n', ''],
    ['explicitRecall.test(text)\n    || recall.test(text) && recallEvidence.test(text)', 'recall.test(text)']
  ]],
  ['previous-wins', planner, '^S07 pending', 'pending memory admitted Đọc dự án LamThạch', [
    ['export function noteKeywordReply(question) {',
      'export function noteKeywordReply(question) {\n  if (/^doc (?:du an|repo)\\b/u.test(normalizePcQuestion(question))) return true;']
  ]],
  ['allow-model-fallback', 'core/desktop-intent.mjs', '^S07 fallback', 'missing project scope reached the model fallback', [
    ['  if (continuation && !inspectLog(question)) return fromRoute',
      "  if (continuation === 'project' && propose) await propose(question, ['clarify']);\n  if (continuation && !inspectLog(question)) return fromRoute"]
  ]]
];

for (const [name, module, pattern, message, replacements] of controls) {
  const target = new URL(module, root);
  const original = (await readFile(target, 'utf8')).replace(/\r\n/gu, '\n');
  let source = original;
  for (const [before, after] of replacements) {
    assert.equal(source.split(before).length, 2, `${name} expected one edit site`);
    source = source.replace(before, after);
  }
  const hook = `import { registerHooks } from 'node:module';
    import { readFileSync } from 'node:fs';
    const target = ${JSON.stringify(target.href)};
    const source = ${JSON.stringify(replacements)}.reduce((text, [before, after]) => text.replace(before, after),
      readFileSync(new URL(target), 'utf8').replace(/\\r\\n/gu, '\\n'));
    registerHooks({ load(url, context, nextLoad) {
      return url === target ? { format:'module', source, shortCircuit:true } : nextLoad(url, context);
    }});`;
  const child = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(hook),
    '--test', '--test-name-pattern', pattern, 'tests/desktop-v402-r3.test.mjs'],
  { cwd:fileURLToPath(root), encoding:'utf8', windowsHide:true, timeout:15_000 });
  assert.ifError(child.error);
  const output = child.stdout + child.stderr;
  assert.equal(child.status, 1, `${name} expected one failed test`);
  assert.match(output, /fail 1/u, output);
  assert(output.includes(message) && output.includes('ERR_ASSERTION'), output);
  console.log(`${name} detected: ${message}`);
}
