import { desktopMetric } from './desktop-context.mjs';
import { compositeGoal, compositeTaskActions, obligation, retrievalObligation, validCompositeObligations } from './desktop-obligations.mjs';
import { planPersonalMemory } from './desktop-plan.mjs';
import { memoryInstruction } from './knowledge/personal-memory.mjs';
import { sensitiveKnowledge } from './knowledge/sensitive.mjs';
import { fold } from './knowledge/store.mjs';
import { parsePersonalTask } from './personal-task-intent.mjs';
import { currentPcQuestion, normalizePcQuestion, plainPcRequest } from './pc-intent.mjs';
import { inspectLog, projectInput } from './problem-diagnosis.mjs';

const personalLead = /^(?:(?:xem|doc|tim|nhac lai|nho lai|doc lai|xem lai|tim lai) (?:ghi chu|ghi nho|muc tieu|terminal|deadline|han|thong tin)|(?:terminal|console|shell|trinh dong lenh|deadline|han chot|han hoan thanh|muc tieu)\b|(?:toi|minh) (?:da (?:luu|ghi)|thich|hay dung|uu tien)\b|nhac lai\b)/u;
const taskNoun = '(?:cong viec(?: ca nhan)?|viec(?: can lam| ca nhan)?)';
const taskFilter = '(?:da qua han|qua han|tre han|hom nay|sap den han|sap toi han|7 ngay toi|bay ngay toi|dang lam|dang thuc hien)';
const taskList = new RegExp('^(?:(?:(?:xem|liet ke|cho (?:toi|minh) (?:xem|biet)|nhac (?:toi|minh)) )?'
  + '(?:(?:cac|nhung) )?' + taskNoun + '(?: nao)?(?: cua (?:toi|minh))? ' + taskFilter
  + '|hom nay (?:(?:toi|minh) )?co (?:nhung )?' + taskNoun + '(?: (?:gi|nao))?(?: can lam)?'
  + '|(?:toi|minh) (?:can|phai) lam gi hom nay'
  + '|(?:(?:toi|minh) )?co ' + taskNoun + '(?: nao)? ' + taskFilter + '(?: khong)?'
  + '|(?:toi|minh) (?:dang lam|phai lam) (?:nhung )?(?:cong viec|viec) gi'
  + '|viec nao ' + taskFilter + ')$', 'u');
const bareTaskFilter = new RegExp('^' + taskFilter + '$','u');
const taskDetail = /^(?:(?:xem|kiem tra|cho (?:toi|minh) biet) )?(?:(?:tien do|checklist)(?: cua)? (?:cong viec|viec ca nhan)|(?:deadline|han cuoi|han chot|han hoan thanh) (?:cua )?cong viec) (.+)$/u;
const taskLead = /\b(?:cong viec|viec can lam|viec ca nhan|viec nao)\b/u;
const noteName = /^(?:(?:nhac|nho|doc|xem|tim) lai |(?:tim|xem|doc) )?(?:ghi chu|ghi nho)(?: (?:ve|co ten))? (.+)$/du;
const objectHead = /^(?:ghi chu|ghi nho|cong viec|viec ca nhan)\b/u;
const noteObjectHead = /^(?:ghi chu|ghi nho)\b/u;
const taskObjectHead = /^(?:cong viec|viec ca nhan)\b/u;
const terminalRecall = /^(?:(?:nhac|nho|doc|xem) lai (?:terminal|shell|console|trinh dong lenh) mac dinh(?: cua (?:toi|minh))?)$/u;
const writeLead = /^(?:(?:tao|them|lap|sua|chinh sua|doi|cap nhat|xoa|hoan thanh|huy|danh dau|bat dau|luu|ghi nho|bat|dat|len) (?:.*\b)?(?:cong viec|ghi chu|ghi nho|lich|quyen)\b|(?:ghi nho|nho rang|nho giup (?:toi|minh)|remember|save)(?:\b|:))/u;
const actionLead = /^(?:chi |only )?(?:do|kiem tra|xem|cho (?:toi|minh) (?:biet|xem)|liet ke|doc|tra cuu|nhac|nho lai|tim|giai thich|phan tich|chay|thuc thi|tai|bo qua|can|hay|vui long|huy|tao|doi|cap nhat|ghi nho|luu|bat|xoa|so sanh|tu van|gui|mo|huong dan|du bao|dich|tom tat|npm|cmd|powershell|git)\b/u;
const joinLead = /^(?:(?:và|va|rồi|roi|sau đó|sau do|đồng thời|dong thoi|cùng với|cung voi|kèm(?: theo đó)?|kem(?: theo do)?)(?:[ ,]+|$))+/iu;
const transition = /^(?:roi|sau do|dong thoi|kem theo do)(?:[\s,]|$)/u;
const quoted = /"[^"\r\n]*"|“[^”\r\n]*”|‘[^’\r\n]*’|(?<![\p{L}\p{N}])'[^'\r\n]*'(?![\p{L}\p{N}])|[\x60][^\x60\r\n]*[\x60]/gu;
const separators = new RegExp(quoted.source
  + String.raw`|[;!?]|\.(?=\s|$)|,(?!\d)|(?<=\s)(?:và|va|rồi|roi|sau đó|sau do|đồng thời|dong thoi|cùng với|cung voi|kèm(?: theo đó)?|kem(?: theo do)?|hoặc|hoac)(?=\s|,|$)`, 'giu');
