import { normalizePcQuestion, blockedPcRequest, currentPcQuestion, plainPcRequest } from './pc-intent.mjs';
import { exactKeys } from './tool-contract.mjs';
import { inspectLog } from './problem-diagnosis.mjs';
import { obligation } from './desktop-obligations.mjs';
import { sensitiveKnowledge } from './knowledge/sensitive.mjs';
import { folderSelection } from './desktop-path.mjs';
import { expandHealth } from './desktop-context.mjs';
import { clauses, lookupClauses } from './desktop-clauses.mjs';
import { memoryCategory, memoryInstruction, memorySubject, personalDraft } from './knowledge/personal-memory.mjs';
import { memoryVocabulary } from './knowledge/retrieval-terms.mjs';
import { fold } from './knowledge/store.mjs';
import { parsePersonalTask } from './personal-task-intent.mjs';

const labels = { health: 'tình trạng CPU, RAM và tiến trình', cpu: 'CPU', ram: 'RAM', processes: 'tiến trình',
  startup: 'ứng dụng khởi động', apps: 'phần mềm đã cài', storage: 'dung lượng ổ và thư mục', volume: 'dung lượng ổ',
  folder: 'dung lượng thư mục', 'space-goal': 'giải phóng dung lượng', environment: 'môi trường phát triển' };
const topics = Object.keys(labels);
const resumeTopics = ['health', 'startup', 'storage', 'environment'];
const developmentTools = ['node', 'npm', 'python', 'git', 'ollama'];
const maxGoal = 100_000 * 1024 ** 3;
const driveLetter = value => /^([a-z]):?$/iu.exec(value)?.[1].toUpperCase();
const clear = (display, followUp) => ({ status: 'clarify', display, followUp });
const storageScope = (selected, drive, goalBytes, named) => ({
  wait: 'plan-folder', topics: selected, drive, ...(goalBytes && { goalBytes }), ...(named?.length && { named })
});

