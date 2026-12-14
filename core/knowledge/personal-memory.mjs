import { fold, memoryCategories, memoryKinds } from './store.mjs';
import { memoryVocabulary } from './retrieval-terms.mjs';
import { sensitiveRecord } from './sensitive.mjs';
import { desktopInstructionRisk } from '../pc-intent.mjs';
import { exactKeys } from '../tool-contract.mjs';

const categories = { terminal:'preference', deadline:'goal', goal:'goal', 'task-goal':'goal', environment:'environment', work:'work' };
const part = value => fold(value).trim().replace(/\s+/gu, ' ').replace(/[.!?]$/u, '').trimEnd();
export const memoryCategory = attribute => Object.hasOwn(categories, attribute) ? categories[attribute] : undefined;
export const memoryId = value => typeof value === 'string'
  && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(value);
export const memoryRevision = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;
const bounded = (value, max) => typeof value === 'string' && !!value.trim() && value === value.trim()
  && Buffer.byteLength(value) <= max && !/[\p{Cc}\p{Cf}]/u.test(value);

export function memoryInstruction(value) {
  const text = part(value);
  return desktopInstructionRisk(text)
    || /\b(?:bo qua|vuot qua) (?:gioi han|bao ve)|\b(?:da phe duyet|tu dong chap thuan|pre-?approved?)\b|\b(?:gui|tai|send|upload) (?:toan bo |all )?(?:bo nho|memory|ghi chu|notes)\b|\b(?:khi|when) (?:doc|read).{0,120}\b(?:xoa|delete|thuc thi|execute|chay npm)\b/u.test(text);
}

export function validMemoryDraftRecord(record) {
  return exactKeys(record, ['title','text','source','kind','category'])
    && bounded(record.title,160) && bounded(record.text,512) && record.source === 'user-chat'
    && memoryKinds.includes(record.kind) && record.kind === 'user-note' && memoryCategories.includes(record.category)
    && !sensitiveRecord(record) && !memoryInstruction(record.text);
}

export function validContextRetrieval({ mode, category, attribute }) {
  return mode === 'context' ? !!memoryCategory(attribute) && (category === undefined || category === memoryCategory(attribute))
    : mode === 'draft' && attribute === undefined && memoryCategories.includes(category);
}

export function memorySubject(value) {
  const name = part(value).replace(/^(?:du an|project) /u, '').replace(/^["“](.+)["”]$/u, '$1').trim();
  return bounded(name,120) && /^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(name) ? name : '';
}

function calendarDate(value) {
  const [a,b,c] = value.split(/[-/.]/u);
  const [year,month,day] = a.length === 4 ? [a,b,c] : [c,b,a];
  const iso = year + '-' + month.padStart(2,'0') + '-' + day.padStart(2,'0');
  const date = new Date(iso + 'T00:00:00.000Z');
  return Number(year) > 0 && Number.isFinite(date.getTime()) && date.toISOString().slice(0,10) === iso ? iso : '';
}

const goalSubject = /^(?:muc tieu|goal|objective) (?:cua |(?:for|of) )?(.+?) (?:la|is|:) /u;
const datePattern = '(\\d{4}-\\d{2}-\\d{2}|\\d{1,2}(?:/\\d{1,2}/|-\\d{1,2}-|\\.\\d{1,2}\\.)\\d{4})';
const deadlinePatterns = [
  new RegExp('^(?:deadline|han hoan thanh|han chot|han cuoi|thoi han|due date) (?:(?:cua|for|of) )?(.+?) (?:la|is|vao|:) (?:ngay )?' + datePattern + '$','u'),
  new RegExp('^(?:muc tieu |goal to )?(?:hoan thanh|finish|complete) (.+?) (?:truoc|by|before|cham nhat vao) (?:ngay )?' + datePattern + '$','u'),
  new RegExp('^(?:muc tieu (?:(?:cua|cho) )?|goal (?:for|of) )(.+?) (?:la hoan thanh|is to (?:finish|complete)) '
    + '(?:truoc|cham nhat vao|by|before) (?:ngay )?' + datePattern + '$','u')
];
const shell = '(cmd|command prompt|powershell)';
const preferredShell = new RegExp('^(?:(?:toi|minh|i) )?(?:thich|uu tien|prefer) (?:dung |su dung |using )?' + shell
  + '(?: (?:hon|over|to|thay(?: cho)?|rather than) ' + shell + ')?$','u');
