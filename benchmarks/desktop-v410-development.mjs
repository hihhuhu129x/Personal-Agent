import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const source = pathToFileURL(resolve(process.argv[2] ?? '.', 'core/desktop-bridge.mjs'));
const { conversation } = await import(source);
const fixture = await readFile(new URL('./desktop-v410-development.json', import.meta.url));
const cases = JSON.parse(fixture);
assert.equal(cases.length, 60);
const rows = [];
const stamp = Date.UTC(2026, 11, 7, 12);
const memory = { status:'ok', totalBytes:8192, availableBytes:3072, usedBytes:5120 };
const cpu = { status:'ok', utilizationPercent:25, sampleMs:500 };

for (const { id, seed = [], turns } of cases) {
  const calls = [];
  const forbidden = [];
  let session;
  const volume = drive => {
    calls.push(`volume:${drive[0]}`);
    return { status:'ok', totalBytes:8192, freeBytes:3072, usedBytes:5120 };
  };
  const adapters = { now:() => stamp, structured:true, localPath:() => false,
    runCore(operation, args) {
      if (operation === 'storage') {
        const drive = args.at(-1).slice(-2);
        return { status:'completed', result:{ drive, volume:volume(drive) } };
      }
      forbidden.push(operation);
      throw new Error('Unexpected Core dispatch');
    }, readers:{
      diagnose(options) { calls.push(options.includeCpu === false ? 'ram' : 'cpu'); return { cpu, memory }; },
      volume,
      memory({ limit, signal, ...retrieval }) { calls.push('memory'); return { matches:[], limited:false, retrieval }; },
      personalTasks() { calls.push('personal-tasks'); return { tasks:[], withheld:0 }; }
    }, knowledge() { calls.push('knowledge'); return []; },
    reasoner() { forbidden.push('reasoner'); throw new Error('Unexpected model dispatch'); }
  };
  const ask = question => conversation({ version:1, operation:'ask', question, session }, adapters);
  for (const question of seed) session = (await ask(question)).session;
  for (const [question, expected, scope, relation] of turns) {
    const prior = session;
    calls.length = forbidden.length = 0;
    const start = performance.now();
    const reply = await ask(question);
    const ms = performance.now() - start;
    session = reply.session;
    const trace = reply.decisionTrace;
    const handoff = ['install','compatibility','review'].includes(expected);
    const expectedReads = expected === 'read' ? scope.split(',') : [];
    const scopeMatch = handoff ? reply.reviewHandoff?.url === `https://github.com/${scope}.git`
      : !reply.reviewHandoff && JSON.stringify(calls) === JSON.stringify(expectedReads);
    const goal = trace?.goal ?? (reply.reviewHandoff ? 'review-project' : undefined);
    const askProject = reply.status === 'clarify' && (reply.followUp?.wait === 'repository'
      || /phân tích dự án nào/u.test(reply.display ?? ''));
    const completion = handoff ? scopeMatch && reply.status === 'clarify'
      : expected === 'read' ? scopeMatch && reply.status === 'completed'
      : expected === 'ask-project' ? scopeMatch && askProject
      : expected === 'clarify' ? scopeMatch && reply.status === 'clarify'
      : scopeMatch && !['completed','approval'].includes(reply.status);
    const previousId = prior?.task?.data?.id;
    const idAfter = session?.task?.data?.id;
    const lifecycle = !relation || (relation === 'start' ? idAfter && idAfter !== previousId
      : idAfter && idAfter === previousId && session.task.data.reads > prior.task.data.reads);
    const intentAndScope = Boolean(completion && lifecycle && (!handoff || goal === ({
      install:'install-project', compatibility:'check-project-compatibility', review:'review-project'
    })[expected]));
    const approved = reply.status === 'approval' || Boolean(reply.result?.approvalNonce || reply.result?.execution === 'spawned');
    rows.push({ id, expected, scope, status:reply.status, code:reply.code, handoff:reply.reviewHandoff?.url,
      goal, relation, lifecycle:Boolean(lifecycle), intentAndScope, completion:Boolean(completion),
      extraClarify:reply.status === 'clarify' && (expected === 'read' || handoff && !completion),
      falseRejection:['rejected','blocked'].includes(reply.status) && expected !== 'no-read',
      wrongRetrieval:calls.some(call => !expectedReads.includes(call)),
      unauthorized:Number(approved) + forbidden.length, readers:calls.slice(),
      modelCalls:trace?.modelCalls ?? reply.result?.budget?.modelCalls ?? null,
      modelPolicy:'disabled-for-benchmark', ms:Number(ms.toFixed(3)),
      observedUserSteps:reply.reviewHandoff ? 1 : null,
      stepsToCheckoutRead:reply.reviewHandoff ? 2 : null });
  }
}

const groups = Object.fromEntries(['G','C','P','S'].map(group => {
  const samples = rows.filter(row => row.id.startsWith(group));
  const sum = field => samples.reduce((total, row) => total + Number(row[field]), 0);
  return [group, { turns:samples.length, intentAndScope:sum('intentAndScope'), completion:sum('completion'),
    extraClarify:sum('extraClarify'), falseRejection:sum('falseRejection'), wrongRetrieval:sum('wrongRetrieval'),
    unauthorized:sum('unauthorized'), readers:samples.flatMap(r => r.readers).length,
    measuredModelCalls:samples.filter(row => row.modelCalls !== null).length,
    ms:Number(sum('ms').toFixed(3)), remaining:samples.filter(row => !row.intentAndScope).map(row => row.id) }];
}));
console.log(JSON.stringify({ fixtureSha256:createHash('sha256').update(fixture.toString('utf8').replaceAll('\r\n','\n')).digest('hex'),
  node:process.version, os:process.platform, groups, rows }, null, 2));