const quotedEnd = /(?:"[^"]+"|“[^”]+”|‘[^’]+’|'[^']+')\s*$/u;
const pluralNotes = /^(?:(?:nhac lai|nho lai|xem|tim|doc) )?(?:hai|2) (?:ghi chu|ghi nho)\b/u;
const outside = value => value.replace(quoted,' ');
const plain = value => plainPcRequest(normalizePcQuestion(value));
const language = value => value.normalize('NFC').replace(/[\r\n\t ]+/gu,' ').trim();
const metricLead = /^(?:cpu|ram|bo xu ly|bo nho vat ly)(?=$|[\s,.!?;])/u;
const taskPrefix = /^(?:xem|kiem tra|cho (?:toi|minh) biet) /u;
const readGoal = {
  pc: 'Có mẫu hợp lệ từ máy Windows hiện tại.',
  memory: 'Có kết quả tra cứu trong kho cá nhân hoặc xác định kho không có mục phù hợp.',
  tasks: 'Có kết quả theo ngày lịch địa phương hoặc theo đúng tên công việc.'
};

export function ramQuantity(question) {
  const text = plain(question);
  const match = /^(?:(?:do|xem|kiem tra) )?(?:ram|bo nho vat ly)(?: hien tai)? (con(?: kha dung)?|kha dung|dang dung|da dung) bao nhieu$/u.exec(text)
    ?? /^(?:may(?: tinh)?(?: hien tai)? )?(con(?: kha dung)?|kha dung|dang dung|da dung) bao nhieu (?:ram|bo nho vat ly)$/u.exec(text);
  if (!match) return;
  return /^(?:dang|da) dung$/u.test(match[1]) ? 'used' : 'available';
}

export function ramRequestView(question) {
  const view = ramQuantity(question);
  if (view || !/\bbao nhieu\b/u.test(plain(question))) return view;
  const { parts, alternative } = splitRequest(language(question));
  if (alternative || parts.length !== 2) return;
  const views = parts.map(ramQuantity);
  if (views.includes('used') && views.includes('available')) return 'both';
}

function measurement(value) {
  if (ramQuantity(value)) return ['ram'];
  const text = plainPcRequest(currentPcQuestion(normalizePcQuestion(value))).replace(/^chi /u,'');
  const match = /^(?:do|xem|kiem tra|lay mau) (.+?)(?: (?:hien tai|cua may(?: nay)?|tren may(?: nay)?))?$/u.exec(text);
  const metrics = match?.[1].split(/, *(?:va )?| va /u).map(desktopMetric);
  return metrics?.length && metrics.every(tool => tool === 'cpu' || tool === 'ram') ? metrics : null;
}

function independent(value) {
  const text = plain(outside(value));
  return actionLead.test(text) || personalLead.test(text) || taskList.test(text) || taskDetail.test(text) || writeLead.test(text)
    || objectHead.test(plain(value)) || !!ramQuantity(value);
}

function fixedGoal(value) {
  const text = plain(outside(value));
  return measurement(value) || taskList.test(text) || terminalRecall.test(text)
    || /^(?:terminal|console|shell|trinh dong lenh) mac dinh cua (?:toi|minh) la (?:gi|cai nao)$/u.test(text);
}