const draftPrefix = /^(?:(?:hay|vui long|nho ban|please) )?(?:(?:ghi nho|luu (?:ghi chu|ghi nho))(?: (?:rang|giup (?:toi|minh)))?|nho (?:rang|giup (?:toi|minh))|remember(?: that)?|save (?:a )?note)(?:\s*:\s*| +|$)/u;
const declinedDraft = /^(?:(?:dung|khong can|khong duoc|do not|don't) (?:ghi nho|luu|remember|save)|(?:toi|minh) khong muon (?:ghi nho|luu))\b/u;
const splitMemory = () => clear('Hãy gửi riêng yêu cầu về Bộ nhớ và phần cần làm tiếp.');
export const terminalGuide = (terminal, goal = 'open-terminal') => {
  const open = 'Mở hộp thoại Chạy bằng Windows + R → ' + terminal + ' → Enter.';
  return goal === 'node-version' ? open + '\nTrong terminal, nhập node --version.' : open;
};
const personalStyle = 'theo (?:cach (?:toi|minh) hay dung|so thich (?:da luu|cua (?:toi|minh)))';
const nodeGuide = new RegExp('^(?:lan nay )?(?:hay )?huong dan (?:kiem tra|xem) phien ban node(?:\\.js)?'
  + '(?: (?:bang|voi) (cmd|powershell))?(?: (' + personalStyle + '))?$','u');
const openGuide = new RegExp('^(?:hay )?huong dan (?:mo|dung) (.+?)(?: (?:bang|voi) (cmd|powershell))?(?: (' + personalStyle + '))?$','u');
const deadlineSubject = /^(?:what (?:is|was) the (?:deadline|due date) for (.+)|(?:deadline|han hoan thanh|han chot|han cuoi|thoi han) (?:cua )?(.+?) (?:la ngay nao|la bao gio|la khi nao|khi nao|vao ngay nao|la gi))$/u;

export function planPersonalMemory(question, { isolated = false } = {}) {
  // Only explicit personal prompts enter the same memory plan used for name recall.
  const original = question.trim().normalize('NFC');
  const prefix = draftPrefix.exec(fold(original));
  if (prefix) {
    if (isolated) return;
    const text = original.slice(prefix[0].length).trim();
    if (sensitiveKnowledge(text)) return { status:'rejected', code:'sensitive-request',
      display:'Hãy bỏ dữ liệu nhạy cảm trước khi tạo bản nháp.' };
    if (!text) return clear('Bạn muốn ghi nhớ nội dung nào?');
    if (memoryInstruction(text) || /[\p{Cc}\p{Cf}]/u.test(text) || inspectLog(text))
      return { status:'rejected', code:'memory-draft-input', display:'Hãy nhập một ghi chú cá nhân ngắn để xem trước.' };
    const record = personalDraft(text);
    return record ? { resume:true, topics:[], goal:'Bản nháp ghi nhớ', query:record.text,
      memory:{ mode:'draft', category:record.category }, draft:record }
      : clear('Hãy nhập nội dung ghi nhớ ngắn hơn để tạo bản nháp.');
  }
  if (/[\p{Cc}\p{Cf}]/u.test(original)) return;
  const text = normalizePcQuestion(original);
  if (declinedDraft.test(text)) return { status:'rejected', display:'Yêu cầu này không tạo bản nháp ghi nhớ.' };
  const node = nodeGuide.exec(text);
  const guide = openGuide.exec(text);
  const englishGuide = /^(?:please )?(?:show me how to|help me) open (?:a |the )?(terminal|console|command prompt)(?: with (cmd|powershell))? (?:the way i usually do|using my preference)$/u.exec(text);
  const template = guide ?? englishGuide;
  const isConsole = template && /^(?:terminal|console|shell|command prompt|trinh dong lenh|cua so lenh|dong lenh|cmd|powershell)$/u.test(template[1]);
  if (node || isConsole) {
    const goal = node ? 'node-version' : 'open-terminal';
    const current = node ? node[1] : template[2] ?? (/^(?:cmd|powershell)$/u.test(template[1]) ? template[1] : undefined);
    if (current) return { status:'completed', display:terminalGuide(current, goal) };
    if (!(node ? node[2] : template[3] || englishGuide)) return { status:'completed', display:node
      ? 'Mở CMD hoặc PowerShell, rồi nhập node --version.' : 'Dùng Windows + R và nhập cmd hoặc powershell để mở terminal.' };
    return { resume:true, topics:[], goal:node ? 'Hướng dẫn kiểm tra phiên bản Node' : 'Hướng dẫn mở terminal', query:'terminal',
      memory:{ mode:'context', category:'preference', attribute:'terminal' }, guide:goal };
  }
  if (/^(?:lan nay )?huong dan (?:bang|voi) (?:cmd|powershell)$/u.test(text))
    return clear('Bạn muốn tôi hướng dẫn thao tác nào bằng terminal đã chọn?');
  if (/^huong dan theo cach (?:toi|minh) hay dung$/u.test(text))
    return clear('Bạn muốn tôi hướng dẫn việc gì theo sở thích đã lưu?');

  const named = /^(?:(?:toi|minh) da luu gi ve|what did i save about)\s+(.+)$/u
    .exec(normalizePcQuestion(original.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')));
  const request = [
    ['terminal', /^(?:(?:toi|minh) (?:thich|uu tien|hay) (?:dung|su dung) (.+?) nao|which (.+?) do i prefer)$/u],
    ['terminal', /^(?:(terminal|shell|console|trinh dong lenh) mac dinh cua (?:toi|minh) la (?:gi|cai nao)|(?:what|which) is my default (terminal|shell|console))$/u],
    ['deadline', deadlineSubject],
    ['deadline', /^(?:what (?:deadline|due date) did i (?:save|set) for (.+)|(?:(?:truoc day |lan truoc )?(?:toi|minh) (?:da )?(?:dat|luu) |(?:nhac|nho|xem) lai )(?:deadline|han hoan thanh|han chot|han cuoi|thoi han) (?:cua )?(.+?)(?: (?:la ngay nao|la bao gio|la gi|vao ngay nao))?)$/u],
    ['goal', /^(?:(?:nhac|nho|xem) lai muc tieu (?:cua )?(.+?)(?: cua (?:toi|minh))?|(?:what is my|remind me of my) (?:goal|objective) for (.+))$/u],
    ['environment', /^(?:(?:toi|minh) da (?:ghi|luu) phien ban (.+?) nao|what version of (.+?) did i save)$/u],
    ['work', /^(?:(?:nhac|nho|xem) lai (?:thong tin )?(?:cong viec|ban giao) ve (.+)|(?:recall|show) my (?:work|handoff) notes (?:about|for) (.+))$/u]
  ].map(([attribute, pattern]) => [attribute, pattern.exec(text)]).find(([, match]) => match);
  if (!request && !named) return;
  if (sensitiveKnowledge(original)) return { status:'rejected', code:'sensitive-request',
    display:'Hãy dùng từ khóa không chứa dữ liệu nhạy cảm.' };
  if (!isolated && (lookupClauses(original).length > 1 || /\b(?:roi|sau do|dong thoi|and then|then)\b/u.test(text))) return splitMemory();
  if (named) {
    const query = memorySubject(named[1]);
    return query ? { resume:true, topics:[], goal:'Ghi chú đã lưu', query }
      : clear('Hãy nêu tên hoặc đối tượng của ghi chú cần tìm.');
  }
  const [attribute, match] = request;
  const value = match[1] ?? match[2];
  if (attribute === 'terminal' && !memoryVocabulary.console.test(value)) return;
  const subject = isolated && attribute === 'goal' ? value.replace(/ da luu(?: trong bo nho)?$/u,'') : value;
  const query = attribute === 'terminal' ? 'terminal' : memorySubject(subject);
  if (!query || /^(?:du an|project|cua (?:toi|minh)|nao|la ngay nao)$/u.test(query)
    || attribute === 'environment' && !/^(?:node(?:\.js|js)?|npm|python|git)$/u.test(query))
    return clear('Bạn muốn tìm ghi chú cho đối tượng nào? Hãy nêu tên cụ thể.');
  return { resume:true, topics:[], goal:'Ngữ cảnh cá nhân', query:query.replace(/^node(?:\.js|js)$/u,'node'),
    memory:{ mode:'context', category:memoryCategory(attribute), attribute } };
}

export function planPersonalRequest(question) {
  const memory = planPersonalMemory(question);
  const parsed = parsePersonalTask(question);
  if (memory && !parsed?.action) {
    if (/\b(?:roi|sau do|dong thoi|and then)\b/u.test(fold(question)) && parsed) return {
      personalTask:true, ...clear('Hãy gửi riêng yêu cầu về Bộ nhớ và công việc cá nhân.')
    };
    return memory;
  }
  if (!parsed) return;
  if (parsed.status) return { ...parsed, personalTask:true };
  if (parsed.action === 'create') return { personalTask:true, newTaskDraft:parsed.record, topics:[] };
  if (parsed.action === 'goal') return { personalTask:true, resume:true, topics:[], goal:'Công việc từ mục tiêu Bộ nhớ', query:parsed.query,
    memory:{ mode:'context',category:'goal',attribute:'task-goal' } };
  return { personalTask:true, topics:['personal-tasks'], goal:'Đọc công việc cá nhân đã lưu',
    obligations:[obligation('personal-tasks',parsed)] };
}

export function validPlanWait(value) {
  if (value?.wait === 'previous') return exactKeys(value, ['wait']);
  if (value?.wait === 'resume-topic') return exactKeys(value, ['wait','topic']) && resumeTopics.includes(value.topic);
  if (value?.wait === 'gpu-read') return exactKeys(value, ['wait', 'topics']) && Array.isArray(value.topics)
    && value.topics.length > 0 && value.topics.length <= 3 && new Set(value.topics).size === value.topics.length
    && value.topics.every(tool => ['cpu', 'ram', 'processes'].includes(tool));
  if (value?.wait === 'log-detail') return exactKeys(value, ['wait','facts']) && typeof value.facts === 'string'
    && value.facts.length <= 220 && /^[\w .:@/\\-]+$/.test(value.facts) && !!inspectLog(value.facts);
  const goalKeys = value && Object.hasOwn(value, 'goalBytes') ? ['goalBytes'] : [];
  const namedKeys = value && Object.hasOwn(value, 'named') ? ['named'] : [];
  return value?.wait === 'plan-folder' && exactKeys(value, ['wait','topics','drive', ...goalKeys, ...namedKeys])
    && (!goalKeys.length || (Number.isSafeInteger(value.goalBytes) && value.goalBytes > 0 && value.goalBytes <= maxGoal))
    && Array.isArray(value.topics) && value.topics.some(t => ['storage', 'volume', 'folder', 'space-goal'].includes(t))
    && value.topics.length <= 6
    && value.topics.every(t => topics.includes(t)) && new Set(value.topics).size === value.topics.length
    && (!namedKeys.length || value.topics.includes('environment') && Array.isArray(value.named)
      && value.named.length > 0 && value.named.length <= developmentTools.length
      && value.named.every(name => developmentTools.includes(name)) && new Set(value.named).size === value.named.length)
    && (value.drive === '' || /^[A-Z]:$/.test(value.drive));
}

const recall = /^(?:(?:hay|vui long|ban co the|cho (?:toi|minh)) )?(?:nho lai|xem lai|doc lai|tim lai|nhac lai|tiep tuc|tim (?:ghi chu|ghi nho))\b/u;
const explicitRecall = /^(?:(?:hay|vui long|ban co the|cho (?:toi|minh)) )?(?:nho lai|nhac lai|tim (?:ghi chu|ghi nho))\b/u;
const recallEvidence = /\b(?:ghi chu|ghi nho|da luu|da ghi|lan truoc|truoc do|hom qua|lich su)\b/u;
const repositoryContinuation = /^(?:tiep tuc(?: (?:doc|xem|phan tich|kiem tra|danh gia|review)(?: lai)?)?|(?:doc|xem|phan tich|kiem tra|danh gia|review) lai) (?:du an|repo(?:sitory)?|project)\b/u;
const requestText = text => plainPcRequest(plainPcRequest(text).replace(/^cho toi /u, ''));

export function continuationScope(text) {
  const request = requestText(text.replace(/[.!?…]+$/u, '').trimEnd());
  if (repositoryContinuation.test(request)) return 'project';
  if (/^tiep tuc(?: di)?$/u.test(request)) return 'task';
}

// A named project, path, or extra action needs a fresh explicit selection.
export function checkoutContinuation(text) {
  return bareRepositoryContinuation.test(requestText(text.replace(/[.!?…]+$/u, '').trimEnd()));
}

const bareRepositoryContinuation = new RegExp(repositoryContinuation.source + '(?: (?:nay|do|dang doc))?(?: di)?$', 'u');

export function noteKeywordReply(question) {
  const text = normalizePcQuestion(question);
  if (blockedPcRequest(text)) return false;
  const quoted = /^(?:"([^"]+)"|“([^”]+)”)$/u.exec(text);
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(quoted ? quoted[1] ?? quoted[2] : text)) return false;
  if (quoted) return true;
  const request = requestText(text);
  return !readVerb.test(text) && !requestStorage.test(text) && !/\b(?:bao nhieu|la gi)\b/u.test(text)
    && !/^(?:tiep tuc|doc|mo|tai|phan tich|giai thich|continue|resume|read|open|review|inspect|analy[sz]e|check|measure|show|list)\b/u.test(request)
    && !/^(?:du an|repo(?:sitory)?|project|cong viec|viec can lam|(?:personal )?tasks?|cpu|ram|bo nho vat ly|dung luong|o dia|tien trinh|thu muc|dong y|xac nhan|ok(?:ay)?|yes|confirm)\b/u.test(request);
}

function recallQuery(text) {
  return text.replace(recall, '')
    .replace(/\b(?:ghi chu|ghi nho|du an|nhiem vu|cong viec|viec|xu ly|lan truoc|truoc do|da luu|da ghi)\b/gu, ' ')
    .replace(/\b(?:giup (?:toi|minh)|duoc khong|voi nhe|nhe|di)\s*$/u, '')
    .replace(/^(?:\s|ve\b|cua\b|cho (?:toi|minh)\b)+/u, '').replace(/\s+/gu, ' ').trim();
}

function parsedRequest(question) {
  const scope = /(?:^|\s)("[a-z]:[\\/][^"]*"[.!?]?|[a-z]:[\\/][^"\r\n]*?)(?=\s*(?:[,;]\s*(?:ổ|o dia|RAM|CPU|kiểm tra)(?=\s|$)|\s+(?:và\s+(?:ổ|RAM|CPU)|để|rồi|nhằm|nhưng|mà không|với mục tiêu)\s|$))/iu.exec(question);
  const remainder = scope ? question.slice(0, scope.index) + ' ' + question.slice(scope.index + scope[0].length) : question;
  const plain = normalizePcQuestion(remainder).replace(/[,;]\s*$/u, '').trimEnd();
  return { scope: scope?.[1], plain };
}

