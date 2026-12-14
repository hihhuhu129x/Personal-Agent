import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';

export const fixtureModel = 'qwen3:4b-instruct';
export const fixtureRam = () => 12 * 1024 ** 3;
export const installedModel = (name = fixtureModel) => ({ name, size:2_497_293_803, digest:'a'.repeat(64) });
export const jsonReply = (response, body) => response.writeHead(200, { 'Content-Type':'application/json' }).end(JSON.stringify(body));

export function withOllamaMetadata(chat, model = fixtureModel) {
  return (request, response) => {
    if (request.url === '/api/chat') return chat(request, response);
    assert.equal(request.method, 'GET');
    assert.ok(['/api/tags','/api/ps'].includes(request.url));
    jsonReply(response, { models:request.url === '/api/tags' ? [installedModel(model)] : [] });
  };
}

export async function serveOllama(t, handle) {
  const server = createServer(handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return 'http://127.0.0.1:' + server.address().port;
}
