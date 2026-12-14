import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { explicitWindowsPath } from './desktop-path.mjs';
import { sensitiveKnowledge } from './knowledge/sensitive.mjs';
import { exactKeys } from './tool-contract.mjs';
import { win32 } from 'node:path';
import { diagnosticQuestion } from './problem-diagnosis.mjs';
import { memoryInstruction, memorySubject, validContextRetrieval } from './knowledge/personal-memory.mjs';
import { validTaskLookup } from './personal-task-intent.mjs';

const schemas = {
  cpu: [], ram: [], processes: [], apps: [], startup: [], health: [],
  volume: ['drive'], folder: ['folder'], 'large-files': ['folder'], 'process-memory': ['name'], environment: ['names'],
  memory: ['scope', 'query'], knowledge: ['query'], log: ['signature', 'query', 'inputDigest', 'incomplete'],
  runtime: ['scope'], documents: ['query'], model: ['query'], analyze: ['event'], map: ['event'],
  'personal-tasks': ['action','query']
};
const lookupTools = new Set(['memory', 'knowledge', 'log', 'runtime', 'documents', 'model', 'analyze', 'map','personal-tasks']);

export function obligation(tool, parameters = {}) {
  if (!Object.hasOwn(schemas, tool)) return null;
  const keys = [...schemas[tool]];
  if (['ram', 'cpu'].includes(tool) && Object.hasOwn(parameters, 'sample')) keys.push('sample');
  if (tool === 'large-files' && Object.hasOwn(parameters, 'thresholdBytes')) keys.push('thresholdBytes');
  if (keys.includes('folder') && Object.hasOwn(parameters, 'alternate')) keys.push('alternate');
  if (tool === 'memory' && Object.hasOwn(parameters, 'mode')) {
    if (parameters.category === undefined || !validContextRetrieval(parameters)) return null;
    keys.push('mode','category');
    if (parameters.mode === 'context') keys.push('attribute');
  }
  if (!exactKeys(parameters, keys)) return null;
  const p = Object.fromEntries(keys.map(key => [key, parameters[key]]));
  if (tool === 'personal-tasks' && !validTaskLookup(p)) return null;
  if (tool === 'environment' && !(Array.isArray(p.names) && p.names.length && p.names.length <= 5
    && p.names.every(n => ['node','npm','python','git','ollama'].includes(n))
    && new Set(p.names).size === p.names.length)) return null;
  if ('sample' in p && p.sample !== 'verification'
    || 'drive' in p && (typeof p.drive !== 'string' || !/^[A-Z]:$/u.test(p.drive))
    || 'folder' in p && (typeof p.folder !== 'string' || !explicitWindowsPath(p.folder)
      || /[\p{Cc}\p{Cf}]/u.test(p.folder) || sensitiveKnowledge(p.folder) || Buffer.byteLength(p.folder) > 512)
    || 'alternate' in p && !(typeof p.alternate === 'string' && explicitWindowsPath(p.alternate)
      && p.alternate !== p.folder && p.alternate === p.folder.replace(/[.!?]$/u, ''))
    || 'thresholdBytes' in p && !(Number.isSafeInteger(p.thresholdBytes) && p.thresholdBytes >= 0
      && p.thresholdBytes < Number.MAX_SAFE_INTEGER)
    || 'name' in p && (typeof p.name !== 'string' || !/^[a-z\d][a-z\d_.-]{0,59}$/u.test(p.name))
    || 'scope' in p && p.scope !== (tool === 'memory' ? 'personal' : 'agent')
    || 'event' in p && (typeof p.event !== 'string' || !/^e[1-9]\d{0,15}-[1-4]$/u.test(p.event))
    || 'inputDigest' in p && (typeof p.inputDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(p.inputDigest))
    || 'incomplete' in p && typeof p.incomplete !== 'boolean'
    || ['query', 'signature'].some(key => key in p && (typeof p[key] !== 'string' || !p[key].trim() && tool !== 'personal-tasks'
      || Buffer.byteLength(p[key]) > 512 || /[\p{Cc}\p{Cf}]/u.test(p[key]) || sensitiveKnowledge(p[key])))) return null;
  const id = tool + '-' + createHash('sha256').update(JSON.stringify(p)).digest('hex').slice(0, 24);
  return { id, tool, parameters: p };
}

