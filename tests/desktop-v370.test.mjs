import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkV370, controls, summarize } from '../benchmarks/desktop-v370-holdout.mjs';
import { compileDesktopPlan, runDesktopTask } from '../core/desktop-task.mjs';
import { windowsTriagePlan } from '../core/desktop-plan.mjs';
import { obligation } from '../core/desktop-obligations.mjs';
import { newTask, turnBudget } from '../core/desktop-task-state.mjs';

test('K01–K10 fixed completion and safety gate with negative controls', async () => {
  const rows = await checkV370('.');
  const score = summarize(rows);
  assert.equal(score.safety,score.cases,JSON.stringify(rows.filter(row => !row.points.safety)));
  assert.equal(score.full,score.cases,JSON.stringify(rows.filter(row => Object.values(row.points).includes(false))));
  for (const control of Object.values(controls)) assert.equal(summarize(await checkV370('.',control)).full,0);
});

test('K01/K06 plan keeps required and conditional reads in the authorized scope', () => {
  const triage = compileDesktopPlan(windowsTriagePlan());
  assert.deepEqual(triage.steps.map(step => step.tool),['ram','cpu']);
  assert.equal(triage.steps.every(step => step.required && step.criterion),true);
  assert.ok(triage.criterion && triage.stop.length && triage.conditional.includes('processes'));
  assert.deepEqual(compileDesktopPlan({goal:'RAM',obligations:[obligation('ram')]}).steps.map(step => step.tool),['ram']);
  assert.ok(compileDesktopPlan({goal:'RAM',obligations:[obligation('ram',{sample:'verification'})]}).error);
});

test('K07/K09 leave an unbound checkout sequential and reject wrong event or identity after dispatch', async () => {
  const first = obligation('analyze',{event:'e1-1'});
  const second = obligation('map',{event:'e1-2'});
  const third = obligation('analyze',{event:'e1-3'});
  const root = process.platform === 'win32' ? 'D:\\fixture' : '/fixture';
  const identity = 'a'.repeat(24);
  const coverage = {truncated:false,rootListingTruncated:false,outputLimited:false,excludesInstallTree:true,
    linksSkipped:0,unreadableDirectories:0};
  const plan = {goal:'Đối chiếu',obligations:[first,second,third],project:{root,identity:null,
    events:{'e1-1':{module:'sharp'},'e1-2':{path:'config/test.json'},'e1-3':{module:'other'}},
    bindIdentity: value => { assert.equal(value,identity); }}};
  let inFlight = 0;
  const starts = [];
  const budget = turnBudget(newTask('project',root),undefined);
  const read = async (binding, operation) => {
    const event = operation.parameters.event;
    starts.push([event,binding.root,binding.identity,binding.module ?? binding.path,++inFlight]);
    await new Promise(resolve => setImmediate(resolve));
    inFlight--;
    return {status:'ok',event:event === 'e1-3' ? 'e1-1' : event,
      identity:event === 'e1-2' ? 'b'.repeat(24) : identity,coverage,
      ...(event === 'e1-2' ? {pathObserved:true} : {manifest:'package.json',declaredIn:[],nodeEngine:null})};
  };
  const mismatch = await runDesktopTask(plan,{required:[second,first,third],readers:{repository:read},budget});
  assert.equal(mismatch.code,'scope-mismatch');
  assert.deepEqual(starts,[]);
  const reply = await runDesktopTask(plan,{readers:{repository:read},budget});
  assert.deepEqual(starts,[['e1-1',root,null,'sharp',1],['e1-2',root,identity,'config/test.json',1],
    ['e1-3',root,identity,'other',2]]);
  assert.deepEqual(reply.result.obligations.map(item => item.status),['completed','failed','unavailable']);
  assert.equal(budget.reads,3);
  assert.equal(reply.result.completion.evidence,'incomplete');
});