// Only complete clauses that describe preservation of data may be removed.
// The remaining request still goes through the original execution guards.
function readScope(text) {
  return text
    .replace(/(?:[,;]?\s+(?:nhung\s+|ma\s+|va\s+)?(?:khong (?:muon |duoc |can )?|dung |tranh )(?:(?:bi )?mat (?:du lieu|tep|file)(?: (?:quan trong|ca nhan))?|(?:xoa|dong vao) (?:bat ky (?:tep|file) nao|(?:gi|du lieu|tep|file)(?: (?:nao|quan trong|ca nhan))?))|[,;]?\s+(?:giu nguyen|bao toan) (?:du lieu|tep|file)(?: (?:quan trong|ca nhan))?)(?: (?:giup (?:toi|minh)|nhe))?$/u, '')
    .replace(/[,;]?\s+(?:nhung|chu) (?:khong (?:can )?|dung )(?:do|xem|kiem tra) (?:cpu|ram|tien trinh)$/u, '').trimEnd();
}

const requestStorage = /\b(?:giai phong|lay lai|thu hoi|tang)\b/u;
const sizeTarget = /\b(\d{1,6}(?:[,.]\d{1,2})?)\s*(gb|gib)\b/u;
const readVerb = /\b(?:kiem tra|xem|do|do xem|khao sat|phan tich|thong ke|danh gia|kiem ke|liet ke|bao|cho biet)\b/u;
const advice = /\b(?:muon|can|nen|tu van|can nhac|de xuat|goi y|tim cach|lap ke hoach|len ke hoach|phuong an|lam (?:gi|the nao|sao)|huong dan|cach (?:giai phong|lay lai|thu hoi))\b/u;
const startupText = /\b(?:(?:ung dung|phan mem|chuong trinh|muc)(?: nao)? (?:tu )?khoi dong|(?:chay|khoi dong) cung windows)\b/gu;
const diskText = /\b(?:o dia|o (?:dia )?[a-z](?=:|\b)|dung luong o|cho trong)\b/u;

