import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fixtureRam, withOllamaMetadata } from './fixtures/ollama.mjs';
import { test } from 'node:test';
import { defaultOllamaModel, resolveOllamaModel } from '../models/local-model-profile.mjs';
import { createOllamaBackend } from '../models/ollama-backend.mjs';
import { createPcIntentOllama } from '../models/pc-intent-ollama.mjs';
import { probeOllama } from '../core/doctor.mjs';

test('host model profiles preserve Qwen3 and reject names outside the local list', () => {
  assert.equal(defaultOllamaModel, 'qwen3:4b-instruct');
  assert.equal(resolveOllamaModel('qwen3:1.7b-q4_k_m'), 'qwen3:1.7b-q4_K_M');
  for (const value of ['', 'https://example.invalid', 'qwen3:cloud', 'chosen-by-model', null]) {
    assert.throws(() => resolveOllamaModel(value), TypeError);
    assert.throws(() => createPcIntentOllama({ model: value }), TypeError);
    assert.throws(() => createOllamaBackend({ model: value }), TypeError);
  }
});

test('one explicit profile is used by both Ollama adapters and status without a tool grant', async t => {
  const model = 'qwen3.5:4b-q4_K_M';
  const seen = [];
  const server = createServer(withOllamaMetadata(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    seen.push(body);
    const content = seen.length === 1 ? '{"intent":"checkup"}' : '{"type":"final","text":"Chưa có dữ kiện."}';
    res.end(JSON.stringify({ model: model.toLowerCase(), done: true, done_reason: 'stop',
      message: { role: 'assistant', content }, prompt_eval_count: 8, eval_count: 9, eval_duration: 80000 }));
  }, model.toLowerCase()));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const endpoint = 'http://127.0.0.1:' + port;
  assert.equal(await probeOllama(port, model), 'ready');
  assert.equal((await createPcIntentOllama({ endpoint, model, readAvailableBytes:fixtureRam })('Xem máy chạy có ổn không')).intent, 'checkup');
  const answer = await createOllamaBackend({ endpoint, model, readAvailableBytes:fixtureRam }).next({ task: 'summary', tools: [], observations: [] },
    { signal: new AbortController().signal });
  assert.equal(answer.type, 'final');
  assert.equal(seen.length, 2);
  assert.ok(seen.every(body => body.model === model && !Object.hasOwn(body, 'tools')));
});