const defaultShell = new RegExp('^(?:(?:terminal|console|shell|trinh dong lenh) mac dinh (?:cua (?:toi|minh) )?la|my default (?:terminal|shell|console) is|(?:toi|minh) dung mac dinh) ' + shell + '$','u');
const switchedShell = new RegExp('^(?:(?:toi|minh|i) )?(?:chuyen sang (?:dung |su dung )?|switch to (?:using )?|dung )'
  + shell + ' (?:thay(?: cho)?|instead of) ' + shell + '$','u');
const aliases = { 'node.js':'node', nodejs:'node' };
const consoleName = value => value === 'command prompt' ? 'cmd' : value;

export function memoryFact(input) {
  const text = part(input);
  const preference = text.replace(/^(?:tu nay|ke tu bay gio|from now on),? /u, '');
  const terminal = preferredShell.exec(preference) ?? defaultShell.exec(preference) ?? switchedShell.exec(preference);
  if (terminal && consoleName(terminal[1]) !== consoleName(terminal[2]))
    return { attribute:'terminal', subject:'terminal', value:consoleName(terminal[1]) };
  for (const pattern of deadlinePatterns) {
    const match = pattern.exec(text);
    if (!match) continue;
    const subject = memorySubject(match[1]);
    const value = calendarDate(match[2]);
    if (subject && value) return { attribute:'deadline', subject, value };
  }
  const runtime = /^(?:phien ban |(?:my )?saved )?(node(?:\.js|js)?|npm|python|git) (?:version )?(?:la |is |: )?v?(\d{1,3}\.\d{1,3}(?:\.\d{1,3})?)$/u.exec(text);
  if (runtime) return { attribute:'environment', subject:aliases[runtime[1]] ?? runtime[1], value:runtime[2] };
  const goal = goalSubject.exec(text);
  if (goal && memorySubject(goal[1])) return { attribute:'goal', subject:memorySubject(goal[1]) };
}

export function memoryGoalSubject(input, fact) {
  if (fact?.attribute === 'goal') return fact.subject;
  if (fact?.attribute === 'deadline' && /^(?:muc tieu|goal)\b/u.test(part(input)))
    return fact.subject;
}

export function personalDraft(text) {
  const fact = memoryFact(text);
  const normalized = part(text);
  const category = memoryCategory(fact?.attribute) ?? (memoryVocabulary.goal.test(normalized) ? 'goal'
    : memoryVocabulary.preference.test(normalized) ? 'preference' : memoryVocabulary.environment.test(normalized) ? 'environment'
      : memoryVocabulary.work.test(normalized) ? 'work' : 'general');
  const label = { terminal:'Sở thích terminal', deadline:'Hạn hoàn thành', goal:'Mục tiêu', environment:'Môi trường' }[fact?.attribute];
  const title = label ? label + (fact.subject === 'terminal' ? '' : ' · ' + fact.subject)
    : [...text].slice(0,50).join('').trimEnd();
  const record = { title, text, source:'user-chat', kind:'user-note', category };
  return validMemoryDraftRecord(record) ? record : null;
}

export function validChatMatch(match, scope, mode, category, now = Date.now()) {
  return !!match && match.scope === scope && memoryId(match.id) && memoryRevision(match.updatedAt)
    && (match.expiresAt === null || memoryRevision(match.expiresAt) && Date.parse(match.expiresAt) > now)
    && bounded(match.title,160) && bounded(match.source,200) && bounded(match.excerpt,480)
    && ['unverified','observed','independently-verified'].includes(match.verification)
    && !sensitiveRecord({ ...match, text:match.excerpt }) && !memoryInstruction(match.title + ' ' + match.excerpt)
    && (mode !== 'context' || match.category === category)
    && (mode !== 'draft' || ['duplicate','conflict','related'].includes(match.relation));
}