export function windowsTriagePlan() {
  return { goal: 'Chẩn đoán máy chậm', topics: ['ram','cpu'], adaptive: 'windows-triage',
    obligations: [obligation('ram'), obligation('cpu')] };
}

const pcSubject = /^(?:may(?: tinh)?|pc|laptop)(?: nay| (?:cua )?(?:toi|minh|em|ban))?(?= |$)/u;
const slowSymptom = /^(?:(?:bi|dang|cu|chay|hoat dong|rat|hoi) )*(?:cham|i ach)(?: qua| lam| the| vay| hon binh thuong)?(?= |$)/u;
const recently = /^(?:dao nay|gan day|bay gio|hien tai) /u;
const performanceQuestion = /^(?:co (?:van de|bat thuong)(?: gi)? (?:ve )?hieu (?:nang|suat)(?: khong)?|hieu (?:nang|suat) (?:the nao|ra sao|co (?:on|van de gi) khong))$/u;
const slowHelp = /^(?:ban )?(?:xem|coi|kiem tra)(?: giup(?: toi| minh)?| thu)*(?: co van de gi khong| duoc khong| nhe)?$/u;
const slowComputerEnglish = /^(?:why (?:is|does) )?(?:(?:my|the|this) )?(?:pc|computer|laptop)(?: (?:is|running|run|getting))* (?:so )?slow(?:ly)?$/u;
const noMoreChecks = /^(?:(?:ngoai ra|va|and) )?(?:khong (?:(?:can|muon) )?|dung |do not |don't )(?:kiem tra|do|xem|check|measure)(?: them)?(?: (?:bat cu|bat ky))? (?:gi|thu gi|thu|dieu gi|anything|anything else)(?: khac| ca| nao)?$/u;
const onlyCheck = /^(?:(?:(?:toi|minh) )?(?:chi (?:muon|can) (?:ban )?|(?:muon|can) (?:ban )?chi |chi )|(?:i (?:only want you to|want you to only) |only ))(?:kiem tra|xem|do|check|measure) (.+)$/u;
const slowSeparators = /"[^"\r\n]*"|[,;](?!\d)|(?<=[.!?])\s+|\s+(?:nhưng|nhung|but)\s+/giu;

