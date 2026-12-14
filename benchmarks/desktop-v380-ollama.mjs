import { createServer, get } from 'node:http';
import { once } from 'node:events';
import { freemem } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cases } from './desktop-v380-fixture.mjs';

const source = pathToFileURL(resolve(process.argv[2] ?? '.')).href + '/';
const variant = process.argv[3] ?? 'baseline';
const { createOllamaChatTransport } = await import(source + 'models/ollama-backend.mjs');
const { inspectLocalOllama } = await import('./../models/ollama-backend.mjs');
const { localOllamaModels, sameOllamaModel } = await import(source + 'models/local-model-profile.mjs');
const { createPcIntentOllama } = await import(source + 'models/pc-intent-ollama.mjs');
const { chooseDiagnosticCheck, answerFromKnowledge } = await import(source + 'models/knowledge-ollama.mjs');
const { conversation } = await import(source + 'core/desktop-bridge.mjs');
const { diagnosticReasoningInput, checkedDiagnosticProposal } = await import(source + 'core/problem-diagnosis.mjs');
const send = createOllamaChatTransport();
const limit = 768 * 1024 ** 2;
const round = value => Math.round(value * 10) / 10;
const ms = value => Number.isFinite(value) ? round(value / 1e6) : 'unavailable';
const tps = (count, duration) => duration > 0 ? round(count * 1e9 / duration) : 'unavailable';
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 'unavailable';
const failureCodes = new Set(['pc-model-timeout','pc-model-unavailable','pc-model-invalid','pc-model-budget',
  'diagnostic-model-budget','diagnostic-invalid-answer','knowledge-timeout','knowledge-model-unavailable',
  'knowledge-invalid-answer','knowledge-context-limit']);
const status = () => new Promise(resolve => {
  const request = get('http://127.0.0.1:11434/api/ps', { agent:false, signal:AbortSignal.timeout(2000) }, async res => {
    try {
      let body = '';
      for await (const chunk of res) {
        body += chunk;
        if (body.length > 16_384) throw Error();
      }
      resolve(JSON.parse(body).models.map(({ name, size, size_vram, context_length }) =>
        ({ name:localOllamaModels.find(model => sameOllamaModel(name, model)) ?? 'outside-profile',
          size:count(size), size_vram:count(size_vram), context_length:count(context_length) })));
    } catch { resolve('unavailable'); }
  });
  request.on('error', () => resolve('unavailable'));
});

