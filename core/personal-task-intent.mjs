import { exactKeys } from './tool-contract.mjs';
import { fold } from './knowledge/store.mjs';
import { memoryFact, memoryGoalSubject, memoryInstruction, memorySubject } from './knowledge/personal-memory.mjs';
import { sensitiveKnowledge, withheldNotice } from './knowledge/sensitive.mjs';
import { defaultTask, editableTask, editableTaskFits, localTaskDate, sensitiveTask, taskBucket, taskSummary, taskText,
  validDueDate, validSavedTask, validTaskFields } from './personal-task-schema.mjs';

const noun = '(?:cong viec(?: ca nhan)?|viec can lam|viec ca nhan|(?:personal )?tasks?)';
const make = new RegExp('^(?:(?:hay|vui long|nho ban|please) )?(?:(?:tao|them|lap) (?:mot )?' + noun
  + '(?: moi)?|(?:create|add) (?:a )?(?:new )?(?:personal )?task)(?: *: *| +|$)','u');
const specific = new RegExp('^(?:(?:hay|vui long|please) )?(tien do(?: cua)?|checklist(?: cua)?|huy|danh dau|bat dau|hoan thanh|progress of|complete|cancel|start) '
  + noun + ' (.+)$','u');
const namedDeadline = new RegExp('^(?:deadline|han cuoi|han chot|han hoan thanh) (?:cua )?' + noun
  + ' (.+?) (?:la )?(?:khi nao|ngay nao|bao gio)$','du');
const listing = new RegExp('^(?:(?:(?:hay|vui long) )?(?:xem|liet ke|cho (?:toi|minh) xem|nhac (?:toi|minh)) (?:cac |nhung )?' + noun
  + '|(?:cong viec|viec can lam) (?:hom nay|tuan nay)$'
  + '|(?:cac |nhung )?(?:cong viec|viec ca nhan) (?:nao|cua (?:toi|minh))|(?:viec nao (?:sap den han|da qua han|dang lam))\\b'
  + '|(?:hom nay|tuan nay) (?:(?:toi|minh) )?co (?:nhung )?' + noun + '\\b'
  + '|(?:toi|minh) (?:dang lam|phai lam) (?:nhung )?(?:cong viec|viec gi)|(?:list|show|what are) my (?:personal )?tasks?\\b)','u');
const personalHint = /\b(?:cong viec (?:ca nhan|da luu|cua (?:toi|minh))|viec can lam|checklist (?:cua )?(?:cong viec|viec)|my (?:personal )?tasks?)\b/u;
const memoryRef = /^(?:(?:dua tren|tu) muc tieu (?:cua )?(.+?) da luu(?: trong bo nho)?|(?:from|based on) (?:my |the )?saved goal (?:for )?(.+))$/du;
const dateTail = /\s+(?:truoc(?: ngay)?|cham nhat(?: vao)?|den han(?: ngay)?|han chot(?: la| ngay)?|(?:by|due)(?: on)?)\s+(.+)$/du;
const terminal = { complete:'completed', start:'in-progress', cancel:'cancelled' };
const readerActions = ['today','upcoming','overdue','active','undated','completed','cancelled','all',
  'progress',...Object.keys(terminal)];