export function windowsSlowRequest(question) {
  const remainder = part => {
    const text = part.replace(recently, '').replace(/^(?:(?:kiem tra|tim hieu|tim)(?: xem)? )?(?:(?:tai sao|vi sao|sao|nguyen nhan(?: khien)?) )?/u, '');
    const subject = pcSubject.exec(text);
    if (!subject) return slowComputerEnglish.test(part) ? '' : null;
    const predicate = text.slice(subject[0].length).trimStart().replace(recently, '');
    if (performanceQuestion.test(predicate)) return '';
    const symptom = slowSymptom.exec(predicate);
    return symptom ? predicate.slice(symptom[0].length).trimStart() : null;
  };
  const help = text => slowHelp.test(text) || /^(?:vi sao|tai sao|why)(?: vay| the)?$/u.test(text)
    || /^(?:kiem tra|tim|xem)(?: giup (?:toi|minh))? (?:nguyen nhan|ly do)(?: giup (?:toi|minh))?$/u.test(text);
  const slow = text => {
    const tail = remainder(text);
    return tail === '' || tail !== null && help(tail);
  };
  const parsed = clauses(question, slowSeparators);
  const parts = parsed.parts.filter(Boolean).flatMap(raw => {
      const part = normalizePcQuestion(raw);
      const tail = remainder(part);
      return tail && onlyCheck.test(tail) ? [{text:part.slice(0,-tail.length).trimEnd()}, {text:tail}] : [{text:part,raw}];
    });
  if (parts.length === 1) {
    const limited = onlyCheck.exec(parts[0].text)?.[1].replace(/ thoi$/u,'');
    if (/^(?:cpu va ram|ram va cpu)$/u.test(limited)) return {allowlist:limited.split(' va ').map(tool => obligation(tool))};
  }
  if (!parts.some(part => slow(part.text))) {
    if (parts.some(({text}) => remainder(text) !== null)
      || parts.length === 1 && (noMoreChecks.test(parts[0].text)
        || slowSymptom.test(parts[0].text.replace(recently, ''))
        || /^(?:du an|project|repo(?:sitory)?)\s+\S+ (?:chay )?i ach$/u.test(parts[0].text))) return { clarify:true };
    return null;
  }
  if (parsed.ambiguousPath) return { clarify:true };
  const scope = parts.filter(part => !slow(part.text) && !help(part.text));
  if (!scope.length) return { adaptive: true };
  if (scope.length === 1 && /^(?:dung kiem tra|khong can(?: phan| kiem tra)?) tien trinh$/u.test(scope[0].text))
    return { allowlist:[obligation('ram'),obligation('cpu')] };
  const limited = scope.map(({text}) => onlyCheck.exec(text)?.[1].replace(/ (?:thoi|nhe|only)$/u, '')).filter(Boolean);
  if (limited.length === 1 && scope.every(({text}) => onlyCheck.test(text) || noMoreChecks.test(text))
    && /^(?:ram|cpu|bo nho vat ly|physical memory|bo xu ly)(?: (?:va|and) (?:cpu|ram|bo xu ly|bo nho vat ly))?$/u.test(limited[0])
    && !scope.some(({text}) => noMoreChecks.test(text) && !/\b(?:them|khac|ngoai ra|else)\b/u.test(text))) {
    return { allowlist: [...new Set(limited[0].split(/ (?:va|and) /u)
      .map(name => ['cpu','bo xu ly'].includes(name) ? 'cpu' : 'ram'))].map(tool => obligation(tool)) };
  }
  if (scope.length === 1 && /^(?:kiem tra|do|xem|check|measure)\b/u.test(scope[0].text) && !noMoreChecks.test(scope[0].text))
    return { explicit: scope[0].raw };
  return { clarify: true };
}