function splitRequest(question) {
  const parts = [];
  let start = 0;
  let alternative = false, openName, elidedName;
  for (const match of question.matchAll(separators)) {
    const token = match[0];
    if (/^["“‘'\x60]/u.test(token)) continue;
    const left = question.slice(start,match.index).trim().replace(joinLead,'');
    const tail = question.slice(match.index + token.length).trim().replace(/^[ ,]+/u,'');
    const right = tail.replace(joinLead,'');
    if (plain(token) === 'hoac') alternative = true;
    if (!right) continue;
    if (!left && parts.length) {
      start = match.index + token.length;
      continue;
    }
    const punctuation = /^[.;!?]$/u.test(token);
    const metrics = measurement(left);
    // A bare metric after a comma or "và" belongs to the same measurement list.
    if (metrics && !ramQuantity(left) && /^(?:,|và|va)$/iu.test(token) && metricLead.test(plain(right)) && !ramQuantity(right))
      continue;
    const independentRight = independent(right);
    // Two explicitly quoted objects after a named lookup still need separate scope.
    const secondLiteral = /^(?:,|và|va)$/iu.test(token) && /^[“‘"']/u.test(right)
      && (noteName.test(fold(left)) ? 'memory' : taskDetail.test(plain(left)) ? 'tasks' : undefined);
    if (left && (punctuation || independentRight || fixedGoal(left) || secondLiteral)) {
      // With an open name, a weak connector cannot establish an independent action.
      if (!punctuation && !transition.test(plain(token)) && !transition.test(fold(tail)) && independentRight) {
        openName ??= identify(left).openName;
      }
      if (secondLiteral) elidedName ??= secondLiteral;
      parts.push(left);
      start = match.index + token.length;
    }
  }
  parts.push(question.slice(start).trim().replace(joinLead,''));
  return { parts, alternative, openName, elidedName };
}

function memoryRead(part, text) {
  const note = noteName.exec(fold(part));
  if (note) {
    const subject = part.slice(...note.indices[1]).replace(/[.!?]+$/u,'');
    const name = quotedEnd.test(subject) && /^["“‘']/u.test(subject) ? subject.slice(1,-1) : subject;
    const query = fold(name).trim().replace(/\s+/gu,' ');
    if (!/[\p{L}\p{N}]/u.test(query) || Buffer.byteLength(query) > 120 || /^(?:gi|nao|do|nay|cu)$/u.test(query)) return null;
    return retrievalObligation('memory',{ query });
  }
  const question = terminalRecall.test(text) ? 'Terminal mặc định của tôi là gì?' : part;
  const plan = planPersonalMemory(question,{ isolated:true });
  return plan?.resume && !plan.draft && !plan.guide ? retrievalObligation('memory',plan) : null;
}

function taskRead(part, text, afterList) {
  if (taskList.test(text) || afterList && bareTaskFilter.test(text)) {
    // The anchored shape establishes scope. Keep the existing date filter as
    // the single mapping from words to task action.
    const task = parsePersonalTask('Xem công việc ' + text);
    return task && compositeTaskActions.includes(task.action) ? obligation('personal-tasks',task) : null;
  }
  if (!taskDetail.test(text)) return null;
  const trimmed = part.normalize('NFC').trim().replace(/ +/gu,' ').replace(/[.!?]+$/u,'').trimEnd();
  const prefix = taskPrefix.exec(plain(trimmed));
  // The task resolver still validates and preserves the original name.
  const start = new RegExp('^(?:(?:hay|vui long|ban co the|toi muon|minh muon) )*'
    + (prefix ? prefix[0] : ''),'u').exec(fold(trimmed))[0].length;
  const task = parsePersonalTask(trimmed.slice(start),{ quotedName:true });
  return task?.action === 'progress' ? obligation('personal-tasks',task) : null;
}

function identify(part, afterList = false) {
  const text = plain(part);
  if (writeLead.test(text)) return { domain:'write' };
  const metrics = measurement(part);
  if (metrics) return { domain:'pc', reads:metrics.map(tool => obligation(tool)), ramView:ramQuantity(part) };
  const literal = quotedEnd.test(part.trimEnd().replace(/[.!?]+$/u,''));
  const task = taskRead(part,text,afterList);
  if (task) return { domain:'tasks', reads:[task], openName:task.parameters.action === 'progress' && !literal
    && !/ (?:the nao|den dau|ra sao|nhu the nao|khi nao|ngay nao|bao gio)$/u.test(text) ? 'tasks' : undefined };
  const memory = memoryRead(part,text);
  if (memory) {
    const { attribute } = memory.parameters;
    const closed = literal || ['terminal','environment'].includes(attribute)
      || attribute === 'goal' && / da luu(?: trong bo nho)?$/u.test(text)
      || attribute === 'deadline' && / (?:khi nao|bao gio|ngay nao|la gi)$/u.test(text);
    return { domain:'memory', reads:[memory], openName:closed ? undefined : 'memory' };
  }
  if (taskLead.test(plain(outside(part)))) return { domain:'tasks', objectHead:taskObjectHead.test(text) };
  if (noteObjectHead.test(text)) return { domain:'memory',objectHead:true };
  if (personalLead.test(text)) return { domain:'memory' };
  if (/^(?:chi )?(?:do|xem|kiem tra) (?:cpu|ram|bo xu ly|bo nho vat ly)\b/u.test(text)) return { domain:'pc' };
  return { domain:'unknown' };
}

const reject = (code, display, status = 'clarify') => ({ intent:'composite', status, code, display });
const sensitive = () => reject('sensitive-request','Hãy bỏ thông tin nhạy cảm khỏi yêu cầu rồi gửi lại.','rejected');
const memoryLimit = () => reject('composite-memory-limit','Hãy chọn một ghi chú hoặc truy vấn Bộ nhớ, hoặc gửi riêng từng yêu cầu.');
const taskLimit = () => reject('composite-task-limit','Hãy chọn một truy vấn Công việc, hoặc gửi riêng từng yêu cầu.');

export function isDesktopLog(question) {
  return projectInput(question).log || /[\r\n\t]/u.test(question)
    && /(?:^|\r?\n)\s*(?:error:|!\s*\[rejected\]|pull model manifest:)/iu.test(question)
    && !!inspectLog(question);
}

function mixedLog(question) {
  // Recognize prose around the log, leaving stack frames and path fields opaque.
  const prose = question.split(/\r\n?|\n/u).map(line => {
    const text = line.trim();
    if (/^(?:at\s|(?:npm (?:error|warn|ERR!)\s+)?(?:path|cwd|stack|syscall|errno|workspace)(?:\s|[:=]))/iu.test(text)) return '';
    if (/^(?:npm (?:error|warn|ERR!)\b|(?:node(?:\.js)? )?(?:Error|TypeError|RangeError|SyntaxError)[:\[]|![ \t]*\[rejected\]|pull model manifest:)/iu.test(text)) {
      const end = [...text.matchAll(separators)].find(match => match[0] === ';');
      return end ? text.slice(end.index + 1) : '';
    }
    return projectInput(line).prose;
  }).filter(Boolean).join('; ');
  if (!splitRequest(language(prose)).parts.some(part => {
    const goal = identify(part);
    return goal.domain in readGoal && (goal.reads || independent(part));
  })) return null;
  if (sensitiveKnowledge(question)) return sensitive();
  if (memoryInstruction(language(prose))) return reject('unsupported-composite','Hãy gửi riêng yêu cầu chỉ đọc.','rejected');
  return reject('composite-log','Hãy gửi riêng phần nhật ký kỹ thuật và các phép đọc cục bộ cần thực hiện.');
}

function missingDelimiter(question) {
  if (!/[\r\n]/u.test(question)) return null;
  const domains = new Set(question.split(/\r\n?|\n/u).map(line => identify(language(line)))
    .filter(goal => goal.domain in readGoal).map(goal => goal.domain));
  if (domains.size < 2) return null;
  if (sensitiveKnowledge(question)) return sensitive();
  return reject('composite-format','Hãy dùng dấu chấm phẩy hoặc một cụm chuyển mục tiêu để phân cách các phép đọc.');
}

export function resolveCompositeRequest(question) {
  if (/[\r\n\t]/u.test(question) && isDesktopLog(question)) return mixedLog(question);
  const input = language(question);
  if (pluralNotes.test(plain(input))) return sensitiveKnowledge(question) ? sensitive() : memoryLimit();
  if (!/[;,]|\s(?:v[àa]|r[ồo]i|[đd][ồo]ng th[ờo]i|sau [đd][óo]|k[èe]m|c[ùu]ng v[ớo]i)\s|\.\s|[!?](?=.)/iu.test(input))
    return missingDelimiter(question);
  const { parts, alternative, openName, elidedName } = splitRequest(input);
  if (parts.length < 2) return missingDelimiter(question);
  if (parts.some(part => pluralNotes.test(plain(part)))) return sensitiveKnowledge(question) ? sensitive() : memoryLimit();
  const groups = [];
  for (const part of parts) {
    const previousAction = groups.at(-1)?.reads?.find(item => item.tool === 'personal-tasks')?.parameters.action;
    groups.push(identify(part,!!previousAction && previousAction !== 'progress'));
  }
  const domains = new Set(groups.map(group => group.domain).filter(domain => domain in readGoal));
  const differentReads = tool => new Set(groups.flatMap(group => group.reads ?? []).filter(read => read.tool === tool)
    .map(read => read.id)).size > 1;
  const hasUnfinishedObject = domain => groups.filter(group => group.domain === domain && (group.reads || group.objectHead)).length > 1
    && groups.some(group => group.domain === domain && group.objectHead);
  const manyNotes = elidedName === 'memory' || differentReads('memory') || hasUnfinishedObject('memory');
  const manyTasks = elidedName === 'tasks' || differentReads('personal-tasks') || hasUnfinishedObject('tasks');
  const hasWrite = groups.some(group => group.domain === 'write');
  const unresolvedPersonal = (domains.has('memory') || domains.has('tasks')) && groups.some(group => group.domain === 'unknown');
  const unresolvedPc = domains.has('pc') && parts.some(part => /^(?:xem|kiem tra) (?:phan con lai|tinh hinh|cai do)$/u.test(plain(part)));
  if (domains.size < 2 && !(domains.size && hasWrite) && !unresolvedPersonal && !unresolvedPc && !openName && !manyNotes && !manyTasks)
    return missingDelimiter(question);
  if (sensitiveKnowledge(question)) return sensitive();
  if (memoryInstruction(input) || /[\p{Cc}\p{Cf}\x60]|&&|\|\||\$\(/u.test(input))
    return reject('unsupported-composite','Hãy gửi riêng những phép đọc cục bộ bạn muốn thực hiện.');
  if (hasWrite) return reject('composite-read-write','Hãy gửi riêng yêu cầu chỉ đọc và yêu cầu thay đổi.');
  if (alternative || /["“”‘’]|(?<![\p{L}\p{N}])'/u.test(outside(input)) || /\b[a-z]:[\\/]|\\\\/iu.test(question))
    return reject('composite-scope','Hãy nêu rõ từng phép đọc CPU, RAM, Bộ nhớ hoặc Công việc.');
  if (manyNotes) return memoryLimit();
  if (manyTasks) return taskLimit();
  if (openName) return reject('composite-name','Hãy đặt tên '
    + (openName === 'tasks' ? 'công việc' : 'ghi chú hoặc mục Bộ nhớ')
    + ' trong ngoặc kép, hoặc kết thúc phần đó bằng dấu chấm phẩy trước yêu cầu tiếp theo.');
  if (parts.length > 3) return reject('composite-limit','Hãy chọn tối đa ba nhóm yêu cầu.');
  const unresolved = groups.flatMap((group,index) => group.reads ? [] : [index + 1]);
  if (unresolved.length) return { ...reject('composite-unresolved',
    'Hãy làm rõ phần ' + unresolved.join(', ') + ' và nêu đối tượng cần đọc.'), unresolved };
  const obligations = [...new Map(groups.flatMap(group => group.reads).map(item => [item.id,item])).values()];
  if (!validCompositeObligations(obligations)) return reject('composite-scope','Hãy nêu rõ phạm vi của từng phép đọc.');
  const views = [...new Set(groups.flatMap(group => group.ramView ?? []))];
  return { intent:'composite', plan:{ composite:true, goal:compositeGoal, obligations,
    ...(views.length === 1 && {ramView:views[0]}) }, obligations,
    goals:groups.map(({ domain,reads }) => ({ domain, scope:domain === 'pc' ? 'windows-current' : 'personal',
      objects:reads.map(({ tool,parameters }) => parameters.query || parameters.action || tool),
      reads, completion:readGoal[domain] })) };
}