// Relay the adapter's exact payload through the production loopback transport.
// Client close cancels the relay's HTTP request. Runner termination is unobserved.
let sample;
const server = createServer(async (request, response) => {
  const active = sample;
  const controller = new AbortController();
  response.on('close', () => controller.abort());
  if (request.method === 'GET' && ['/api/tags','/api/ps'].includes(request.url)) {
    try {
      const data = await inspectLocalOllama(request.url.slice(5), undefined,
        AbortSignal.any([controller.signal, AbortSignal.timeout(1000)]));
      response.writeHead(200, { 'Content-Type':'application/json' }).end(JSON.stringify(data));
    } catch { if (!response.destroyed) response.writeHead(503).end(); }
    return;
  }
  let body = '';
  for await (const chunk of request) body += chunk;
  const { model, messages, format, options, keep_alive:keepAlive } = JSON.parse(body);
  Object.assign(active, { model, options, keepAlive, requestBytes:Buffer.byteLength(body),
    messageBytes:messages.reduce((sum, message) => sum + Buffer.byteLength(message.content), 0),
    schemaBytes:Buffer.byteLength(JSON.stringify(format)), prepareAndRelayMs:round(performance.now() - active.started) });
  try {
    const data = await send(body, controller.signal);
    let json = false;
    try { JSON.parse(data.message?.content); json = true; } catch {}
    Object.assign(active, { observedModel:sameOllamaModel(data.model, model) ? model : 'mismatch',
      finish:['stop','length'].includes(data.done_reason) ? data.done_reason : 'unavailable', json, loadMs:ms(data.load_duration),
      promptTokens:count(data.prompt_eval_count), promptMs:ms(data.prompt_eval_duration),
      promptTps:tps(data.prompt_eval_count, data.prompt_eval_duration), outputTokens:count(data.eval_count),
      evalMs:ms(data.eval_duration), outputTps:tps(data.eval_count, data.eval_duration) });
    response.writeHead(200, { 'Content-Type':'application/json' }).end(JSON.stringify(data));
  } catch {
    if (!response.destroyed) response.writeHead(503).end();
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const endpoint = 'http://127.0.0.1:' + server.address().port;

async function run(label, invoke, cancelMs) {
  if (freemem() < limit) throw Error('low-available-ram');
  const before = await status();
  const controller = new AbortController();
  const cancel = cancelMs && setTimeout(() => controller.abort('test-cancellation'), cancelMs);
  sample = { variant, label, before, started:performance.now(), minFreeMiB:Math.round(freemem()/1024**2) };
  const pressure = setInterval(() => {
    const available = freemem();
    sample.minFreeMiB = Math.min(sample.minFreeMiB, Math.round(available / 1024**2));
    if (available < limit) controller.abort('low-available-ram');
  }, 250);
  try { sample.outcome = await invoke({ endpoint, signal:controller.signal }); }
  catch (error) {
    const code = error.code ?? error.message;
    sample.outcome = controller.signal.aborted ? controller.signal.reason
      : error.name === 'AbortError' || error.name === 'TimeoutError' ? 'timeout'
        : error.name === 'SyntaxError' ? 'invalid-json' : failureCodes.has(code) ? code : 'transport-or-adapter-error';
  } finally { clearTimeout(cancel); clearInterval(pressure); }
  const { started, ...record } = sample;
  console.log(JSON.stringify({ loadMs:'unavailable', promptTokens:'unavailable', promptMs:'unavailable',
    promptTps:'unavailable', outputTokens:'unavailable', evalMs:'unavailable', outputTps:'unavailable',
    json:'unavailable', ...record, wallMs:round(performance.now() - started), after:await status() }));
}

try {
  const selected = await conversation({ question:'Chẩn đoán dự án "LFixture" bị lỗi.' });
  const inputs = await Promise.all(cases.L06.questions.map(async question => {
    const offline = await conversation({ question, session:selected.session }, { structured:true });
    return diagnosticReasoningInput(offline.session.task.data, offline.result);
  }));
  const configured = process.env.PERSONAL_AGENT_OLLAMA_MODEL ?? 'qwen3:4b-instruct';
  const intent = (label, question, cancelMs) => run(label, async ({ endpoint, signal }) =>
    (await createPcIntentOllama({ endpoint, signal, model:configured })(question)).intent, cancelMs);
  const reason = (label, index) => run(label, async options => {
    const { proposal } = await chooseDiagnosticCheck(inputs[index], options);
    const checked = checkedDiagnosticProposal(proposal, inputs[index]);
    return { valid:Boolean(checked), check:checked?.check, evidence:checked?.evidence };
  });
  const query = 'How does QuartzProtocol retry?';
  const lookup = () => run('knowledge-cost', async options => {
    const result = await answerFromKnowledge(query, [
      { reference:1, title:'QuartzProtocol', verification:'verified', excerpt:'QuartzProtocol retries twice after a socket closes.' }
    ], options);
    return { status:result.status ?? (result.references.length ? 'selection' : 'insufficient'), references:result.references };
  });
  if (process.argv[4] === 'knowledge-only') {
    await lookup();
  } else if (process.argv[4] === 'reason-first') {
    await reason('reason-initial', 0);
    await reason('reason-consecutive', 1);
    await intent('intent-after-reason', cases.L02.questions[1]);
    await reason('reason-after-intent', 2);
  } else if (variant === 'baseline' || variant === 'candidate') {
    await intent('intent-initial', cases.L02.questions[0]);
    await intent('intent-warm', cases.L03.questions[1]);
    await reason('reason-after-intent-1', 0);
    await reason('reason-consecutive', 1);
    await intent('intent-after-reason', cases.L02.questions[1]);
    await reason('reason-after-intent-2', 2);
    await reason('reason-consecutive-2', 3);
    await reason('reason-consecutive-3', 4);
    await intent('intent-cancel', cases.L02.questions[2], 200);
    if (configured === 'qwen3:4b-instruct') await lookup();
  } else {
    await intent('intent-initial', cases.L02.questions[0]);
    await reason('reason-after-intent-1', 0);
    await reason('reason-consecutive', 1);
  }
} finally {
  server.close();
  await once(server, 'close');
}
