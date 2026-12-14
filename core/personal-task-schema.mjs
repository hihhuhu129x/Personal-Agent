import { exactKeys } from './tool-contract.mjs';
import { memoryId, memoryRevision } from './knowledge/personal-memory.mjs';
import { sensitiveKnowledge } from './knowledge/sensitive.mjs';

export const taskStatuses = Object.freeze(['pending','in-progress','completed','cancelled']);
export const taskPriorities = Object.freeze(['low','normal','high']);
export const editKeys = Object.freeze(['title','description','status','priority','dueDate','checklist']);
export const maxTaskFrame = 3200;
export const taskLimitMessage = 'Yêu cầu lưu công việc vượt 3200 byte UTF-8 sau khi tạo JSON. Hãy rút ngắn nội dung hoặc checklist.';
export const taskSecretMessage = 'Công việc hoặc từ khóa có dấu hiệu chứa dữ liệu nhạy cảm. Hãy bỏ giá trị đó rồi thử lại.';

export function taskText(value, max, { empty = false, multiline = false } = {}) {
  return typeof value === 'string' && value.isWellFormed() && (empty || !!value.trim())
    && (empty || value === value.trim()) && Buffer.byteLength(value) <= max
    && !/[\p{Cc}\p{Cf}]/u.test(multiline ? value.replaceAll('\n','') : value);
}

export function validDueDate(value) {
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const date = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(date.getTime()) && date.toISOString() === value + 'T00:00:00.000Z';
}

export function defaultTask(title) {
  return { title, description:'', status:'pending', priority:'normal', dueDate:null, checklist:[] };
}

export function editableTask(record) {
  return Object.fromEntries(editKeys.map(key => [key,record[key]]));
}

export function validTaskFields(record) {
  return exactKeys(record,editKeys) && taskText(record.title,160)
    && taskText(record.description,768,{ empty:true, multiline:true })
    && taskStatuses.includes(record.status) && taskPriorities.includes(record.priority)
    && (record.dueDate === null || validDueDate(record.dueDate))
    && Array.isArray(record.checklist) && record.checklist.length <= 12
    && Array.from(record.checklist).every(item => exactKeys(item,['text','done']) && taskText(item.text,96)
      && typeof item.done === 'boolean');
}

export function validSavedTask(record) {
  return exactKeys(record,[...editKeys,'id','createdAt','updatedAt']) && validTaskFields(editableTask(record))
    && memoryId(record.id) && memoryRevision(record.createdAt) && memoryRevision(record.updatedAt)
    && record.createdAt <= record.updatedAt;
}

export const sensitiveTask = record => [record.title, record.description, ...record.checklist.map(item => item.text)]
  .some(sensitiveKnowledge);

export function editableTaskFits(record) {
  // Reserve the update envelope on creation. Account for JavaScriptSerializer's additional escapes.
  const json = JSON.stringify({ version:1, operation:'task-save', id:'00000000-0000-4000-8000-000000000000',
    revision:'2026-01-01T00:00:00.000Z', record });
  return Buffer.byteLength(json.replace(/[&'<>\u0085\u2028\u2029]/gu,
    character => '\\u' + character.charCodeAt(0).toString(16).padStart(4,'0'))) <= maxTaskFrame;
}

export function localTaskDate(now) {
  const date = new Date(now);
  return [String(date.getFullYear()).padStart(4,'0'), String(date.getMonth() + 1).padStart(2,'0'),
    String(date.getDate()).padStart(2,'0')].join('-');
}

export const taskBuckets = Object.freeze(['today','overdue','upcoming','undated','later','completed','cancelled']);

export function taskBucket({ status, dueDate }, today) {
  if (status === 'completed' || status === 'cancelled') return status;
  if (dueDate === null) return 'undated';
  if (dueDate < today) return 'overdue';
  if (dueDate === today) return 'today';
  const end = new Date(today + 'T00:00:00.000Z');
  end.setUTCDate(end.getUTCDate() + 7);
  return new Date(dueDate + 'T00:00:00.000Z') <= end ? 'upcoming' : 'later';
}

export function taskSummary(record, today) {
  const { id, title, status, priority, dueDate, updatedAt:revision, checklist } = record;
  return { id, revision, title, status, priority, dueDate, bucket:taskBucket(record,today),
    done:checklist.filter(item => item.done).length, total:checklist.length };
}
