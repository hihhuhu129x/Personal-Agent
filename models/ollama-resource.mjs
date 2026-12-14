import { freemem } from 'node:os';
import { BackendError } from '../core/backend-contract.mjs';
import { resolveOllamaModel, sameOllamaModel } from './local-model-profile.mjs';

const mib = 1024 ** 2;
export const ollamaRamFloor = 768 * mib;
const metadataTimeoutMs = 1000;
const sampleMs = 100;
let active = false;

function available(readAvailableBytes) {
  const bytes = readAvailableBytes();
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new BackendError('ollama-ram');
  return bytes;
}

function modelRows(response) {
  if (!Array.isArray(response?.models) || response.models.some(row => !row || typeof row.name !== 'string'))
    throw new BackendError('ollama-metadata');
  return response.models;
}

function findModel(rows, model) {
  const matches = rows.filter(row => sameOllamaModel(row.name, model));
  if (matches.length > 1) throw new BackendError('ollama-metadata');
  return matches[0];
}

export function ollamaMemoryPlan(tags, ps, model, options) {
  const installed = findModel(modelRows(tags), model);
  if (!installed || installed.remote_host || installed.remote_model) throw new BackendError('ollama-model-unavailable');
  if (!Number.isSafeInteger(installed.size) || installed.size <= 0 || !/^[a-f0-9]{64}$/iu.test(installed.digest))
    throw new BackendError('ollama-metadata');
  const resident = findModel(modelRows(ps), model);
  const context = options?.num_ctx;
  if (!Number.isSafeInteger(context) || context < 1 || context > 4096) throw new BackendError('ollama-metadata');
  const warm = resident?.digest === installed.digest && resident.context_length === context
    && Number.isSafeInteger(resident.size) && resident.size > 0
    && Number.isSafeInteger(resident.size_vram) && resident.size_vram >= 0 && resident.size_vram <= resident.size
    && (options.num_gpu !== 0 || resident.size_vram === 0);
  // File size is a proxy. Reserve load overhead and context headroom even when
  // all or part of the model is offloaded, and charge cold for ambiguous reuse.
  const contextHeadroom = Math.ceil(context / 2048) * 256 * mib;
  const headroom = warm ? 512 * mib : 1024 * mib + Math.ceil(installed.size * 1.25);
  const requiredBytes = ollamaRamFloor + contextHeadroom + headroom;
  if (!Number.isSafeInteger(requiredBytes)) throw new BackendError('ollama-metadata');
  return { residency: warm ? 'warm' : resident ? 'unknown' : 'cold', requiredBytes, installedBytes:installed.size };
}

export const isOllamaResourceBlock = code => ['ollama-ram', 'ollama-metadata', 'ollama-busy'].includes(code);

