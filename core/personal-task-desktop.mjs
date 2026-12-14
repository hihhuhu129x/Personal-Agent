import { exactKeys, isRecord } from './tool-contract.mjs';
import { memoryId, memoryRevision } from './knowledge/personal-memory.mjs';
import { fold } from './knowledge/store.mjs';
import { sensitiveKnowledge } from './knowledge/sensitive.mjs';
import { localTaskDate, maxTaskFrame, sensitiveTask, taskBuckets, taskLimitMessage, taskPriorities,
  taskStatuses, taskSummary, taskText, validDueDate, validSavedTask, validTaskFields } from './personal-task-schema.mjs';
import { readTasks, saveTask, TaskStoreError } from './personal-task-store.mjs';

const base = ['version','operation'];
const pageSize = 24;
const receiptKeys = ['id','revision'];

function validRequest(request) {
  if (!isRecord(request) || request.version !== 1) return false;
  const { operation, id, revision, query, offset, record, selectId } = request;
  if (operation === 'task-list') return taskText(query,512,{ empty:true })
    && Number.isInteger(offset) && offset >= 0 && offset < 128 && offset % pageSize === 0
    && (exactKeys(request,[...base,'query','offset']) || exactKeys(request,[...base,'query','offset','selectId'])
      && offset === 0 && query === '' && memoryId(selectId));
  if (operation === 'task-show') return exactKeys(request,[...base,'id']) && memoryId(id);
  if (operation !== 'task-save' || !validTaskFields(record)) return false;
  return exactKeys(request,[...base,'record']) || exactKeys(request,[...base,...receiptKeys,'record'])
    && memoryId(id) && memoryRevision(revision);
}

const validReceipt = result => memoryId(result.id) && memoryRevision(result.revision);
const count = (value, max) => Number.isInteger(value) && value >= 0 && value <= max;
function validSummary(row) {
  return exactKeys(row,[...receiptKeys,'title','status','priority','dueDate','bucket','done','total']) && validReceipt(row)
    && taskText(row.title,160) && !sensitiveKnowledge(row.title) && taskStatuses.includes(row.status)
    && taskPriorities.includes(row.priority) && (row.dueDate === null || validDueDate(row.dueDate))
    && taskBuckets.includes(row.bucket) && count(row.total,12) && count(row.done,row.total);
}

function validReply(operation, reply) {
  const keys = ['version','status','display'];
  const { version,status,display,code,result } = reply;
  if (version !== 1 || !taskText(display,512,{ multiline:true })) return false;
  if (status === 'rejected' || status === 'cancelled') return exactKeys(reply,[...keys,'code']) && /^[a-z-]+$/u.test(code);
  if (status === 'partial') return operation === 'task-save' && exactKeys(reply,[...keys,'code','result'])
    && code === 'lock-release-failed' && exactKeys(result,[...receiptKeys,'committed']) && validReceipt(result)
    && result.committed === true;
  if (status !== 'completed' || !exactKeys(reply,[...keys,'result'])) return false;
  if (operation === 'task-save') return exactKeys(result,receiptKeys) && validReceipt(result);
  if (operation === 'task-show') return validSavedTask(result) && !sensitiveTask(result);
  return exactKeys(result,['tasks','offset','nextOffset','withheld','total','overdue','today'])
    && Array.isArray(result.tasks) && result.tasks.length <= pageSize && result.tasks.every(validSummary)
    && count(result.offset,127) && result.offset % pageSize === 0
    && (result.nextOffset === null || count(result.nextOffset,127) && result.nextOffset === result.offset + pageSize)
    && count(result.withheld,128) && count(result.total,128) && count(result.overdue,128) && count(result.today,128);
}

const reply = (status, display, fields) => ({ version:1, status, display, ...fields });
const rejected = (code, display) => reply('rejected',display,{ code });
const completed = (result, display) => reply('completed',display,{ result });

async function execute(request, options) {
  const { operation, id, revision, record, query, offset, selectId } = request;
  if (operation === 'task-save') return completed(await saveTask({ ...options,id,revision,record }), 'Đã lưu công việc cục bộ.');
  if (operation === 'task-list' && sensitiveKnowledge(query)) throw new TaskStoreError('sensitive-task');
  const { tasks, withheld } = await readTasks(options);
  if (operation === 'task-show') {
    const found = tasks.find(task => task.id === id);
    if (!found) throw new TaskStoreError('task-not-found');
    return completed(found,'Đã mở công việc.');
  }
  const keyword = fold(query.trim());
  const today = localTaskDate(options.now());
  const matching = tasks.filter(task => fold(task.title).includes(keyword))
    .sort((a,b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  const summaries = matching.map(task => taskSummary(task,today));
  const index = selectId === undefined ? -1 : summaries.findIndex(task => task.id === selectId);
  const start = index < 0 ? offset : Math.floor(index / pageSize) * pageSize;
  return completed({ tasks:summaries.slice(start,start + pageSize), offset:start,
    nextOffset:start + pageSize < matching.length ? start + pageSize : null,
    withheld, total:matching.length, overdue:summaries.filter(task => task.bucket === 'overdue').length,
    today:summaries.filter(task => task.bucket === 'today').length }, 'Đã đọc danh sách công việc.');
}

export async function desktopTasks(request, { frameBytes, now = Date.now, ...options } = {}) {
  if (request?.operation === 'task-save' && (frameBytes > maxTaskFrame || Buffer.byteLength(JSON.stringify(request)) > maxTaskFrame)) {
    return rejected('task-frame-limit',taskLimitMessage);
  }
  if (!validRequest(request)) return rejected('invalid-task','Hãy kiểm tra yêu cầu, ngày và kích thước các trường công việc.');
  let result;
  try { result = await execute(request,{ ...options, now }); }
  catch (error) {
    if (error instanceof TaskStoreError) {
      result = error.commit ? reply('partial',error.message,{ code:error.code, result:{ ...error.commit, committed:true } })
        : rejected(error.code,error.message);
    } else if (options.signal?.aborted) {
      result = reply('cancelled','Đã hủy trước khi ghi công việc.',{ code:'task-cancelled' });
    } else {
      result = rejected('task-inaccessible','Không thể truy cập kho công việc cục bộ.');
    }
  }
  return validReply(request.operation,result) ? result
    : reply('partial','Chưa đối chiếu được phản hồi kho Công việc. Hãy mở lại danh sách trước khi thao tác.',{ code:'task-reply-invalid' });
}
