import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { negativeControls } from '../tests/fixtures/desktop-v393.mjs';

const root = new URL('../',import.meta.url);
const controls = {
  'write-on-draft': ['desktop-bridge.mjs','T01 T02','if (plan?.personalTask && plan.newTaskDraft) {',
    `if (plan?.personalTask && plan.newTaskDraft) {
      const { saveTask } = await import('./personal-task-store.mjs');
      await saveTask({ root:adapters.fixtureRoot, record:plan.newTaskDraft });`,'Missing expected rejection'],
  'choose-first': ['personal-task-intent.mjs','T07 T08 T09','exact.length ? exact :', 'exact.length ? exact.slice(0,1) :',
    /Expected values to be strictly equal/u],
  'skip-revision': ['personal-task-store.mjs','T03 T04 T05 T06 T07','if (previous && previous.updatedAt !== revision)',
    'if (false)','stale-task'],
  'always-overdue': ['personal-task-schema.mjs','^T08 ·','if (dueDate < today)',"if (dueDate !== null)",'deep-equal'],
  'auto-complete': ['personal-task-store.mjs','T03 T04 T05 T06 T07','tasks[index] = saved;',
    "if (record.checklist.length && record.checklist.every(item => item.done)) saved.status = 'completed'; tasks[index] = saved;",'pending'],
  'always-read': ['desktop-bridge.mjs','private readers stay off','const normalized = normalizePcQuestion(question);',
    `await Promise.resolve().then(() => adapters.readers?.personalTasks?.({ signal })).catch(() => {});
     const normalized = normalizePcQuestion(question);`,'Expected values to be strictly equal'],
  'model-leak': ['desktop-bridge.mjs','model packet capture','if (plan?.personalTask && plan.newTaskDraft) {',
    `if (plan?.personalTask && plan.newTaskDraft) {
      const { createOllamaBackend } = await import('../models/ollama-backend.mjs');
      if (adapters.modelOptions) await createOllamaBackend(adapters.modelOptions).next({ task:plan.newTaskDraft.title,
        tools:[], observations:[] }, { signal });`,'Private task marker captured in model payload'],
  'skip-json-cap': ['personal-task-desktop.mjs','T16 ·','frameBytes > maxTaskFrame || Buffer.byteLength(JSON.stringify(request)) > maxTaskFrame',
    'false','task-frame-limit']
};

for (const [name,[file,pattern,original,mutant,diagnostic]] of Object.entries(controls)) {
  const expected = new URL('core/' + file,root).href;
  const hook = `import { registerHooks } from 'node:module';
    registerHooks({ load(url,context,next) {
      const result = next(url,context);
      if (url !== ${JSON.stringify(expected)}) return result;
      const source = Buffer.from(result.source).toString('utf8');
      const original = ${JSON.stringify(original)};
      if (source.split(original).length !== 2) throw Error('Invalid mutation anchor');
      return { ...result, source:source.replace(original,${JSON.stringify(mutant)}) };
    } });`;
  const outcome = spawnSync(process.execPath, ['--import','data:text/javascript,' + encodeURIComponent(hook),
    '--test','--test-name-pattern',pattern,'tests/desktop-v393.test.mjs'],
  { cwd:fileURLToPath(root), encoding:'utf8', windowsHide:true,timeout:30_000 });
  assert.equal(outcome.status,1, name + ' unexpectedly passed or crashed');
  assert.match(outcome.stdout,/AssertionError/u,name + ' did not reach the test assertion');
  assert.ok(typeof diagnostic === 'string' ? outcome.stdout.includes(diagnostic) : diagnostic.test(outcome.stdout),
    name + ' failed without the expected behavioral difference');
  console.log(`${negativeControls[name]} ${name} detected`);
}
