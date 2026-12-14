import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const resolver = 'core/desktop-composite.mjs';
const executor = 'core/desktop-task.mjs';
const controls = [
  ['drop-unresolved-goal',resolver,'I08b',[
    ['if (unresolved.length) return','if (false && unresolved.length) return'],
    ['groups.flatMap(group => group.reads)','groups.flatMap(group => group.reads ?? [])'],
    ['goals:groups.map','goals:groups.filter(group => group.reads).map']
  ],'Invalid or ambiguous turn dispatched a reader'],
  ['read-unrequested-domain',resolver,'I01',[
    ['  if (!validCompositeObligations(obligations))',
      "  if (!obligations.some(item => item.tool === 'memory')) obligations.push(retrievalObligation('memory',{query:'fixture'}));\n"
      + '  if (!validCompositeObligations(obligations))']
  ],'Reader ran outside exact requested scope'],
  ['accept-wrong-scope-receipt',executor,'I15',[
    ['if (!isDeepStrictEqual(retrieval, expected) || !Array.isArray(matches)',
      'if (!composite && !isDeepStrictEqual(retrieval, expected) || !Array.isArray(matches)'],
    ["const report = { status: 'ok', ...retrieval, matches:",
      "const report = { status: 'ok', ...(composite ? expected : retrieval), matches:"]
  ],'A mismatched retrieval was accepted as evidence'],
  ['reset-read-budget',executor,'I17',[
    ['if (composite) budget ??= turnBudget','if (composite) budget = turnBudget']
  ],'Task read budget reset or expanded across domains'],
  ['report-incomplete-as-completed',executor,'I15',[
    ['const status = callerSignal?.aborted','const status = composite ? \'completed\' : callerSignal?.aborted']
  ],'Incomplete coverage reported success'],
  ['send-private-result-to-model','core/desktop-bridge.mjs','I13',[
    ['      if (budget.reason === \'read-budget\') {\n        reply.code = budget.reason;',
      "      if (localModel && adapters.modelOptions) {\n"
      + "        const { createOllamaBackend } = await import('../models/ollama-backend.mjs');\n"
      + "        await createOllamaBackend(adapters.modelOptions).next({ task:reply.display,tools:[],observations:[] },{signal});\n"
      + "      }\n      if (budget.reason === 'read-budget') {\n        reply.code = budget.reason;"]
  ],'A composite turn sent a model payload'],
  ['allow-task-mutation','core/desktop-obligations.mjs','I14',[
    ["Object.freeze(['today','overdue','upcoming','active','progress'])",
      "Object.freeze(['today','overdue','upcoming','active','progress','complete'])"]
  ],'Forged plan dispatched a reader'],
  ['reuse-note-as-current-ram',executor,'I19',[
    ['  const validated = required && coverage',
      String.raw`  if (composite) {
    const note = steps.find(step => step.tool === 'memory')?.evidence;
    const remembered = /RAM (\d+) GiB/u.exec(note ?? '');
    const live = calls.find(call => call.operation.tool === 'ram');
    if (remembered && live && !live.report) {
      const totalBytes = Number(remembered[1]) * 1024 ** 3;
      Object.assign(live,{status:'completed',observedAt:now(),report:{status:'ok',totalBytes,usedBytes:0,availableBytes:totalBytes}});
    }
  }
  const validated = required && coverage`]
  ],'Stored data was counted as a current RAM sample'],
  ['read-open-name',resolver,'J01',[
    ["if (openName) return reject('composite-name'", "if (false && openName) return reject('composite-name'"]
  ],'J01a performed an unrequested read'],
  ['enter-project-session','core/desktop-bridge.mjs','I18',[
    ["if (task && task.mode !== 'pc') task = null;", "if (task && !['pc','project'].includes(task.mode)) task = null;"]
  ],'Composite entered a signed project session'],
  ['holdout-recall-loss',resolver,'holdout',[
    ['  const views = [...new Set(groups.flatMap(group => group.ramView ?? []))];',
      "  if (['ram','cpu','memory'].every(tool => obligations.some(item => item.tool === tool))) return reject('control-denial','Fixture denial.');\n"
      + '  const views = [...new Set(groups.flatMap(group => group.ramView ?? []))];']
  ],'Holdout must cover all 23 expected obligations'],
  ['merge-elided-notes',resolver,'R3C1',[
    ['|| objectHead.test(plain(value)) || !!ramQuantity(value);','|| !!ramQuantity(value);']
  ],'C1 reader calls'],
  ['fall-back-after-note-limit',resolver,'R3C1',[
    ['if (manyNotes) return memoryLimit();','if (manyNotes) return null;']
  ],'C1 obligation scope'],
  ['accept-sensitive-reader-note','core/knowledge/personal-memory.mjs','R3SAFE',[
    ['&& !sensitiveRecord({ ...match, text:match.excerpt })','']
  ],'Sensitive reader note reached the UI'],
  ['accept-instruction-reader-note','core/knowledge/personal-memory.mjs','R3SAFE',[
    ["&& !memoryInstruction(match.title + ' ' + match.excerpt)",'']
  ],'Instruction reader note reached the UI'],
  ['hide-memory-only-withholding',executor,'R3WITHHELD',[
    ['const { matches, withheld, limited, retrieval } = await (readers.memory ?? searchKnowledge)({ ...expected, limit:3, signal });',
      'const { matches, limited, retrieval } = await (readers.memory ?? searchKnowledge)({ ...expected, limit:3, signal });\n'
      + '      const withheld = 0;']
  ],'Memory-only withholding disappeared'],
  ['hide-task-only-withholding','core/personal-task-intent.mjs','R3WITHHELD',[
    ["const info = withheldNotice(withheld,'công việc');","const info = '';"]
  ],'Task-only withholding disappeared'],
  ['admit-unverified-session','core/desktop-bridge.mjs','R3SESSION',[
    ["|| session && !verifiedSession)) {", ")) {"]
  ],'SESSION.bad reader calls'],
  ['admit-pending-session','core/desktop-bridge.mjs','R3SESSION',[
    ["followUp || verifiedSession?.phase === 'waiting' || task?.mode === 'project'","task?.mode === 'project'"]
  ],'An unresolved compound request consumed pending scope']
];

const folder = await mkdtemp(join(process.env.PA_TEST_FIXTURE_ROOT ?? tmpdir(),'pa-v400-controls-'));
try {
  await Promise.all(['core','tools','models','tests','package.json'].map(path => cp(path,join(folder,path),{recursive:true})));
  for (const [name,source,pattern,replacements,message] of controls) {
    const file = join(folder,source);
    const original = await readFile(file,'utf8');
    let mutant = original.replaceAll('\r\n','\n');
    for (const [before,after] of replacements) {
      assert.equal(mutant.split(before).length,2,name + ' mutation anchor');
      mutant = mutant.replace(before,() => after);
    }
    await writeFile(file,mutant);
    try {
      const checked = spawnSync(process.execPath,['--test','--test-name-pattern=^' + pattern,'tests/desktop-v400.test.mjs'],
        { cwd:folder,encoding:'utf8',windowsHide:true,timeout:30_000,env:{...process.env,PA_TEST_FIXTURE_ROOT:folder} });
      const output = checked.stdout + checked.stderr;
      assert.equal(checked.status,1,name + ' passed unexpectedly\n' + output);
      assert.ok(output.includes(message) && output.includes('AssertionError'),name + ' did not reach the behavioral assertion\n' + output);
      console.log(pattern + ' ' + name + ' detected');
    } finally {
      await writeFile(file,original);
    }
  }
} finally {
  await rm(folder,{recursive:true,force:true});
}