// The slot covers metadata and HTTP in this Node process. Closing a socket
// releases the local slot without proving that an Ollama runner has stopped.
export async function guardedOllamaChat(body, caller, { metadata, post, readAvailableBytes = freemem,
  remaining = () => Infinity, minimumMs = 0, timeoutMs, admit, onDispatch, onResourceBlock, reportResources } = {}) {
  const started = performance.now();
  const checkTime = () => {
    caller?.throwIfAborted();
    const left = remaining();
    if (left <= 0 || left < minimumMs) throw new BackendError('ollama-deadline');
  };
  let acquired = false, controller, timer, monitor, resourceReport;
  try {
    checkTime();
    if (active) throw new BackendError('ollama-busy');
    active = acquired = true;
    const { model:name, options, keep_alive:keepAlive } = JSON.parse(body);
    if (typeof name !== 'string') throw new BackendError('ollama-model-unavailable');
    const model = resolveOllamaModel(name);
    const initialBytes = available(readAvailableBytes);
    resourceReport = { model, context:options?.num_ctx, keepAlive, initialBytes, minimumObservedBytes:initialBytes, dispatched:false };
    if (initialBytes <= ollamaRamFloor) throw new BackendError('ollama-ram');
    controller = new AbortController();
    const signal = caller ? AbortSignal.any([caller, controller.signal]) : controller.signal;
    timer = setTimeout(() => controller.abort(new BackendError('ollama-metadata')), metadataTimeoutMs);
    let plan;
    try {
      const [tags, ps] = await Promise.all([metadata('tags', signal), metadata('ps', signal)]);
      plan = ollamaMemoryPlan(tags, ps, model, options);
    } catch (error) {
      caller?.throwIfAborted();
      checkTime();
      if (['ollama-model-unavailable', 'ECONNREFUSED'].includes(error.code))
        throw new BackendError('ollama-model-unavailable');
      throw new BackendError('ollama-metadata');
    } finally {
      clearTimeout(timer);
      controller.abort(); // cancel a sibling metadata request on early failure
    }
    Object.assign(resourceReport, plan);
    const beforeBytes = available(readAvailableBytes);
    Object.assign(resourceReport, { beforeBytes, minimumObservedBytes:Math.min(initialBytes, beforeBytes) });
    checkTime();
    if (beforeBytes < plan.requiredBytes) throw new BackendError('ollama-ram');
    if (admit && !admit()) throw new BackendError('ollama-admission');
    controller = new AbortController();
    const inference = caller ? AbortSignal.any([caller, controller.signal]) : controller.signal;
    if (timeoutMs !== undefined) timer = setTimeout(() => controller.abort(new BackendError('ollama-timeout')), timeoutMs);
    const sample = () => {
      try {
        const bytes = available(readAvailableBytes);
        resourceReport.minimumObservedBytes = Math.min(resourceReport.minimumObservedBytes, bytes);
        if (bytes <= ollamaRamFloor) throw new BackendError('ollama-ram');
      } catch {
        controller.abort(new BackendError('ollama-ram'));
      }
    };
    monitor = setInterval(sample, sampleMs);
    resourceReport.dispatched = true;
    const pending = post(body, inference);
    let response;
    try {
      onDispatch?.();
      response = await pending;
    } catch (error) {
      controller.abort(error);
      await pending.catch(() => {});
      throw error;
    }
    sample();
    inference.throwIfAborted();
    if (reportResources) {
      const ms = ns => Number.isSafeInteger(ns) && ns >= 0 ? ns / 1e6 : null;
      const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
      const promptMs = ms(response?.prompt_eval_duration);
      const generationMs = ms(response?.eval_duration);
      const promptTokens = count(response?.prompt_eval_count);
      const outputTokens = count(response?.eval_count);
      Object.assign(resourceReport, { loadMs:ms(response?.load_duration), promptMs, generationMs, promptTokens, outputTokens,
        promptTokensPerSecond:promptMs && promptTokens !== null ? 1000 * promptTokens / promptMs : null,
        outputTokensPerSecond:generationMs && outputTokens !== null ? 1000 * outputTokens / generationMs : null,
        responseModel:sameOllamaModel(response?.model, model) ? model : null, outcome:'http-response' });
    }
    return response;
  } catch (error) {
    const failure = caller?.aborted ? caller.reason : controller?.signal.reason instanceof BackendError
      ? controller.signal.reason : error;
    if (isOllamaResourceBlock(failure?.code)) onResourceBlock?.();
    if (resourceReport) resourceReport.outcome = caller?.aborted
      ? caller.reason?.name === 'TimeoutError' ? 'ollama-deadline' : 'ollama-cancelled'
      : typeof failure?.code === 'string' ? failure.code : 'ollama-unavailable';
    throw failure;
  } finally {
    clearTimeout(timer);
    clearInterval(monitor);
    if (acquired) active = false;
    if (resourceReport && reportResources) reportResources({ ...resourceReport,
      wallMs:performance.now() - started, afterBytes:readAvailableBytes() });
  }
}
