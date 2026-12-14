import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { exactKeys, isRecord } from './tool-contract.mjs';
import { desktopOllama } from '../models/local-model-profile.mjs';

export const sessionMs = 300_000;
export const askDeadlineMs = 55_000;
export const stepLimit = 6;
export const unboundRepository = '0'.repeat(24);
export const desktopTaskEnabled = /^[a-f\d]{64}$/u.test(process.env.PA_DESKTOP_TASK_KEY ?? '');
const secret = desktopTaskEnabled ? Buffer.from(process.env.PA_DESKTOP_TASK_KEY, 'hex') : randomBytes(32);
delete process.env.PA_DESKTOP_TASK_KEY;

const enums = {
  status: ['clarify', 'completed', 'partial', 'unavailable', 'failed'],
  stepStatus: ['completed', 'partial', 'not-run', 'failed', 'unavailable', 'cancelled', 'proposed', 'rejected', 'blocked'],
  fact: ['ram', 'cpu'],
  event: ['open', 'reported-resolved', 'verified-resolved', 'corrected', 'unclear'],
  kind: ['system', 'application', 'exit', 'unspecified'],
  detail: ['host', 'port', 'node', 'runtime', 'module', 'path', 'workspace', 'operation'],
  next: ['details', 'listener', 'runtime', 'manifest', 'more', 'none']
};
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const limit = 1400;
const emptyProof = '0'.repeat(64);
const text = (s, limit) => typeof s === 'string' && s.length > 0 && Buffer.byteLength(s) <= limit
  && !/[\p{Cc}\p{Cf}]/u.test(s);
const count = (n, limit) => Number.isSafeInteger(n) && n >= 0 && n <= limit;
const signature = (task, context, followUp) => createHmac('sha256', secret)
  .update(JSON.stringify([task, context ?? null, followUp ?? null])).digest('hex');

export function validTaskEnvelope(envelope) {
  return isRecord(envelope) && exactKeys(envelope, ['data', 'proof']) && isRecord(envelope.data)
    && bytes(envelope) <= limit && typeof envelope.proof === 'string' && /^[a-f\d]{64}$/u.test(envelope.proof);
}

function validEvent(event, turn) {
  if (!exactKeys(event, ['id','code','kind','source','turn','status','facts',
    ...['change','signal'].filter(key => Object.hasOwn(event, key))])
    || !/^e[1-9]\d{0,15}(?:-[1-4])?$/u.test(event.id) || typeof event.code !== 'string'
    || !/^(?:[A-Z][A-Z\d_]{1,47}|-?\d{1,10}|util[.]isDate)$/u.test(event.code) || !enums.kind.includes(event.kind)
    || event.source !== 'user' || !count(event.turn, turn) || event.turn < 1 || !enums.event.includes(event.status)
    || !Array.isArray(event.facts) || event.facts.length > enums.detail.length) return false;
  const inferred = { MODULE_NOT_FOUND: 'Cannot find module', EBADENGINE: 'Unsupported engine' };
  if (Object.hasOwn(event, 'signal') && (!Object.hasOwn(inferred, event.code) || inferred[event.code] !== event.signal
    || event.kind !== 'application')) return false;
  const changed = ['reported-resolved', 'verified-resolved', 'corrected'].includes(event.status);
  if (changed !== Object.hasOwn(event, 'change') || changed && (!Array.isArray(event.change) || event.change.length !== 2
    || event.change[0] !== (event.status === 'verified-resolved' ? 'tool' : 'user') || !count(event.change[1], turn)
    || event.change[1] < event.turn)) return false;
  return event.facts.every((fact, i) => Array.isArray(fact) && fact.length === 3 && enums.detail.includes(fact[0])
    && event.facts.findIndex(item => item?.[0] === fact[0]) === i && count(fact[1], turn)
    && fact[1] >= (fact[0] === 'workspace' ? 1 : event.turn)
    && text(fact[2], 140) && (fact[0] !== 'port' || /^[1-9]\d{0,4}$/u.test(fact[2]) && Number(fact[2]) <= 65535));
}

