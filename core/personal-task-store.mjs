import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exactKeys } from './tool-contract.mjs';
import { ensureLocalDirectory, resolveLocalDirectory } from '../tools/github-agent.mjs';
import { memoryId, memoryRevision } from './knowledge/personal-memory.mjs';
import { readSnapshotFile, writeSnapshot } from './knowledge/snapshot.mjs';
import { withKnowledgeWriteLock } from './knowledge/write-lock.mjs';
import { editableTaskFits, sensitiveTask, taskLimitMessage, taskSecretMessage,
  validSavedTask, validTaskFields } from './personal-task-schema.mjs';

const defaultRoot = fileURLToPath(new URL('../memory', import.meta.url));
const maxBytes = 1024 * 1024;
const maxTasks = 128;
const decoder = new TextDecoder('utf-8',{ fatal:true });
const messages = {
  'invalid-task':'Hãy kiểm tra kiểu dữ liệu, ngày và kích thước các trường công việc.',
  'task-frame-limit':taskLimitMessage,
  'sensitive-task':taskSecretMessage,
  'task-withheld':'Công việc cũ có dấu hiệu chứa dữ liệu nhạy cảm và đã bị ẩn.',
  'task-not-found':'Không tìm thấy công việc. Hãy làm mới danh sách.',
  'stale-task':'Công việc đã thay đổi. Hãy mở lại bản ghi trước khi sửa.',
  'task-capacity':'Kho công việc đã đạt giới hạn lưu trữ.',
  'task-corrupt':'Kho công việc bị hỏng hoặc dùng schema không hợp lệ.',
  'task-inaccessible':'Không thể truy cập kho công việc cục bộ.',
  'lock-unverified':'Chưa xác minh được chủ khóa Công việc. Hãy đóng các phiên đang dùng kho rồi kiểm tra lại.',
  'lock-recovery-blocked':'Chưa lấy được quyền ghi kho Công việc sau khi kiểm tra khóa bỏ lại.',
  'lock-ownership-lost':'Chưa lưu vì mất quyền giữ khóa Công việc hoặc chưa xác minh được khóa.',
  'lock-active':'Kho Công việc đang được ghi bởi phiên khác.',
  'lock-release-failed':'Dữ liệu đã commit nhưng việc nhả khóa chưa xác minh được. Hãy đối chiếu danh sách trước khi thao tác lại.',
  'snapshot-conflict':'Chưa lưu vì snapshot Công việc đã thay đổi. Hãy mở lại danh sách.',
  'snapshot-write-blocked':'Chưa lưu vì hệ tệp đang chặn cập nhật kho Công việc.'
};

export class TaskStoreError extends Error {
  constructor(code, commit) {
    super(messages[code]);
    this.code = code;
    this.commit = commit;
  }
}

async function readSnapshot(snapshot, signal) {
  const result = await readSnapshotFile(snapshot,maxBytes,signal);
  if (result.status === 'missing') return { tasks:[], original:null };
  if (result.status !== 'ok') throw new TaskStoreError('task-inaccessible');
  let data;
  try { data = JSON.parse(decoder.decode(result.buffer)); }
  catch { throw new TaskStoreError('task-corrupt'); }
  if (!exactKeys(data,['schemaVersion','tasks']) || data.schemaVersion !== 1
    || !Array.isArray(data.tasks) || data.tasks.length > maxTasks || !data.tasks.every(validSavedTask)
    || new Set(data.tasks.map(task => task.id)).size !== data.tasks.length) throw new TaskStoreError('task-corrupt');
  return { tasks:data.tasks, original:result.buffer };
}

export async function readTasks({ root = defaultRoot, signal } = {}) {
  signal?.throwIfAborted();
  let directory;
  try { directory = await resolveLocalDirectory(join(await resolveLocalDirectory(root),'tasks')); }
  catch (error) {
    if (error.code === 'ENOENT') return { tasks:[], withheld:0 };
    throw new TaskStoreError('task-inaccessible');
  }
  const { tasks } = await readSnapshot(join(directory,'tasks.json'),signal);
  const visible = tasks.filter(task => !sensitiveTask(task));
  return { tasks:visible, withheld:tasks.length - visible.length };
}

function lockFailure(state, result) {
  const codes = { unknown:'lock-unverified', abandoned:'lock-recovery-blocked', ownership:'lock-ownership-lost',
    active:'lock-active', published:'lock-release-failed' };
  return new TaskStoreError(codes[state],result);
}

export async function saveTask({ root = defaultRoot, id, revision, record, now = Date.now, signal }) {
  if (!validTaskFields(record) || (id !== undefined || revision !== undefined) && !(memoryId(id) && memoryRevision(revision))) {
    throw new TaskStoreError('invalid-task');
  }
  if (!editableTaskFits(record)) throw new TaskStoreError('task-frame-limit');
  if (sensitiveTask(record)) throw new TaskStoreError('sensitive-task');
  signal?.throwIfAborted();
  const directory = await ensureLocalDirectory(join(await ensureLocalDirectory(root),'tasks'));
  const snapshot = join(directory,'tasks.json');
  return withKnowledgeWriteLock(directory,async (temporary, verifyOwner) => {
    const { tasks, original } = await readSnapshot(snapshot,signal);
    const index = id === undefined ? tasks.length : tasks.findIndex(task => task.id === id);
    if (index < 0) throw new TaskStoreError('task-not-found');
    const previous = tasks[index];
    if (previous && sensitiveTask(previous)) throw new TaskStoreError('task-withheld');
    if (previous && previous.updatedAt !== revision) throw new TaskStoreError('stale-task');
    if (index === maxTasks) throw new TaskStoreError('task-capacity');
    const updatedAt = new Date(previous ? Math.max(now(),Date.parse(previous.updatedAt) + 1) : now()).toISOString();
    const saved = { ...record, id:previous?.id ?? randomUUID(), createdAt:previous?.createdAt ?? updatedAt, updatedAt };
    tasks[index] = saved;
    const data = JSON.stringify({ schemaVersion:1, tasks }) + '\n';
    if (Buffer.byteLength(data) > maxBytes) throw new TaskStoreError('task-capacity');
    await writeSnapshot(snapshot,temporary,data,{ original, maxBytes, verifyOwner, signal,
      failure:code => new TaskStoreError(code) });
    return { id:saved.id, revision:updatedAt };
  },lockFailure);
}
