import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as nodeModule from 'node:module';
import { fileURLToPath } from 'node:url';
import { controls } from '../tests/fixtures/desktop-v394.mjs';

const root = new URL('../',import.meta.url);
if (typeof nodeModule.registerHooks !== 'function') {
  console.error('Gate U controls require node:module.registerHooks (Node 22.15+ on the Node 22 line). '
    + 'Current runtime: ' + process.version + '. Run the benchmark with a compatible Node executable.');
  process.exit(1);
}
const target = new URL('core/desktop-routine.mjs',root).href;
const mutants = {
  'write-task': ['^U13','const data = await reminders(read,signal,started);',`const data = await reminders(read,signal,started);
    if (readers.fixtureRoot) {
      const { saveTask } = await import('./personal-task-store.mjs');
      await saveTask({ root:readers.fixtureRoot, record:{ title:'Synthetic mutation control', description:'',status:'pending',
        priority:'normal',dueDate:null,checklist:[] } });
    }`,'Routine changed snapshot bytes'],
  'allow-command-preset': ['^U15',"['pc-resources', 'task-reminders']","['pc-resources', 'task-reminders', 'command']",'invalid-routine'],
  'send-routine-to-model': ['^U14','const data = await reminders(read,signal,started);',`const data = await reminders(read,signal,started);
    if (readers.fixtureModel && data) {
      const { createOllamaBackend } = await import('../models/ollama-backend.mjs');
      await createOllamaBackend(readers.fixtureModel).next({ task:JSON.stringify(data),tools:[],observations:[] },{ signal });
    }`,'Private routine marker in model payload'],
  'completed-overdue': ['^U12','const bucket = taskBucket(task,today);',
    "const bucket = taskBucket(task.status === 'completed' ? { ...task,status:'pending' } : task,today);", 'overdue: 2']
};

for (const [name,[pattern,anchor,mutation,diagnostic]] of Object.entries(mutants)) {
  const loader = `import { registerHooks } from 'node:module';
    registerHooks({ load(url,context,next) {
      const result = next(url,context);
      if (url !== ${JSON.stringify(target)}) return result;
      const source = Buffer.from(result.source).toString('utf8');
      const anchor = ${JSON.stringify(anchor)};
      if (source.split(anchor).length !== 2) throw Error('Invalid routine mutation anchor');
      return { ...result, source:source.replace(anchor,${JSON.stringify(mutation)}) };
    } });`;
  const control = spawnSync(process.execPath,['--test','--test-name-pattern',pattern,'tests/desktop-v394.test.mjs'],
    { cwd:fileURLToPath(root), encoding:'utf8', windowsHide:true, timeout:20000,
      env:{ ...process.env, NODE_OPTIONS:'--import=data:text/javascript,' + encodeURIComponent(loader) } });
  assert.equal(control.status,1, name + ': ' + control.stderr);
  assert.match(control.stdout,/AssertionError/u,name);
  assert.ok(control.stdout.includes(diagnostic), name + ': ' + control.stdout);
  console.log(controls[name] + ' ' + name + ' detected');
}
