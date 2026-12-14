import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureLocalDirectory, resolveLocalDirectory } from '../../tools/github-agent.mjs';
import { exactKeys } from '../tool-contract.mjs';
import { sensitiveReason } from './sensitive.mjs';
import { readSnapshotFile, writeSnapshot } from './snapshot.mjs';

const defaultRoot = fileURLToPath(new URL('../../memory/', import.meta.url));
const maxStoreBytes = 1024 * 1024;
const maxRecords = 128;
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const verifications = ['unverified', 'observed', 'independently-verified'];
const fields = ['title', 'text', 'source', 'verification', 'expiresAt'];
const metadata = ['kind', 'category'];
export const memoryKinds = Object.freeze(['verified', 'user-note', 'ai-inference', 'experience']);
export const memoryCategories = Object.freeze(['goal', 'preference', 'environment', 'work', 'general']);
const recordKeys = ['id', 'scope', 'createdAt', 'updatedAt', ...fields];
const decoder = new TextDecoder('utf-8', { fatal: true });

export class KnowledgeError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

export function fold(text) {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd');
}

export function validScope(scope) {
  return typeof scope === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,31})$/.test(scope) && !/\s/.test(scope);
}

function boundedText(value, bytes) {
  return typeof value === 'string' && value === value.trim() && value.length > 0
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value) && Buffer.byteLength(value) <= bytes;
}

function validSource(source) {
  if (!boundedText(source, 200) || /[\r\n\t]/.test(source)) return false;
  if (source.startsWith('https://')) {
    try {
      const url = new URL(source);
      return Boolean(url.hostname && !url.username && !url.password && !url.search && !source.includes('\\'));
    } catch {
      return false;
    }
  }
  const [name, fragment, extra] = source.split('#');
  return extra === undefined && (fragment === undefined || /^[\w.-]+$/.test(fragment))
    && name.split('/').every(part => /^[\w. -]+$/.test(part) && part !== '.' && part !== '..');
}

