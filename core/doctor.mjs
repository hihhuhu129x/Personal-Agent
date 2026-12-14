import { get } from 'node:http';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { readBoundedFile, resolveLocalDirectory } from '../tools/github-agent.mjs';
import { readKnowledge } from './knowledge/store.mjs';
import { resolveOllamaModel, sameOllamaModel } from '../models/local-model-profile.mjs';

export async function readAgentVersion(root) {
  const data = await readBoundedFile(path.join(root, 'package.json'), 16 * 1024);
  if (data.status !== 'ok') throw new Error('invalid-config');
  const config = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data.buffer));
  if (config?.name !== 'personal-agent' || !/^\d+\.\d+\.\d+$/.test(config.version)
    || config.type !== 'module' || config.engines?.node !== '>=22') throw new Error('invalid-config');
  return config.version;
}

// Trusted host input for fixtures. The CLI always uses the fixed loopback default.
export async function probeOllama(port = 11434, configured, parent) {
  let selected;
  try { selected = resolveOllamaModel(configured); } catch { return 'invalid-model-config'; }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError('Cổng loopback không hợp lệ.');
  const local = AbortSignal.timeout(2000);
  const signal = parent ? AbortSignal.any([local, parent]) : local;
  if (signal.aborted) return 'unavailable';
  return new Promise(resolve => {
    const req = get({ hostname: '127.0.0.1', port, path: '/api/tags', agent: false, signal }, async response => {
      try {
        if (response.statusCode !== 200) {
          response.destroy();
          return resolve('unexpected-response');
        }
        const chunks = [];
        let bytes = 0;
        for await (const chunk of response) {
          bytes += chunk.length;
          if (bytes > 128 * 1024) throw new Error();
          chunks.push(chunk);
        }
        if (!response.complete) throw new Error();
        const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
        if (!Array.isArray(body?.models) || !body.models.every(item => typeof item?.name === 'string')) throw new Error();
        const installed = body.models.some(model => sameOllamaModel(model.name, selected)
          && !model.remote_host && !model.remote_model);
        resolve(installed ? 'ready' : 'model-missing');
      } catch {
        resolve(signal.aborted ? 'unavailable' : 'unexpected-response');
      }
    });
    req.once('error', () => resolve('unavailable'));
  });
}

async function memoryStatus(root) {
  try {
    const parent = await resolveLocalDirectory(path.join(root, 'memory'));
    const directory = await resolveLocalDirectory(path.join(parent, 'knowledge'));
    await lstat(path.join(directory, 'records.json'));
    // The store validates the entire snapshot before filtering by scope.
    await readKnowledge({ root: parent, scope: 'doctor' });
    return 'ready';
  } catch (error) {
    return error.code === 'ENOENT' ? 'missing' : 'invalid';
  }
}

export async function checkAgent(root, backend, probe = probeOllama) {
  let version = null;
  try { version = await readAgentVersion(root); } catch { /* Report a fixed configuration status. */ }
  const node = { version: process.versions.node, supported: Number(process.versions.node.split('.')[0]) >= 22 };
  return {
    version, node, config: version ? 'ready' : 'invalid', memory: await memoryStatus(root),
    backend, ollama: backend === 'mock' ? 'not-enabled' : await probe()
  };
}