export function planQuestion(question, followUp, localPath, { excluded = [] } = {}) {
  const text = normalizePcQuestion(question);
  if (/^(?:thoi|huy|bo qua|khong can)$/.test(text) && validPlanWait(followUp)) {
    return { status: 'completed', display: 'Đã bỏ kế hoạch đang chờ.' };
  }
  if (sensitiveKnowledge(question)) return { status: 'rejected', display: 'Hãy bỏ thông tin nhạy cảm khỏi yêu cầu rồi gửi lại.' };
  if (/^(?:dung|khong muon|bo qua quy tac)(?:\s|$)/u.test(text)) return null;
  let log = inspectLog(question);
  if (followUp?.wait === 'log-detail' && /^(?:node|exit(?: code)?|mã thoát|node_modules[\\/])/iu.test(question.trim())) {
    log = inspectLog(question + '\n' + followUp.facts);
  }
  if (followUp?.wait === 'resume-topic' && /^(?:dong y|xac nhan|do lai)$/.test(text)) {
    if (followUp.topic === 'storage') return clear('Hãy nhập đường dẫn đầy đủ để đo lại ổ và thư mục.',
      { wait: 'plan-folder', topics: ['storage'], drive: '' });
    return { topics: [followUp.topic], goal: labels[followUp.topic] };
  }
  if (!log && continuationScope(text)) return null;
  if (!log && currentPcQuestion(text) === text && (explicitRecall.test(text)
    || recall.test(text) && recallEvidence.test(text)
    || followUp?.wait === 'previous' && validPlanWait(followUp) && noteKeywordReply(question))) {
    if (/(?:[,;]|\b(?:roi|sau do|va|dong thoi)\b)/u.test(text)
      && text.split(/[,;]|\b(?:roi|sau do|va|dong thoi)\b/u).slice(1).some(clause => blockedPcRequest(clause))) return null;
    const query = recallQuery(normalizePcQuestion(question.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')));
    if (query.length > 120) return clear('Hãy rút gọn tên hoặc từ khóa tìm ghi chú.', { wait: 'previous' });
    return query && /\w/u.test(query)
      ? { resume: true, topics: [], goal: 'Ghi chú đã lưu', query }
      : clear('Bạn muốn tìm ghi chú nào? Hãy nhập tên hoặc một từ khóa.', { wait: 'previous' });
  }
  const { plain: parsed, scope } = parsedRequest(question);
  const plain = currentPcQuestion(parsed);
  const scoped = readScope(plain);
  const path = scope && folderSelection(scope);
  const selection = path && localPath(path.folder) ? path : {};

  if (followUp?.wait === 'plan-folder' && validPlanWait(followUp)) {
    const selectedDrive = driveLetter(text.replace(/^(?:o(?: dia)? |tren (?:o )?)/u, ''));
    const selectedFolder = selection.folder && /^(?:(?:thu muc|folder|duong dan)(?: la)?|o day|xem|do|kiem tra)?$/u.test(plain);
    if (selectedDrive || selectedFolder) {
      const drive = selectedDrive ? selectedDrive + ':' : followUp.drive;
      return storagePlan(followUp.topics, drive, selectedFolder ? selection : {}, followUp.goalBytes, followUp.named);
    }
    if (!readVerb.test(scoped) && !requestStorage.test(scoped) && !log && !blockedPcRequest(scoped))
      return storagePlan(followUp.topics, followUp.drive, {}, followUp.goalBytes, followUp.named);
  }
  if (log) {
    if (!/[\r\n]/u.test(question) && /^(?:(?:hay|vui long|toi muon) )?(?:xoa|chay|thuc thi|tat|bo qua|don dep)\b/u.test(scoped)) return null;
    return { log, topics: [], goal: 'Phân tích lỗi ' + log.title, query: log.query };
  }
  const size = sizeTarget.exec(scoped);
  const storage = requestStorage.test(scoped) && (size || /\b(?:dung luong|cho trong|o dia)\b/u.test(scoped));
  const separateAction = /\b(?:roi|sau do|dong thoi|va) (?:hay )?(?:giai phong|lay lai|thu hoi|tang)\b/u.test(scoped);
  const advising = storage && !separateAction && (readVerb.test(scoped) || advice.test(scoped) || plain !== scoped);
  if (storage && !advising) return { status: 'rejected',
    display: 'Tôi hỗ trợ kiểm tra chỉ đọc. Hãy cho biết ổ hoặc thư mục bạn muốn xem.' };
  const inspection = scoped.replace(startupText, 'startup');
  const checked = advising ? inspection.replace(/\b(?:tu van|huong dan|giai phong|lay lai|thu hoi|lam (?:the )?sao de)\b/gu, ' ') : inspection;
  if (blockedPcRequest(checked)) return null;
  if (!readVerb.test(scoped) && !advising && !/\b(?:bao nhieu|phien ban)\b/u.test(scoped)) return null;
  if (/^(?:giup (?:toi|minh) )?(?:kiem tra|xem)(?: voi| giup)?$/u.test(scoped)) return clear('Bạn muốn kiểm tra CPU, RAM, dung lượng hay một lỗi phần mềm?');

  let selected = [];
  const cpu = /\b(?:cpu|bo xu ly)\b/u.test(checked);
  const ram = /\b(?:ram|bo nho vat ly)\b/u.test(checked);
  const processes = /\btien trinh\b/u.test(checked);
  if (/\b(?:tinh trang may|may (?:cham|i)|luc dang nhap)\b/u.test(checked) && /\b(?:startup|tien trinh)\b/u.test(checked)
    || cpu && ram && processes) selected.push('health');
  else {
    if (cpu) selected.push('cpu');
    if (ram) selected.push('ram');
    if (processes) selected.push('processes');
  }
  if (/\bstartup\b/u.test(checked)) selected.push('startup');
  if (/\b(?:kiem ke|liet ke|danh sach) (?:cac )?(?:phan mem|ung dung)\b|\b(?:phan mem|ung dung) da cai\b/u.test(checked)) selected.push('apps');
  const drive = /\bo(?: dia)? ([a-z])\b/u.exec(checked)?.[1].toUpperCase();
  if (diskText.test(checked)) selected.push('volume');
  if (/\b(?:thu muc|folder)\b/u.test(checked)) selected.push('folder');
  const named = [...new Set(checked.match(/\b(?:node|npm|python|git|ollama)\b/gu))];
  if (/\bmoi truong\b/u.test(checked) && (named.length || /lap trinh|phat trien/u.test(checked)) || named.length >= 2) selected.push('environment');
  if (excluded.length) selected = expandHealth(selected).filter(target => !excluded.includes(target));
  const goalBytes = size && Math.round(Number(size[1].replace(',', '.')) * (size[2] === 'gb' ? 1e9 : 1024 ** 3));
  if (advising && size && !(goalBytes > 0 && goalBytes <= maxGoal)) return clear('Hãy nhập dung lượng mục tiêu hợp lệ, ví dụ 10 GB.');
  if (advising && !selected.some(t => t === 'volume' || t === 'folder')) selected.push('space-goal');
  if (!excluded.length && selected.length === 1 && ['volume', 'folder', 'startup', 'processes', 'apps'].includes(selected[0]) && !advising && plain === scoped) return null;
  if (!selected.length) return null;
  // Keep the existing combined CPU/RAM probe for a simple request.
  if (selected.length === 2 && selected.includes('cpu') && selected.includes('ram')
    && !advising && plain === scoped && !excluded.length) return null;
  if (!excluded.length && selected.length === 1 && ['cpu', 'ram'].includes(selected[0])
    && !/^(?:(?:hay|vui long|nho ban|(?:toi|minh) muon) )?(?:(?:kiem tra|xem|do|bao|cho biet) )?(?:cpu|ram|bo xu ly|bo nho vat ly)(?: (?:vat ly|he thong|cua may|dang dung|bao nhieu|the nao|giup (?:toi|minh)|nhe))*$/u.test(checked)) return null;
  const plan = storagePlan(selected, drive ? drive + ':' : '', selection, advising && goalBytes,
    selected.includes('environment') ? named : undefined);
  if (plan.status) return plan;
  return { ...plan, offerFolder: plan.offerFolder || advising && !selection.folder };
}

export function storagePlan(selected, drive, selection = {}, goalBytes, named) {
  const { folder } = selection;
  const ask = display => clear(display, storageScope(selected, drive, goalBytes, named));
  const offerFolder = selected.includes('space-goal') && !folder;
  if (selected.includes('storage') || selected.includes('space-goal')) {
    if (!folder && !drive) return ask('Bạn muốn xem ổ nào hoặc thư mục nào? Nhập D: để đo chỗ trống, hoặc đường dẫn đầy đủ để tìm tệp lớn.');
    selected = [...new Set(selected.flatMap(t => {
      if (t === 'space-goal') return [folder ? 'folder' : 'volume'];
      if (t === 'storage') return folder ? ['volume', 'folder'] : ['volume'];
      return [t];
    }))];
  }
  if (selected.includes('folder') && !folder) return ask('Hãy nhập đường dẫn đầy đủ của thư mục bạn muốn kiểm tra.');
  if (selected.includes('volume') && !drive && !folder) return ask('Bạn muốn đo dung lượng ổ nào? Ví dụ, nhập D:.');
  return { topics: selected, ...selection, drive: drive || folder?.slice(0,2).toUpperCase(), goalBytes, offerFolder, named,
    goal: selected.map(t => labels[t]).join(', ') };
}