function timestamp(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function validRecord(record) {
  const keys = metadata.filter(key => record && Object.hasOwn(record, key));
  return exactKeys(record, [...recordKeys, ...keys]) && keys.length !== 1
    && (!keys.length || (memoryKinds.includes(record.kind) && memoryCategories.includes(record.category)
      && (record.kind === 'verified' ? record.verification !== 'unverified' : record.verification === 'unverified')))
    && typeof record.id === 'string' && idPattern.test(record.id)
    && validScope(record.scope) && timestamp(record.createdAt) && timestamp(record.updatedAt)
    && record.updatedAt >= record.createdAt && boundedText(record.title, 160) && !/[\r\n\t]/.test(record.title)
    && boundedText(record.text, 4096) && validSource(record.source) && verifications.includes(record.verification)
    && (record.expiresAt === null || timestamp(record.expiresAt));
}

export function duplicateKey(record) {
  return record.scope + '\0' + fold(record.text).replace(/\s+/g, ' ');
}

export function parseKnowledgeSnapshot(bytes) {
  let snapshot;
  try {
    snapshot = JSON.parse(decoder.decode(bytes));
  } catch {
    throw new KnowledgeError('Knowledge data is corrupt.');
  }
  if (!exactKeys(snapshot, ['schemaVersion', 'records']) || snapshot.schemaVersion !== 1
    || !Array.isArray(snapshot.records) || snapshot.records.length > maxRecords
    || !snapshot.records.every(validRecord)) throw new KnowledgeError('Knowledge schema is invalid or unsupported.');
  const { records } = snapshot;
  if (new Set(records.map(record => record.id)).size !== records.length
    || new Set(records.map(duplicateKey)).size !== records.length) {
    throw new KnowledgeError('Knowledge data contains duplicates.');
  }
  return records;
}

async function readSnapshot(snapshotFile, signal) {
  const result = await readSnapshotFile(snapshotFile, maxStoreBytes, signal);
  if (result.status === 'missing') return { records: [], original: null };
  if (result.status !== 'ok') throw new KnowledgeError('Knowledge data is inaccessible, linked or too large.');
  return { records: parseKnowledgeSnapshot(result.buffer), original: result.buffer };
}

export async function readKnowledge({ root = defaultRoot, scope, signal }) {
  if (!validScope(scope)) throw new KnowledgeError('Invalid knowledge scope.');
  let directory;
  try {
    const parent = await resolveLocalDirectory(root);
    directory = await resolveLocalDirectory(path.join(parent, 'knowledge'));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  signal?.throwIfAborted();
  const { records } = await readSnapshot(path.join(directory, 'records.json'), signal);
  return records.filter(record => record.scope === scope);
}

function snapshotFailure(code) {
  return new KnowledgeError(code === 'snapshot-conflict'
    ? 'Chưa lưu vì không xác nhận được Bộ nhớ còn ở phiên bản ban đầu. Hãy mở lại danh sách trước khi thử lại.'
    : 'Chưa lưu vì Windows hoặc hệ tệp đang chặn việc cập nhật Bộ nhớ. Hãy kiểm tra danh sách rồi thử lại.', code);
}

async function mutate(root, action) {
  const { withKnowledgeWriteLock } = await import('./write-lock.mjs');
  const directory = await ensureLocalDirectory(path.join(await ensureLocalDirectory(root), 'knowledge'));
  const snapshotFile = path.join(directory, 'records.json');
  return withKnowledgeWriteLock(directory, async (temporary, verifyOwner) => {
    const { records, original } = await readSnapshot(snapshotFile);
    const result = action(records);
    const data = JSON.stringify({ schemaVersion: 1, records }) + '\n';
    if (records.length > maxRecords || Buffer.byteLength(data) > maxStoreBytes) {
      throw new KnowledgeError('Knowledge store limit reached.');
    }
    await writeSnapshot(snapshotFile, temporary, data, { original, maxBytes:maxStoreBytes, verifyOwner, failure:snapshotFailure });
    return result;
  }, (state, result, releaseError) => {
    if (state === 'unknown') return new KnowledgeError(
      'Chưa xác minh được chủ khóa Bộ nhớ. Đóng mọi phiên Agent dùng kho này rồi kiểm tra khóa theo README.', 'lock-unverified');
    if (state === 'abandoned') return new KnowledgeError(
      'Chưa lấy được quyền ghi sau khi kiểm tra khóa Bộ nhớ bỏ lại. Hãy thử lại.', 'lock-recovery-blocked');
    if (state === 'ownership') return new KnowledgeError(
      'Chưa lưu vì mất quyền giữ khóa Bộ nhớ hoặc không thể xác minh khóa. Hãy kiểm tra danh sách trước khi thử lại.', 'lock-ownership-lost');
    if (state === 'published') {
      const error = new KnowledgeError(
        releaseError.code === 'lock-ownership-lost'
          ? 'Dữ liệu đã được công bố nhưng quyền giữ khóa không còn xác minh được. Hãy kiểm tra danh sách trước khi thao tác lại.'
          : 'Dữ liệu đã được ghi nhưng khóa Bộ nhớ chưa được nhả. Đóng Agent rồi kiểm tra danh sách.', 'lock-release-failed');
      if (result.updatedAt) error.commit = { id: result.id, revision: result.updatedAt };
      return error;
    }
    return new KnowledgeError('Knowledge store is locked.', 'lock-active');
  });
}

function findIndex(records, scope, id) {
  const index = records.findIndex(record => record.id === id && record.scope === scope);
  if (index === -1) throw new KnowledgeError('Knowledge record not found in this scope.');
  return index;
}

export async function showKnowledge({ root, scope, id }) {
  const records = await readKnowledge({ root, scope });
  return records[findIndex(records, scope, id)];
}

export async function editKnowledge({ root = defaultRoot, scope, id, change, expectedUpdatedAt }) {
  if (!validScope(scope) || (id !== undefined && (typeof id !== 'string' || !idPattern.test(id)))) {
    throw new KnowledgeError('Invalid knowledge scope or ID.');
  }
  if (id === undefined && !change) throw new KnowledgeError('A record is required.');
  if (expectedUpdatedAt !== undefined && (id === undefined || !timestamp(expectedUpdatedAt))) {
    throw new KnowledgeError('Phiên bản ghi nhớ không hợp lệ.');
  }
  if (change && Object.keys(change).some(key => !fields.includes(key) && !metadata.includes(key))) {
    throw new KnowledgeError('Invalid record fields.');
  }
  return mutate(root, records => {
    const index = id === undefined ? records.length : findIndex(records, scope, id);
    if (expectedUpdatedAt !== undefined && records[index].updatedAt !== expectedUpdatedAt) {
      throw new KnowledgeError('Ghi chú đã thay đổi. Hãy mở lại trước khi sửa hoặc xóa.');
    }
    if (!change) {
      records.splice(index, 1);
      return { id, deleted: true };
    }
    const previous = records[index];
    const now = new Date(previous ? Math.max(Date.now(), Date.parse(previous.updatedAt) + 1) : Date.now()).toISOString();
    const record = {
      ...(previous ?? { id: randomUUID(), scope, createdAt: now, expiresAt: null, verification: 'unverified' }),
      ...change, updatedAt: now
    };
    if (previous && (record.text !== previous.text || record.title !== previous.title || record.source !== previous.source)
      && !Object.hasOwn(change, 'verification')) {
      record.verification = 'unverified';
      if (record.kind === 'verified') record.kind = 'user-note';
    }
    for (const [field, label] of [['title', 'Tiêu đề'], ['text', 'Nội dung'], ['source', 'Nguồn']]) {
      const reason = typeof record[field] === 'string' && sensitiveReason(record[field]);
      if (reason) {
        throw new KnowledgeError('Trường “' + label + '” có dấu hiệu chứa dữ liệu nhạy cảm (' + reason
          + '). Hãy bỏ giá trị đó rồi lưu lại.', 'sensitive-value');
      }
    }
    if (!validRecord(record)) throw new KnowledgeError('Invalid record fields or field size.');
    if (records.some((other, position) => position !== index && duplicateKey(other) === duplicateKey(record))) {
      throw new KnowledgeError('Duplicate knowledge text in this scope.');
    }
    records[index] = record;
    return record;
  });
}
