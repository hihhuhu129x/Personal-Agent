import { freemem } from 'node:os';
import { cases } from './desktop-v380-fixture.mjs';
import { conversation } from '../core/desktop-bridge.mjs';
import { checkedDiagnosticProposal, diagnosticReasoningInput } from '../core/problem-diagnosis.mjs';
import { createPcIntentOllama } from '../models/pc-intent-ollama.mjs';
import { answerFromKnowledge, chooseDiagnosticCheck } from '../models/knowledge-ollama.mjs';
import { inspectLocalOllama } from '../models/ollama-backend.mjs';
import { defaultOllamaModel as model } from '../models/local-model-profile.mjs';
import { ollamaMemoryPlan } from '../models/ollama-resource.mjs';

async function snapshot() {
  const { models } = await inspectLocalOllama('ps');
  return { freeBytes:freemem(), resident:models.map(({ name, size, size_vram, context_length }) =>
    ({ name, size, size_vram, context_length })) };
}

async function run(label, invoke, cancel = false) {
  const before = await snapshot();
  const controller = new AbortController();
  let telemetry, outcome, timer;
  const started = performance.now();
  const options = { model, signal:controller.signal, remaining:() => 55_000 - (performance.now() - started),
    reportResources:report => { telemetry = report; },
    ...(cancel && { onDispatch:() => { timer = setTimeout(() => controller.abort(), 250); } }) };
  try {
    outcome = { schemaValid:true, ...await invoke(options) };
  } catch (error) {
    outcome = { code:controller.signal.aborted ? 'caller-cancelled' : error.code ?? error.message,
      schemaValid:telemetry?.outcome === 'http-response' ? false : null };
  } finally { clearTimeout(timer); }
  const wallMs = performance.now() - started;
  console.log(JSON.stringify({ label, before, telemetry, outcome, wallMs, after:await snapshot() }));
  return outcome;
}

async function pilot() {
  const knowledgeOnly = process.argv[2] === 'knowledge-only';
  const [{ version }, tags, ps] = await Promise.all(['version','tags','ps'].map(route => inspectLocalOllama(route)));
  const freeBytes = freemem();
  const plan = ollamaMemoryPlan(tags, ps, model, { num_ctx:knowledgeOnly ? 4096 : 2048 });
  console.log(JSON.stringify({ label:'preflight', version, model, freeBytes, installedBytes:plan.installedBytes,
    requiredBytes:plan.requiredBytes, resident:ps.models.map(row => row.name) }));
  if (ps.models.length || freeBytes < plan.requiredBytes) return;
  const select = async options => {
    const result = await answerFromKnowledge('How often does QuartzProtocol retry?', [
      { reference:1, title:'QuartzProtocol', verification:'observed', excerpt:'QuartzProtocol retries twice, with a 5-second interval.' }
    ], options);
    return { references:result.references };
  };
  if (knowledgeOnly) {
    if ((await run('knowledge-cold', select)).schemaValid) await run('knowledge-cancel', select, true);
    return;
  }
  const intent = (label, question, cancel) => run(label, async options =>
    ({ intent:(await createPcIntentOllama(options)(question)).intent }), cancel);
  if (!(await intent('intent-cold', cases.L02.questions[0])).schemaValid) return;
  if (!(await intent('intent-warm', cases.L02.questions[1])).schemaValid) return;
  const project = await conversation({ question:'Chẩn đoán dự án "LFixture" bị lỗi.' });
  const offline = await conversation({ question:cases.L06.questions[0], session:project.session }, { structured:true });
  const input = diagnosticReasoningInput(offline.session.task.data, offline.result);
  const reasoning = await run('diagnostic-reasoning', async options => {
    const { proposal } = await chooseDiagnosticCheck(input, options);
    const checked = checkedDiagnosticProposal(proposal, input);
    return { useful:Boolean(checked), schemaValid:checked ? true : null, check:checked?.check };
  });
  if (reasoning.code) return;
  const knowledge = await run('knowledge-selection', select);
  if (!knowledge.schemaValid) return;
  await intent('intent-cancel', cases.L02.questions[2], true);
}

try { await pilot(); }
catch (error) {
  console.log(JSON.stringify({ label:'stopped', freeBytes:freemem(), code:error.code ?? error.message }));
  process.exitCode = 1;
}