const needsName = ['progress',...Object.keys(terminal)];
const filters = [
  ['overdue', /\b(?:qua han|tre han|overdue)\b/u], ['upcoming', /\b(?:sap den han|sap toi han|7 ngay toi|bay ngay toi|due soon)\b/u],
  ['today', /\b(?:hom nay|today)\b/u], ['active', /\b(?:dang (?:lam|thuc hien)|in progress)\b/u],
  ['undated', /\b(?:chua (?:co|dat) (?:deadline|han)|no due date)\b/u],
  ['completed', /\b(?:da (?:xong|hoan thanh)|completed)\b/u], ['cancelled', /\b(?:da huy|cancelled)\b/u]
];
const candidateLimit = 5;
const mixed = /\b(?:roi|sau do|dong thoi|and then)\b|\b(?:va|and) (?:do|kiem tra|giai thich|doc|tra cuu|nhac lai|xem|build|test|tao|huy|danh dau|measure|check|run|explain|list|show)\b/u;
const separator = /[,;]|\b(?:va|roi|sau do|dong thoi|and then|and)\b/u;
const technical = /\b(?:build|npm|repository|repo|chay test|cpu|ram|dung luong o)\b/u;
const taskClause = value => make.test(value) || specific.test(value) || namedDeadline.test(value) || listing.test(value) || personalHint.test(value);
const clarify = display => ({ status:'clarify', code:'personal-task-clarify', display });
const normalizedTask = value => fold(value).trim().replace(/[ \t]+/gu,' ');
const ends = value => value.replace(/[.!?]+$/u,'').trimEnd();
const unquote = value => value.replace(/^["“](.+)["”]$/u,'$1').trim();
const singular = value => taskText(value,160) && !/^(?:gi|nao|do|nay|cua (?:toi|minh)|tat ca|all|it|that)$/u.test(fold(value));

function requestedDate(value, vietnamese) {
  if (validDueDate(value)) return value;
  if (!vietnamese) return null;
  const local = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(value);
  if (!local) return null;
  const iso = local[3] + '-' + local[2].padStart(2,'0') + '-' + local[1].padStart(2,'0');
  return validDueDate(iso) ? iso : null;
}