function validTask(data, now) {
  if (!exactKeys(data, ['v','id','mode','scope','goal','turn','at','expires','reads','models','facts','status','next','steps',
    'hypotheses','missing','toolAt','events','active',
    ...['environment','repository','review'].filter(key => isRecord(data) && Object.hasOwn(data, key))])
    || data.v !== 3 || typeof data.id !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/u.test(data.id)
    || !['pc','project','review','personal-tasks','memory'].includes(data.mode)
    || !text(data.scope, data.mode === 'review' ? 512 : 120) || !text(data.goal, 70) || !count(data.turn, Number.MAX_SAFE_INTEGER)
    || !Number.isSafeInteger(data.at) || data.at > now || data.expires !== data.at + sessionMs || data.expires <= now
    || !count(data.reads, 12) || !count(data.models, 3) || !enums.status.includes(data.status) || !enums.next.includes(data.next)
    || !Array.isArray(data.facts) || data.facts.length > (data.mode === 'pc' ? 2 : 0)
    || !Array.isArray(data.events) || data.events.length > (data.mode === 'project' ? 4 : 0)
    || !data.events.every(event => isRecord(event) && validEvent(event, data.turn))
    || !Array.isArray(data.steps) || data.steps.length > 6
    || !Array.isArray(data.hypotheses) || data.hypotheses.length > 2
    || !Array.isArray(data.missing) || data.missing.length > 3 || !data.missing.every(item => text(item, 24))
    || (Object.hasOwn(data, 'environment') && (data.mode !== 'project' || !validEnvironment(data.environment, data.turn)))
    || (Object.hasOwn(data, 'repository') && (data.mode !== 'project' || typeof data.repository !== 'string'
      || !/^[a-f\d]{24}$/u.test(data.repository)))
    || (Object.hasOwn(data, 'review') && (data.mode !== 'review' || !exactKeys(data.review, ['identity','at'])
      || typeof data.review.identity !== 'string' || !/^[a-f\d]{64}$/u.test(data.review.identity)
      || !Number.isSafeInteger(data.review.at) || data.review.at <= 0 || data.review.at > data.at)))
    return false;
  const ids = new Set();
  for (const event of data.events) {
    if (ids.has(event.id)) return false;
    ids.add(event.id);
  }
  if (data.active !== null && !ids.has(data.active)) return false;
  for (const fact of data.facts) {
    if (!Array.isArray(fact) || fact.length !== 4
      || !enums.fact.includes(fact[0]) || ids.has(fact[0]) || fact[1] !== 'tool'
      || !count(fact[2], data.turn) || !text(fact[3], 140)) return false;
    ids.add(fact[0]);
  }
  if (!data.steps.every(step => Array.isArray(step) && step.length === 2 && text(step[0], 64)
    && enums.stepStatus.includes(step[1]))
    || !data.hypotheses.every(item => Array.isArray(item) && item.length === 2 && text(item[0], 40) && ids.has(item[1])))
    return false;
  return exactKeys(data.toolAt, data.facts.map(fact => fact[0])) && Object.values(data.toolAt)
    .every(at => Number.isSafeInteger(at) && at > 0 && at <= data.at);
}

function validEnvironment(environment, turn) {
  return isRecord(environment) && Object.keys(environment).length > 0
    && Object.entries(environment).every(([key, fact]) => ['runtime','operation'].includes(key)
      && Array.isArray(fact) && fact.length === 3 && fact[0] === 'user' && count(fact[1], turn) && fact[1] > 0
      && text(fact[2], 70) && (key !== 'runtime' || /^\d{1,3}(?:[.]\d{1,3}){0,2}$/u.test(fact[2])));
}