export function validObligations(items) {
  return Array.isArray(items) && items.length > 0 && items.length <= 6 && new Set(items.map(o => o?.id)).size === items.length
    && items.every(o => !!o && o.parameters && isDeepStrictEqual(o, obligation(o.tool, o.parameters)));
}

export function validMeasurementObligations(items) {
  return validObligations(items) && items.every(item => !lookupTools.has(item.tool) && !('sample' in item.parameters));
}

export const compositeGoal = 'Tổng hợp chỉ đọc';
export const compositeTaskActions = Object.freeze(['today','overdue','upcoming','active','progress']);

export function validCompositeObligations(items) {
  if (!validObligations(items) || items.length > 4) return false;
  const tools = new Set(items.map(item => item.tool));
  const domains = Number(tools.has('ram') || tools.has('cpu')) + Number(tools.has('memory')) + Number(tools.has('personal-tasks'));
  return domains >= 2 && items.length === tools.size && items.every(({ tool,parameters }) => {
    const { query,action,mode,attribute } = parameters;
    if (query && (memoryInstruction(query) || /\b[a-z]:[\\/]|\\\\|:\/\/|[\x60]|&&|\|\||\$\(/iu.test(query))) return false;
    if (tool === 'memory') {
      if (parameters.scope !== 'personal' || query !== query.trim()) return false;
      if (mode === undefined) return Buffer.byteLength(query) <= 120;
      if (mode !== 'context' || attribute === 'task-goal') return false;
      if (attribute === 'terminal') return query === 'terminal';
      if (attribute === 'environment') return ['node','npm','python','git'].includes(query);
      return memorySubject(query) === query;
    }
    if (tool === 'personal-tasks') return compositeTaskActions.includes(action);
    return ['cpu','ram'].includes(tool) && exactKeys(parameters,[]);
  });
}

export function retrievalObligation(tool, plan) {
  const { query, log, memory } = plan;
  if (tool === 'memory' && memory !== undefined
    && !exactKeys(memory, memory?.mode === 'context' ? ['mode','category','attribute'] : ['mode','category'])) return null;
  return obligation(tool, tool === 'memory' ? { scope: 'personal', query, ...memory }
    : tool === 'log' ? { signature: log.signature, query, inputDigest: log.inputDigest, incomplete: log.unresolved }
    : tool === 'runtime' ? { scope: 'agent' } : { query });
}

export const memoryReceipt = parameters => parameters.mode ? parameters : { ...parameters, recall:true };

export function logTools(log) {
  return ['log', ...(!log.system ? ['runtime', ...(log.title === 'lỗi phần mềm' ? [] : ['documents'])] : [])];
}

const bytes = n => Number.isSafeInteger(n) && n >= 0;
const percent = n => Number.isFinite(n) && n >= 0 && n <= 100;

export const evidenceSource = tool => tool === 'log' ? 'user-log' : ['memory', 'documents', 'knowledge'].includes(tool)
  ? 'local-documents' : tool === 'model' ? 'model-interpretation' : 'host-tool';

const lookupPrefix = /^(?:(?:tra cứu|tra cuu) (?:kiến thức|kien thuc|tài liệu|tai lieu)|tham khảo|tham khao|find (?:references|documents))\s+/iu;
export const documentLookupQuery = query => query.replace(lookupPrefix, '').trim();

export function directoryEvidence(item, report, selectedFolder) {
  const p = item.parameters;
  if (![p.folder, p.alternate].filter(Boolean).includes(selectedFolder) || typeof report.directory !== 'string'
    || !explicitWindowsPath(report.directory) || /[\p{Cc}\p{Cf}]/u.test(report.directory)
    || win32.relative(selectedFolder, report.directory) !== ''
    || report.drive !== selectedFolder.slice(0, 2).toUpperCase() || report.limitations?.includes('scan-root-changed')) return false;
  if (item.tool === 'folder') return report.kind === 'pc-folder-usage'
    && report.interpretation === 'observed-logical-bytes' && bytes(report.observedBytes);
  return report.kind === 'pc-large-files' && report.interpretation === 'size-only'
    && report.thresholdBytes === p.thresholdBytes && Array.isArray(report.files)
    && report.files.every(f => typeof f?.path === 'string' && f.path && !win32.isAbsolute(f.path)
      && !f.path.includes(':') && !f.path.split(/[\\/]/u).includes('..') && bytes(f.bytes)
      && (p.thresholdBytes === undefined || f.bytes > p.thresholdBytes));
}

export function applyFileThreshold(report, thresholdBytes) {
  if (thresholdBytes === undefined || 'thresholdBytes' in report || !Array.isArray(report.files)) return report;
  // The adapter ranks the capped list by size before the host applies the cutoff.
  return { ...report, thresholdBytes, files: report.files.filter(f => !bytes(f?.bytes) || f.bytes > thresholdBytes) };
}
// Reports come from host adapters. The dispatch receipt binds arguments at the
// point of invocation. Fields echoed by a reader are checked independently.
export function measured(item, report, selectedFolder) {
  return !!report && ['ok', 'completed'].includes(report.status) && measurementFields(item, report, selectedFolder);
}

function measurementFields(item, report, selectedFolder) {
  const p = item.parameters;
  switch (item.tool) {
    case 'ram': return bytes(report.totalBytes) && report.totalBytes > 0 && bytes(report.availableBytes)
      && report.usedBytes === report.totalBytes - report.availableBytes && bytes(report.usedBytes);
    case 'cpu': return percent(report.utilizationPercent) && Number.isFinite(report.sampleMs) && report.sampleMs > 0;
    case 'volume': return report.drive === p.drive && bytes(report.freeBytes) && bytes(report.totalBytes)
      && report.totalBytes > 0 && report.freeBytes <= report.totalBytes;
    case 'folder':
    case 'large-files': return directoryEvidence(item, report, selectedFolder);
    case 'memory': return isDeepStrictEqual(memoryReceipt(p), Object.fromEntries(['scope','query','recall','mode','category','attribute']
      .filter(key => key in report).map(key => [key,report[key]])))
      && bytes(report.matches) && Array.isArray(report.noteIds) && report.noteIds.length === report.matches
      && report.noteIds.every(id => typeof id === 'string' && !!id)
      && (report.matches ? report.outcome === 'found' : report.outcome === 'not-found');
    case 'log': return report.query === p.query && report.signature === p.signature && report.inputDigest === p.inputDigest;
    case 'personal-tasks': return report.action === p.action && report.query === p.query && bytes(report.matches) && report.matches <= 128;
    case 'runtime': return report.scope === p.scope && typeof report.node === 'string';
    case 'knowledge': return report.query === p.query && (report.outcome === 'definition'
      ? report.matches === 0 : report.lookupQuery === documentLookupQuery(p.query) && bytes(report.matches) && report.matches > 0);
    case 'documents':
    case 'model': return report.query === p.query && bytes(report.matches) && report.matches > 0;
    case 'analyze':
    case 'map': return report.event === p.event && typeof report.identity === 'string' && /^[a-f\d]{24}$/u.test(report.identity)
      && validRepositoryCoverage(report.coverage) && (item.tool === 'map' ? typeof report.pathObserved === 'boolean'
        : typeof report.manifest === 'string' && Array.isArray(report.declaredIn)
          && report.declaredIn.every(key => ['dependencies','devDependencies','optionalDependencies','peerDependencies'].includes(key))
          && (report.nodeEngine === null || typeof report.nodeEngine === 'string' && Buffer.byteLength(report.nodeEngine) <= 120));
    case 'process-memory': return report.processName === p.name && bytes(report.matched)
      && bytes(report.privateBytes) && bytes(report.workingSetBytes);
    case 'processes': return Array.isArray(report.topCpu) && Array.isArray(report.topMemory);
    case 'apps': return Array.isArray(report.sources) && !!report.development;
    case 'startup': return Array.isArray(report.sources) && Array.isArray(report.entries);
    case 'environment': return p.names.every(name => report.observed?.includes(name));
    case 'health': return measured({tool:'cpu',parameters:{}}, report.measurements?.system?.cpu)
      && measured({tool:'ram',parameters:{}}, report.measurements?.system?.memory)
      && measured({tool:'processes',parameters:{}}, report.measurements?.processes);
    default: return false;
  }
}

function validRepositoryCoverage(value) {
  return ['truncated','rootListingTruncated','outputLimited','excludesInstallTree'].every(key => typeof value?.[key] === 'boolean')
    && value.excludesInstallTree && bytes(value.linksSkipped) && bytes(value.unreadableDirectories);
}

export function partialEvidence(item, report, selectedFolder) {
  if (item.tool === 'knowledge' && report?.outcome === 'guidance') {
    const { query } = item.parameters;
    const guidance = diagnosticQuestion(query);
    return report.status === 'ok' && report.query === query && report.matches === 0 && !!guidance && report.code === guidance.code
      && isDeepStrictEqual(report.nodeVersions, guidance.nodeVersions
        ? { ...guidance.nodeVersions, source: 'user-supplied' } : undefined);
  }
  if (measured(item, report, selectedFolder)) return true;
  if (report?.status !== 'partial' || lookupTools.has(item.tool)) return false;
  switch (item.tool) {
    case 'health': {
      const { system, processes } = report.measurements ?? {};
      return measured({ tool: 'cpu', parameters: {} }, system?.cpu)
        || measured({ tool: 'ram', parameters: {} }, system?.memory)
        || partialEvidence({ tool: 'processes', parameters: {} }, processes);
    }
    case 'environment':
      return Array.isArray(report.observed) && report.observed.length > 0
        && report.observed.every(name => item.parameters.names.includes(name));
    case 'folder':
    case 'large-files':
      return directoryEvidence(item, report, selectedFolder)
        && (report.observedBytes > 0 || report.files?.length > 0
          || (bytes(report.coverage?.visitedEntries) && report.coverage.visitedEntries > 0));
    case 'apps':
    case 'startup':
      return measurementFields(item, report, selectedFolder)
        && report.sources.some(source => ['ok', 'missing'].includes(source?.status));
    case 'processes':
      return measurementFields(item, report, selectedFolder)
        && (report.topCpu.some(row => percent(row?.cpuPercent) && row.sampleMs > 0)
          || report.topMemory.some(row => bytes(row?.workingSetBytes)));
    default:
      return measurementFields(item, report, selectedFolder);
  }
}

export function coverage(required, calls) {
  const permitted = call => required.some(item => isDeepStrictEqual(item, call.operation));
  if (!validObligations(required) || calls.some(call => !permitted(call))) return { status: 'failed', code: 'scope-mismatch' };
  const obligations = required.map(item => {
    const hits = calls.filter(call => isDeepStrictEqual(call.operation, item));
    const call = hits[0];
    const status = !call ? 'not-run' : hits.length !== 1 ? 'failed'
      : call.source !== evidenceSource(item.tool) ? 'unavailable'
      : call.status === 'completed' && measured(item, call.report, call.selectedFolder)
        ? item.tool === 'log' && item.parameters.incomplete ? 'partial' : 'completed'
      : call.status === 'partial' && partialEvidence(item, call.report, call.selectedFolder) ? 'partial'
      : ['failed','cancelled','rejected','blocked'].includes(call.status) ? call.status : 'unavailable';
    return { ...item, status, ...(call ? { step: call.step ?? item.id } : { code: 'missing-call' }) };
  });
  const status = obligations.every(o => o.status === 'completed') ? 'completed'
    : obligations.some(o => ['completed','partial'].includes(o.status)) ? 'partial'
    : obligations.some(o => o.status === 'failed') ? 'failed' : 'unavailable';
  return { status, obligations };
}
