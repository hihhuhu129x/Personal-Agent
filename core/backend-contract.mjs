import { exactKeys } from './tool-contract.mjs';

const statuses = new Map([
  ['duplicate-tool', 'rejected'],
  ['insufficient-evidence', 'rejected'],
  ['invalid-backend-action', 'rejected'],
  ['invalid-tool-arguments', 'rejected'],
  ['unknown-tool', 'rejected'],
  ['ollama-context-limit', 'context-limit'],
  ['ollama-deadline', 'failed'],
  ['ollama-ram', 'failed'],
  ['ollama-metadata', 'failed'],
  ['ollama-busy', 'failed'],
  ['ollama-timeout', 'failed'],
  ['ollama-admission', 'failed'],
  ['ollama-http-error', 'failed'],
  ['ollama-invalid-json', 'failed'],
  ['ollama-invalid-response', 'failed'],
  ['ollama-model-unavailable', 'failed'],
  ['ollama-output-limit', 'failed'],
  ['ollama-response-interrupted', 'failed'],
  ['ollama-unavailable', 'failed']
]);

// Only the host-side adapter can opt into accounting at HTTP dispatch.
export const accountsForDispatch = Symbol('accountsForDispatch');

export class BackendError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function backendFailure(error) {
  if (error instanceof BackendError && statuses.has(error.code)) {
    return { status: statuses.get(error.code), code: error.code };
  }
  return { status: 'failed', code: 'backend-error' };
}

export function isFinalAction(action) {
  return exactKeys(action, ['type', 'text']) && action.type === 'final'
    && typeof action.text === 'string' && Boolean(action.text.trim()) && Buffer.byteLength(action.text) <= 4096;
}

export function isToolAction(action) {
  return exactKeys(action, ['type', 'name', 'args']) && action.type === 'tool' && typeof action.name === 'string';
}