export function parsePersonalTask(question, { quotedName = false } = {}) {
  const input = ends(question.trim().normalize('NFC').replace(/ +/gu,' '));
  const text = normalizedTask(input);
  const scoped = taskClause(text);
  if (!scoped && !text.split(separator).some(part => taskClause(part.trim()))) return;
  if (sensitiveKnowledge(question)) return { status:'rejected', code:'sensitive-request',
    display:'Hãy bỏ dữ liệu nhạy cảm khỏi yêu cầu công việc.' };
  if (memoryInstruction(question)) return { status:'rejected', code:'personal-task-input',
    display:'Hãy nhập yêu cầu về công việc cá nhân cần xem hoặc ghi lại.' };
  if (mixed.test(quotedName ? text.replace(/"[^"]*"|“[^”]*”/gu,' ') : text) || !scoped || /[\p{Cc}\p{Cf}]/u.test(input))
    return clarify('Hãy gửi riêng yêu cầu về công việc cá nhân và phép kiểm tra hoặc thao tác khác.');

  const create = make.exec(text);
  if (create) {
    const titleAndDate = input.slice(create[0].length).trim();
    const folded = normalizedTask(titleAndDate);
    const goal = memoryRef.exec(folded);
    if (goal) {
      const bounds = goal.indices[1] ?? goal.indices[2];
      const query = memorySubject(titleAndDate.slice(...bounds));
      return query ? { action:'goal', query } : clarify('Hãy nêu tên mục tiêu đã lưu cần dùng.');
    }
    if (/^(?:dua tren|tu muc tieu|from|based on)\b/u.test(folded)) return clarify('Hãy nêu mục tiêu nào đã lưu trong Bộ nhớ.');
    const date = dateTail.exec(folded);
    const dueDate = date ? requestedDate(date[1],!/\b(?:create|add)\b/u.test(create[0])) : null;
    if (date && !dueDate || !date && /\b(?:deadline|truoc ngay|han chot|ngay mai|hom nay|tuan sau|den han)\b/u.test(folded))
      return clarify('Hãy ghi ngày hạn cụ thể theo YYYY-MM-DD hoặc để trống hạn trong bản nháp.');
    const title = unquote(date ? titleAndDate.slice(0,date.index) : titleAndDate);
    return singular(title) ? { action:'create', record:{ ...defaultTask(title), dueDate } }
      : clarify('Hãy nêu tên công việc mới trong giới hạn 160 byte UTF-8.');
  }

  const match = specific.exec(text);
  if (match) {
    const verb = match[1];
    let name = input.slice(text.length - match[2].length);
    let action = /^(?:tien do|checklist|progress)/u.test(verb) ? 'progress'
      : /^(?:huy|cancel)$/u.test(verb) ? 'cancel' : /^(?:bat dau|start)$/u.test(verb) ? 'start' : 'complete';
    if (verb === 'danh dau') {
      const requested = / (?:la )?(?:(da hoan thanh|da xong|hoan thanh)|(dang thuc hien|dang lam)|(da huy|huy))$/u.exec(normalizedTask(name));
      if (!requested) return clarify('Hãy nêu trạng thái bạn muốn đề xuất cho công việc.');
      action = requested[1] ? 'complete' : requested[2] ? 'start' : 'cancel';
      name = name.slice(0,requested.index);
    }
    name = name.replace(/ (?:thế nào|the nao|đến đâu|den dau|ra sao|như thế nào|nhu the nao)$/iu,'');
    const literal = quotedName && /^(?:"[^"]+"|“[^”]+”)$/u.test(name);
    name = unquote(name);
    if (!literal && technical.test(fold(name)) && !personalHint.test(text))
      return clarify('Bạn muốn xem công việc cá nhân đã lưu hay kiểm tra kết quả kỹ thuật?');
    return singular(name) ? { action, query:name } : clarify('Hãy nêu tên cụ thể của công việc đã lưu.');
  }
  const deadline = namedDeadline.exec(text);
  if (deadline) {
    const query = unquote(input.slice(...deadline.indices[1]));
    return singular(query) ? { action:'progress', query } : clarify('Hãy nêu tên cụ thể của công việc cần xem hạn.');
  }
  if (listing.test(text)) {
    if (technical.test(text)) return clarify('Hãy chọn giữa xem công việc cá nhân và kiểm tra kết quả kỹ thuật.');
    const selected = filters.filter(([,pattern]) => pattern.test(text));
    return selected.length < 2 ? { action:selected[0]?.[0] ?? 'all', query:'' }
      : clarify('Hãy chọn một phạm vi công việc cần xem trước.');
  }
  return clarify('Bạn muốn xem hạn, tiến độ hay cập nhật công việc cá nhân nào?');
}

export function validTaskLookup({ action, query } = {}) {
  return readerActions.includes(action) && (needsName.includes(action) ? singular(query) && !sensitiveKnowledge(query) : query === '');
}

export const validTaskDraftRecord = record => validTaskFields(record) && !sensitiveTask(record) && editableTaskFits(record);
export const taskDraftDisplay = record => ['Bản nháp công việc · Chưa lưu', record.title,
  record.dueDate && 'Hạn đề xuất · ' + record.dueDate, 'Mở bản nháp công việc để xem, sửa và xác nhận lưu.'].filter(Boolean).join('\n');

export async function taskLookup(parameters, read, { now, signal, composite = false }) {
  const { action, query } = parameters;
  const today = localTaskDate(now());
  const response = await read({ signal });
  signal.throwIfAborted();
  const { tasks, withheld } = response;
  if (!exactKeys(response,['tasks','withheld']) || !Array.isArray(tasks) || !Number.isInteger(withheld) || withheld < 0
    || tasks.length + withheld > 128 || tasks.some(task => !validSavedTask(task) || sensitiveTask(task))
    || new Set(tasks.map(task => task.id)).size !== tasks.length) return null;
  let selected = [...tasks];
  if (needsName.includes(action)) {
    const keyword = fold(query);
    const exact = tasks.filter(task => fold(task.title) === keyword);
    selected = exact.length ? exact : tasks.filter(task => fold(task.title).includes(keyword));
  } else if (action !== 'all') {
    selected = tasks.filter(task => action === 'active' ? task.status === 'in-progress' : taskBucket(task,today) === action);
  }
  selected.sort((a,b) => (a.dueDate ?? '9999-12-31').localeCompare(b.dueDate ?? '9999-12-31')
    || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  const rows = selected.slice(0,candidateLimit).map(task => taskSummary(task,today));
  const info = withheldNotice(withheld,'công việc');
  const describe = item => [item.title, item.dueDate ? 'hạn ' + item.dueDate : composite && 'chưa đặt hạn',
    item.total > 0 && item.done + '/' + item.total + ' bước', item.status === 'in-progress' && 'đang thực hiện',
    composite && item.status === 'pending' && 'chưa bắt đầu',
    item.status === 'completed' && 'đã hoàn thành', item.status === 'cancelled' && 'đã hủy',
    needsName.includes(action) && selected.length > 1 && 'mã …' + item.id.slice(-8)].filter(Boolean).join(' · ');
  const taskResults = { today, matches:selected.length, tasks:rows };
  if (needsName.includes(action) && selected.length === 1 && action !== 'progress') {
    const current = selected[0];
    const record = { ...editableTask(current),status:terminal[action] };
    if (!validTaskDraftRecord(record)) return { taskResults, evidence:'Hãy mở công việc trong tab Công việc và rút ngắn nội dung trước khi sửa.' };
    return { taskResults, taskDraft:{ id:current.id, revision:current.updatedAt, record }, evidence:taskDraftDisplay(record) };
  }
  if (!selected.length) return { taskResults, withheld, evidence:[
    composite && ['today','overdue','upcoming'].includes(action) ? 'Không có công việc trong phạm vi hạn đã chọn.'
      : 'Chưa thấy công việc phù hợp.',info].filter(Boolean).join('\n') };
  const heading = needsName.includes(action) && selected.length > 1
    ? 'Có nhiều công việc phù hợp. Hãy chọn đúng mục trong tab Công việc.' : 'Công việc phù hợp · ' + selected.length;
  const checklist = action === 'progress' && selected.length === 1 ? selected[0].checklist.map(item =>
    (item.done ? '✓ ' : '□ ') + item.text) : [];
  return { taskResults, clarify:needsName.includes(action) && selected.length > 1, evidence:[heading,...rows.map(describe),...checklist,
    selected.length > rows.length && 'Mở tab Công việc để xem thêm.',info].filter(Boolean).join('\n') };
}

export function taskFromGoal(matches, query, limited) {
  const candidates = matches.map(match => ({ match, fact:memoryFact(match.excerpt) }));
  const goals = candidates.filter(({ match, fact }) => memoryGoalSubject(match.excerpt,fact) === query);
  const dates = candidates.map(({ match, fact }) => fact?.attribute === 'deadline' && fact.subject === query ? fact.value
    : memoryGoalSubject(match.excerpt,fact) === query ? requestedDate(dateTail.exec(ends(normalizedTask(match.excerpt)))?.[1],true) : null);
  const differing = new Set(dates.filter(Boolean)).size > 1;
  if (goals.length > 1 || differing || limited) return { clarify:true, evidence:['Hãy chọn mục tiêu hoặc xác nhận hạn đang áp dụng trước khi tạo công việc.',
    ...candidates.map(({ match }) => match.title + ' · ' + match.excerpt)].join('\n') };
  if (goals.length !== 1) return { evidence:'Chưa thấy mục tiêu đủ rõ trong Bộ nhớ.' };
  const { match } = goals[0];
  const record = { ...defaultTask(match.title),description:match.excerpt };
  return validTaskDraftRecord(record) ? { taskDraft:{ record }, evidence:taskDraftDisplay(record)
    + '\nNguồn Bộ nhớ · ' + match.source + '\nXác nhận hạn trong editor nếu cần.' }
    : { evidence:'Hãy nêu trực tiếp nội dung công việc cần tạo.' };
}