export function recoverTask(envelope, now, context, followUp) {
  if (!validTaskEnvelope(envelope) || !validTask(envelope.data, now)
    || !timingSafeEqual(Buffer.from(signature(envelope.data, context, followUp), 'hex'), Buffer.from(envelope.proof, 'hex'))) return null;
  const { data } = envelope;
  const fresh = structuredClone(data);
  for (const id of Object.keys(data.toolAt).filter(id => now - data.toolAt[id] >= sessionMs)) {
    fresh.facts = fresh.facts.filter(fact => fact[0] !== id);
    fresh.hypotheses = fresh.hypotheses.filter(entry => entry[1] !== id);
    delete fresh.toolAt[id];
  }
  return fresh;
}

export function newTask(mode, scope) {
  return { v: 3, id: randomUUID(), mode, scope, goal: mode === 'pc' ? 'Chẩn đoán Windows' : 'Chẩn đoán dự án',
    turn: 0, at: 0, expires: 0, reads: 0, models: 0, facts: [], status: 'clarify', next: 'details', steps: [],
    hypotheses: [], missing: [], toolAt: {}, events: [], active: null };
}

export function taskFact(task, id, source, value) {
  task.facts = [...task.facts.filter(fact => fact[0] !== id), [id, source, task.turn, value]];
}

export function retireHistory(task) {
  const index = task.events.findIndex(event => event.id !== task.active
    && ['reported-resolved', 'verified-resolved', 'corrected'].includes(event.status));
  if (index < 0) return false;
  const [event] = task.events.splice(index, 1);
  task.hypotheses = task.hypotheses.filter(([, id]) => id !== event.id);
  return true;
}

export function compactTask(task, now) {
  const data = structuredClone(task);
  data.at = now;
  data.expires = now + sessionMs;
  const tooBig = () => bytes({ data, proof: emptyProof }) > limit;
  for (const group of [data.steps, data.hypotheses, data.missing])
    while (group.length && tooBig()) group.shift();
  while (tooBig() && retireHistory(data)) { /* only closed history can be removed */ }
  return !tooBig() && validTask(data, now) ? data : null;
}

export function taskEnvelope(task, now, context, followUp) {
  const data = compactTask(task, now);
  return data && { data, proof: signature(data, context, followUp) };
}

export function turnBudget(task, signal, remaining = () => Infinity) {
  let steps = 0, reads = 0, models = 0, reasoning = 0, reason, modelBlocked = false;
  const canSpend = (kind = 'read') => {
    if (signal?.aborted) return false;
    const minimum = kind === 'reasoning' ? desktopOllama.reasoningMinimumMs : kind === 'model' ? 0 : 25;
    if (remaining() < minimum) {
      if (kind !== 'reasoning' || remaining() < 25) reason = 'time-budget';
      return false;
    }
    if (kind === 'step' && steps >= stepLimit) { reason = 'step-budget'; return false; }
    if (kind === 'read' && (reads >= 6 || task?.reads >= 12)) { reason = 'read-budget'; return false; }
    if (['model','reasoning'].includes(kind)
      && (modelBlocked || models >= 2 || kind === 'reasoning' && (reasoning >= 1 || task?.models >= 3))) {
      reason = 'model-budget';
      return false;
    }
    return true;
  };
  const charge = kind => {
    if (kind === 'step') steps++;
    else if (kind === 'read') {
      reads++;
      if (task) task.reads++;
    } else {
      models++;
      if (kind === 'reasoning') {
        reasoning++;
        if (task) task.models++;
      }
    }
  };
  const spend = (kind = 'read') => {
    if (!canSpend(kind)) return false;
    charge(kind);
    return true;
  };
  const canDispatchModel = (kind, minimum) => remaining() >= minimum && steps < stepLimit && canSpend(kind);
  const dispatchModel = (kind, minimum) => {
    if (!canDispatchModel(kind, minimum)) return false;
    charge('step');
    charge(kind);
    return true;
  };
  return { spend, canSpend, canDispatchModel, dispatchModel, remaining, attach(value) { task = value; },
    blockModel() { modelBlocked = true; },
    get steps() { return steps; }, get reads() { return reads; }, get models() { return models; }, get reason() { return reason; } };
}
