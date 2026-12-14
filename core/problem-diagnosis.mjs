import { explainProjectFailure, nodeVersionGuidance, suppliedNodeVersions } from './trusted-diagnostics.mjs';
import { normalizePcQuestion } from './pc-intent.mjs';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { getSystemErrorMap } from 'node:util';
import { compactTask, retireHistory } from './desktop-task-state.mjs';
import { exactKeys } from './tool-contract.mjs';

const systemErrors = {
  ECONNREFUSED: ['Đích đã từ chối kết nối.', 'Dịch vụ có thể chưa lắng nghe hoặc host/cổng không đúng.',
    'Tìm host và cổng trong log hoặc cấu hình của thao tác lỗi. Sau đó đối chiếu trạng thái lắng nghe ở đích.'],
  ENOENT: ['Thao tác không tìm thấy tệp, thư mục hoặc một thành phần đường dẫn.',
    'Đường dẫn, thư mục làm việc hoặc tên chương trình được gọi có thể khác dự kiến.',
    'Đối chiếu syscall, đường dẫn và thư mục làm việc của chính tiến trình lỗi.'],
  EACCES: ['Hệ thống từ chối quyền truy cập yêu cầu.',
    'Tài khoản của tiến trình, quyền tài nguyên hoặc chính sách hệ thống có thể giới hạn thao tác.',
    'Xác định thao tác bị từ chối, tài nguyên và tài khoản thực thi.'],
  ETIMEDOUT: ['Thao tác kết nối hoặc gửi không nhận phản hồi đúng hạn.',
    'Đích có thể phản hồi chậm, gián đoạn hoặc không thể tiếp cận.',
    'Đối chiếu thời hạn, thời điểm và nhật ký ở hai đầu trước khi quy lỗi.'],
  EADDRINUSE: ['Tiến trình không thể bind vào địa chỉ hoặc cổng đang được dùng.',
    'Một dịch vụ khác hoặc một phiên đang chạy của cùng ứng dụng có thể giữ địa chỉ.',
    'Đối chiếu địa chỉ, cổng và tiến trình đang lắng nghe trước khi chọn cách xử lý.']
};

const npmEngines = 'https://docs.npmjs.com/cli/v11/configuring-npm/package-json#engines';
const moduleResolution = 'https://nodejs.org/api/modules.html#all-together';
const specificErrors = {
  EBADENGINE: {
    ...explainProjectFailure('', 'EBADENGINE', { node: '' }),
    hypotheses: 'Thông thường engines là cảnh báo. Cấu hình engine-strict có thể khiến npm từ chối cài. Hãy xem loại dòng và mã thoát.',
    source: npmEngines, sourceTitle: 'npm, package.json engines'
  },
  MODULE_NOT_FOUND: {
    observation: 'Node.js không phân giải được tên gói hoặc đường dẫn module mà bên gọi yêu cầu.',
    hypotheses: 'Tên import có thể sai, tệp tương đối có thể thiếu hoặc dependency có thể không nằm trong cây đã cài.',
    suggestion: 'Tìm import và tệp gọi trong stack. Với đường dẫn tương đối, kiểm tra tệp từ thư mục tệp gọi. Với tên gói, đối chiếu tên trong manifest, lockfile và log cài.',
    source: moduleResolution, sourceTitle: 'Node.js, CommonJS module resolution'
  },
  ERR_MODULE_NOT_FOUND: {
    observation: 'Trình nạp ES module của Node.js không phân giải được module được yêu cầu.',
    hypotheses: 'Tên gói, đường dẫn tương đối, phần mở rộng hoặc dependency đã cài có thể khác dự kiến.',
    suggestion: 'Xác định import và tệp gọi. Kiểm tra đường dẫn kèm phần mở rộng với import tương đối. Với tên gói, đối chiếu manifest và lockfile.',
    source: 'https://nodejs.org/api/esm.html#resolution-and-loading-algorithm', sourceTitle: 'Node.js, ES module resolution'
  }
};

const errorCodes = text => [...new Set(Array.from(text.matchAll(
  /\b(?:ECONNREFUSED|ENOENT|EACCES|ETIMEDOUT|EADDRINUSE|EBADENGINE|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)\b/giu),
  match => match[0].toUpperCase()))];

function errorEntry(code) {
  const specific = Object.hasOwn(specificErrors, code) && specificErrors[code];
  if (specific) return { code, meaning: specific.observation, hypotheses: specific.hypotheses, check: specific.suggestion,
    source: specific.source, sourceTitle: specific.sourceTitle };
  if (!Object.hasOwn(systemErrors, code)) return null;
  const [meaning, hypotheses, check] = systemErrors[code];
  return { code, meaning, hypotheses, check, source: 'https://nodejs.org/api/errors.html#common-system-errors',
    sourceTitle: 'Node.js, Common system errors' };
}

export function technicalError(text) {
  const codes = errorCodes(text);
  return codes.length === 1 ? errorEntry(codes[0]) : null;
}

export function technicalEvidence(entry, observed, facts = [], inferred = false) {
  const missing = entry.code === 'ECONNREFUSED'
    ? (observed ? 'Log chưa xác định' : 'Thông tin hiện có chưa xác định')
      + ' dịch vụ nào gặp lỗi. Chưa xác nhận nguyên nhân. Cần host, cổng và thao tác phát sinh kết nối.'
    : 'Bằng chứng từ thao tác và môi trường xảy ra lỗi. Chưa xác nhận nguyên nhân trên máy.';
  return [
    observed ? (inferred ? 'Quan sát · Dòng lỗi phù hợp với ' : 'Quan sát · Nhật ký có mã ') + entry.code + '.'
      : 'Ý nghĩa · ' + entry.code,
    ...facts,
    entry.meaning,
    'Khả năng · ' + entry.hypotheses,
    'Còn thiếu · ' + missing,
    ...(entry.nodeVersions ? nodeVersionGuidance(entry.nodeVersions) : ['Kiểm tra tiếp · ' + entry.check]),
    'Nguồn · ' + entry.sourceTitle + ' · ' + entry.source
  ].join('\n');
}

export function fixedDefinition(question) {
  const entry = technicalError(question);
  if (!entry) return null;
  const code = entry.code.toLowerCase();
  const text = normalizePcQuestion(question).replace(/ (?:trong|in) node(?:[.]js)?$/u, '');
  return [code, 'loi ' + code + ' la gi', code + ' la gi', code + ' nghia la gi',
    code + ' co nghia la gi', code + ' co y nghia gi', 'what does ' + code + ' mean', 'what is ' + code,
    'giai thich loi ' + code, 'giai thich ' + code, 'explain ' + code, 'define ' + code].includes(text) ? entry : null;
}

const diagnosisCue = /^(?:chan doan|phan tich (?:loi|nguyen nhan)|vi sao|tai sao|nguyen nhan (?:la gi|do dau)|cach (?:kiem tra|xu ly)|(?:toi )?can lam gi|why|diagnose|troubleshoot|how (?:do|can|should|to))\b/u;
const diagnosticClauses = text => text.split(/[.,;!?]\s+/u);

export function suppliedDiagnosis(question) {
  const entry = technicalError(question);
  if (!entry) return null;
  const nodeVersions = entry.code === 'EBADENGINE' && suppliedNodeVersions(question);
  if (nodeVersions) return { ...entry, nodeVersions };
  const text = normalizePcQuestion(question);
  return diagnosticClauses(text).slice(1).some(part => diagnosisCue.test(part)) ? entry : null;
}

export function diagnosticQuestion(question) {
  return suppliedDiagnosis(question) ?? (diagnosisCue.test(normalizePcQuestion(question)) ? technicalError(question) : null);
}

export function projectProblem(text) {
  return /\b(?:du an|project|repo(?:sitory)?)\b/u.test(text)
    && /\b(?:loi|that bai|khong (?:chay|khoi dong|build|cai) duoc|(?:won['’]t|fails? to|doesn['’]t) (?:run|build|start))\b/u.test(text)
    && (diagnosticClauses(text).some(part => diagnosisCue.test(part)) || /\b(?:can (?:giup|ho tro)|help)\b/u.test(text));
}

function projectMentions(text) {
  const mentions = /(?<![\p{L}\p{N}_\\/])(?:dự án|du an|project|repo(?:sitory)?)\s+(?:"([^"\r\n]+)"|“([^”\r\n]+)”|([a-z]:[\\/][^\s,;!?]+)|([\p{L}\p{N}][\p{L}\p{N}_.-]*))|"[^"\r\n]*"|“[^”\r\n]*”|\x60[^\x60\r\n]*\x60|(?<![\p{L}\p{N}])'[^'\r\n]*'/giu;
  return [...text.matchAll(mentions)].flatMap(match => {
    const candidate = match[1] ?? match[2] ?? match[3] ?? match[4]?.replace(/[.]$/u, '');
    return candidate && Buffer.byteLength(candidate) <= 120 && !/[\p{Cc}\p{Cf}]/u.test(candidate)
      && !/^(?:cua|nay|do|toi|minh|bao|bi|is|has|fails?|won|khong|loi|that|doesn)$/u.test(normalizePcQuestion(candidate))
      ? [{ candidate, index: match.index, text: match[0] }] : [];
  });
}

// Log codes can be retained independently of the offline explanation catalogue.
const logCode = /^\s*(?:npm (?:error|warn|ERR!)\s+|(?:node(?:[.]js)? )?(?:error\s+)?)code\s*[:=]?\s*['"]?([A-Z][A-Z\d_]{1,47}|-?\d{1,10})\b/iu;
const exitCode = /^(?:[\w ./-]*?\b(?:exited with|exit(?:ed)? code)|mã thoát)\s*[:=]?\s*(-?\d{1,10})\b/iu;
const nodeFailure = /^\s*(?:(?:Error|TypeError|RangeError|SyntaxError):?\s*)?\[(ERR_[A-Z\d_]{1,44})\]/u;
const knownCode = /\b(?:ECONNREFUSED|ENOENT|EACCES|ETIMEDOUT|EADDRINUSE|EBADENGINE|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)\b/giu;
const platformErrorCodes = new Set([...getSystemErrorMap().values()].map(([code]) => code));
const network = code => ['ECONNREFUSED', 'EADDRINUSE', 'ETIMEDOUT'].includes(code);
const isOpen = event => ['open', 'unclear'].includes(event.status);

function clauses(text) {
  const separator = /\r?\n|;\s*|(?<=[.!?])\s+|(?:,\s*|\s+(?:and|và|but|nhưng|rồi)\s+)(?=(?:sau khi|chạy lại|after (?:the )?(?:retry|rerun)|[a-z][a-z\d_]+ (?:xuất hiện|appeared)|nhưng|but|now|giờ|sau đó|the next run|then)(?=\s|$))/giu;
  let start = 0;
  const parts = [];
  for (const match of unquoted(text, '\0').matchAll(separator)) {
    parts.push(text.slice(start, match.index));
    start = match.index + match[0].length;
  }
  return [...parts, text.slice(start)].map(clause => clause.trim()).filter(Boolean);
}

function rawCodes(clause, allowCodeField = false) {
  if (/^(?:npm (?:error|warn|ERR!)\s+)?(?:path|workspace|cwd|syscall|stack|at)\s+(?:[:=]\s*)?/iu.test(clause)) return [];
  const exit = exitCode.exec(clause)?.[1];
  const field = logCode.exec(clause);
  const npmMessage = /^\s*npm (?:error|warn|ERR!)\s+/iu.exec(clause)?.[0];
  const npmCode = npmMessage && /^(?:E[A-Z]{2,}|[A-Z][A-Z\d]+_[A-Z\d_]+)\b/u.exec(clause.slice(npmMessage.length))?.[0];
  const nodeSystem = /^(?:node(?:[.]js)?\s+)?Error:\s+(?:[a-z][a-z\d_.-]*\s+)?([A-Z][A-Z\d_]+)[:\s]/u.exec(clause)?.[1];
  const error = (allowCodeField || /^\s*(?:npm|node|error\b)/iu.test(clause)) && field?.[1]
    || nodeFailure.exec(clause)?.[1] || npmCode || platformErrorCodes.has(nodeSystem) && nodeSystem;
  const inferred = /\bCannot find module\s+['"@\w.]|không tìm thấy module\b/iu.test(clause) ? 'MODULE_NOT_FOUND'
    : /^\s*npm (?:warn|error|ERR!)\s+Unsupported engine\b/iu.test(clause) ? 'EBADENGINE' : null;
  const explicit = [...clause.replace(/(['"])[^\r\n]*?\1/gu, ' ').matchAll(knownCode)].map(match => match[0].toUpperCase());
  for (const token of clause.replace(/(['"])[^\r\n]*?\1/gu, ' ').match(/\b[A-Z][A-Z\d_]+\b/gu) ?? []) {
    if (platformErrorCodes.has(token)) explicit.push(token);
  }
  if (error) explicit.unshift(error.toUpperCase());
  const inferredOnly = inferred && !explicit.length;
  if (inferredOnly) explicit.push(inferred);
  if (exit) explicit.push(exit);
  return [...new Set(explicit)].map(code => ({ code, ...(inferredOnly && code === inferred && {
    signal: code === 'MODULE_NOT_FOUND' ? 'Cannot find module' : 'Unsupported engine'
  }), kind: code === exit ? 'exit'
    : /^-?\d/u.test(code) ? 'unspecified' : Object.hasOwn(specificErrors, code) || /^(?:ERR_|EBADENGINE$)/u.test(code)
      ? 'application' : Object.hasOwn(systemErrors, code) || platformErrorCodes.has(code)
        ? 'system' : 'unspecified' }));
}

function validHost(value) {
  const bracketed = value.startsWith('[') || value.endsWith(']');
  const host = value.toLowerCase().replace(/^\[|\]$/gu, '');
  if (bracketed) return /^\[.+\]$/u.test(value) && isIP(host) === 6 ? host : null;
  if (isIP(host)) return host;
  return !/^\d+[.\d]*$/u.test(host) && host.length <= 128 && host.split('.').every(label =>
    /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/u.test(label)) ? host : null;
}

function endpointParts(clause) {
  const pair = /(?:^|[\s=])(\[[a-f\d:]+\]|[a-z\d][a-z\d.-]*):(-?\d+)(?=$|[\s,;).!?])/iu.exec(clause);
  const host = pair?.[1] ?? /\b(?:host(?:name)?|địa chỉ)\s*(?:(?:là|is)\s+|[:=](?!:)\s*|\s+)([\w.:[\]-]+)(?=$|[\s,;)!?])/iu.exec(clause)?.[1].replace(/\.$/u, '');
  const port = pair?.[2] ?? /\b(?:port|cổng|cong)\s*(?:(?:là|la|is)\s+|[:=]\s*|\s+)(-?\d+)(?=$|[\s,;).!?])/iu.exec(clause)?.[1];
  if (!host && !port) return null;
  return { ...(host && { host: validHost(host) }), ...(port && { port: Number(port) >= 1 && Number(port) <= 65535 ? String(Number(port)) : null }) };
}

function statedOperation(text) {
  return /\b(?:npm\s+(?:ci|install|test|run\s+(?:start|build|dev))|node\s+--version)\b/iu.exec(text)?.[0].toLowerCase();
}

function suppliedPath(clause) {
  const labeled = /(?<![\p{L}\p{N}_])(path|file|tệp|đường dẫn|open)(?:\s*[:=]\s*|\s+)(.+)$/iu.exec(clause);
  if (!labeled) return undefined;
  const rest = labeled[2].replace(/^cấu hình\s+(?=['"])/iu, '');
  const quoted = /^(['"])(.+?)\1(?=$|[\s,.)])/u.exec(rest);
  if (quoted) return quoted[2];
  // Consume the whole token. An ASCII prefix of Vietnamese prose is never a path.
  const value = /^[^\s,'"]+/u.exec(rest)?.[0].replace(/\.$/u, '');
  if (value && /^[\p{L}\p{N}_.:/\\-]+$/u.test(value)
    && (/[./\\]/u.test(value) || labeled[1].toLowerCase() === 'path' && value === rest)) return value;
}

function eventDetails(clause) {
  const module = /\b(?:(?:Cannot find module|cho|for|module|thiếu)\s+|(?:ERR_)?MODULE_NOT_FOUND\s*:\s*)['"\x60]?((?:@[\w.-]+\/)?[\w.-]+)(?=$|[\s,'"\x60;])/iu.exec(clause)?.[1].replace(/\.$/u, '');
  const workspace = /\bworkspace\s*(?:[:=]\s*|\s+)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s,;!?]+))/iu.exec(clause);
  const versions = suppliedNodeVersions(clause);
  return { module, path: suppliedPath(clause), workspace: workspace?.[1] ?? workspace?.[2] ?? workspace?.[3],
    node: versions && 'required Node ' + versions.required + ', current Node ' + versions.current,
    operation: statedOperation(clause) };
}

function runtimeChange(clause) {
  return /(?:đã\s+(?:đổi|chuyển|nâng cấp)|sau khi\s+(?:đổi|chuyển|nâng cấp)|switched|moved|upgraded)\s+(?:sang\s+|lên\s+|to\s+)?Node(?:[.]js)?\s+v?(\d{1,3}(?:\.\d{1,3}){0,2})\b/iu.exec(clause)?.[1];
}

const correctionStart = /^(?:dinh chinh|sua lai|correction)\b/u;
const wrong = /\b(?:la sai|(?:doc|nhin|ghi) nham|nham roi|misread|was wrong|was incorrect|was a typo|was mistaken)\b/u;
const right = /\b(?:ma dung|ma thuc te|ma that|actual (?:error|code)|correct (?:code|error)|should (?:read|be)|instead of|thay cho)\b/u;
const resolved = /\b(?:het roi|da het|da xu ly xong|da khac phuc|khong con (?:gap|bao|thay|xuat hien|nua)|is (?:gone|fixed|resolved)|no longer (?:fails?|occurs?|reports?|happens?)|(?:i|we) (?:resolved|fixed))\b/u;
const success = /\b(?:da (?:thanh cong|chay duoc)|(?:now )?succeeded|worked|completed successfully)\b/u;
const negated = /\b(?:chua het|chua sua|chua xu ly|chua khac phuc|(?:not|isn't) (?:fixed|resolved|gone)|still (?:fails?|occurs?|reports?|happens?))\b/u;
const uncertain = /\b(?:co le|hinh nhu|co ve|chac(?! chan)|maybe|perhaps|possibly|not sure|khong chac|(?:toi|minh) nghi|(?:i|we) (?:think|suspect)|gia su|suppose|assuming|if|neu)\b/u;
const restatement = /^(?:thuc ra|actually)\b/u;
const history = /\b(?:tung (?:gap|xay ra)|truoc day|lich su|ban dau|used to|previously|in the past|original(?:ly)?|initial(?:ly)?)\b/u;
const retry = /^(?:gio|chay lai)\b|\b(?:sau (?:khi )?(?:thu|chay|retry)|lan chay (?:sau|tiep|moi)|sau do|gio (?:bao|gap|(?:thu|chay) lai)|after (?:a |the )?(?:retry|rerun)|(?:next|new) run|now (?:reports?|shows?|gets?))\b/u;
const knowledgeRequest = /^(?:(?:hay|please) )?(?:giai thich|dinh nghia|tra cuu|tham khao|nho lai|what (?:does|is|are)|explain|define|recall|find (?:a|my|the) note|show (?:my|the) notes?)\b/u;
const report = /\b(?:bao|gap|loi|error|warn|failed|reports?|shows?|got|code|cannot find module)\b/u;
const comparison = /\b(?:so (?:voi|sanh)|giong nhu|tuong tu|compare|compared to|similar to|unlike|whereas)\b/u;
const quotation = /^(?:trich dan|vi du|quote|example)\b/u;
const projectAction = /\b(?:bi loi|that bai|khong (?:chay|cai|build|khoi dong) duoc|chay cham|dang (?:thu|chay|kiem tra)|dang gap|(?:doi|chuyen) (?:sang|qua)|failed|fails|crashes|testing|working on|switch(?:ing)? to)\b/u;
const projectSymptom = /\b(?:(?:registry|npmjs)\b.*\b(?:timeout|timed out|cham|ngat|khong (?:phan hoi|ket noi))|(?:timeout|timed out)\b.*\bregistry|too many (?:open files|files open)|(?:loi|ngat|that bai|treo|cham)\b.*\b(?:cai|tai|resolve)\b.*\b(?:dependenc(?:y|ies)|goi)|(?:failed|hangs?|stalls?)\b.*\b(?:install|resolv)\w*\b)/u;
const verifyProject = /^(?:(?:hay|please) )?(?:kiem tra|xac minh|doi chieu|verify|check)\b/u;
const questionEnding = /(?:\?$|(?:\b(?:a|ha|nhi|phai khong|dung khong|is it|did it))$)/u;
const logLead = /(?:^|\s)(npm (?:error|warn|ERR!)(?=\s|$)|(?:node(?:[.]js)? )?(?:Error|TypeError|RangeError|SyntaxError)(?:[:\[]|\s+\[)|at\s+\S+[.](?:c?js|ts):\d)/iu;
const unquoted = (text, fill = ' ') => text.replace(/"[^"\r\n]*"|“[^”\r\n]*”|\x60[^\x60\r\n]*\x60|(?<![\p{L}\p{N}])'[^'\r\n]*'/gu,
  match => fill.repeat(match.length));

// Only a short error header can be an inline reference to a supplied log.
// Stack frames, path fields and arbitrary npm message bodies stay data.
const inlineHeader = /^(?:npm (?:error|warn|ERR!)\s+|(?:node(?:[.]js)? )?Error:\s*)(?:code\s*[:=]?\s*|connect\s+)?([A-Z][A-Z\d_]{1,47})(?:\s+(?:\[[a-f\d:]+\]|[\w.-]+):\d+)?(?=\s|$|[,;])/iu;
const inlineAttribution = /^(?:xảy ra (?:ở|trong|với)|xay ra (?:o|trong|voi)|(?:happened|occurred|happens|occurs) (?:in|on))\s+/iu;

function projectProse(question) {
  const block = /(?:^|\r?\n)[\t ]*(?=npm (?:error|warn|ERR!)\s|(?:node(?:[.]js)? )?(?:Error|TypeError|RangeError|SyntaxError)(?:[:\[]|\s+\[))/iu.exec(unquoted(question));
  const prose = block ? question.slice(0, block.index) : question;
  const inline = logLead.exec(unquoted(prose));
  const prefix = inline ? prose.slice(0, inline.index) : prose;
  let attribution, ambiguous = false;
  const lead = !/[\r\n]/u.test(question) && logLead.exec(unquoted(question));
  const message = lead && question.slice(lead.index).trimStart();
  const header = message && inlineHeader.exec(message);
  if (header && rawCodes(header[0]).some(entry => entry.code === header[1])) {
    const tail = message.slice(header[0].length).trimStart();
    const cue = inlineAttribution.exec(tail);
    const subject = cue && tail.slice(cue[0].length).trim();
    const mentions = projectMentions(subject || tail);
    const rest = subject && mentions.length === 1 && subject.slice(mentions[0].text.length).trim();
    if (cue && mentions.length === 1 && mentions[0].index === 0
      && (/^[.!]?$/u.test(rest) || /^(?:khi|lúc|trong lúc|while|when|during)\s+[^?]+$/iu.test(rest))) {
      attribution = tail;
    } else if (mentions.length && (cue || !/^(?:[,;]\s*)?(?:path|workspace|cwd|syscall|stack|npm)\s+/iu.test(tail))) {
      ambiguous = true;
    }
  } else if (message && rawCodes(message).length && projectMentions(message).length) {
    ambiguous = true;
  }
  return { prose: [prefix, attribution].filter(Boolean).join(' '), attribution, ambiguous,
    original:prose, block:block?.index ?? inline?.index };
}

export function projectInput(question) {
  const text = normalizePcQuestion(question);
  const { prose, attribution, ambiguous, original, block } = projectProse(question);
  const supplied = attribution ? question.slice(0, question.length - attribution.length).trimEnd() : question;
  const lines = clauses(supplied);
  const log = lines.some(line => logLead.test(unquoted(line)))
    || /[\r\n]/u.test(question) && lines.some(line => {
      const code = rawCodes(line)[0]?.code;
      return code && line.startsWith(code) && (line.length === code.length || /[\s:]/u.test(line[code.length]));
    });
  // A clause containing the initial log header may also have user prose before it.
  const userParts = block === undefined ? lines.length : clauses(supplied.slice(0, block)).length;
  const parts = lines.map((line, index) => {
    const lead = logLead.exec(unquoted(line));
    const plain = index < userParts ? normalizePcQuestion(unquoted(lead ? line.slice(0, lead.index) : line)) : '';
    const dataText = normalizePcQuestion(line);
    const payload = lead ? line.slice(lead.index).trimStart() : line;
    const codes = rawCodes(payload, log);
    const deniedCode = /\b(?:khong phai(?: la)?|instead of|rather than|not)\s+([a-z][a-z\d_]+)\b/u.exec(plain)?.[1].toUpperCase();
    const quoted = index < userParts && !lead && !plain && codes.length > 0;
    const permission = /\b(?:loi quyen(?: truy cap)?|permission error|da sua quyen(?: truy cap)?)\b/u.test(plain);
    const acknowledgedFix = /^(?:(?:loi )?[a-z][a-z\d_]+ )?fixed(?: roi)?$/u.test(plain)
      || /^da sua (?:xong|quyen(?: truy cap)?)$/u.test(plain);
    const resolvedByUser = (resolved.test(plain) || acknowledgedFix) && !negated.test(plain);
    const quotedCodes = resolvedByUser ? [...line.matchAll(/(?:(["'\x60])([A-Z][A-Z\d_]{1,47})\1|“([A-Z][A-Z\d_]{1,47})”)/gu)]
      .map(match => match[2] ?? match[3]) : [];
    return { plain:dataText, codes, endpoint: endpointParts(payload), fields: eventDetails(line), runtime: plain && !lead && runtimeChange(unquoted(line)),
      correction: correctionStart.test(plain), wrong: wrong.test(plain), right: right.test(plain),
      deniedCode: codes.some(entry => entry.code === deniedCode) ? deniedCode : null,
      retry: retry.test(plain), restatement: restatement.test(plain), success: success.test(plain) && !negated.test(plain),
      resolved: resolvedByUser, quotedCodes, uncertain: uncertain.test(plain), verification:verifyProject.test(plain),
      questioning: line.endsWith('?') || questionEnding.test(plain), history: history.test(plain) || quotation.test(plain)
        || quoted,
      quoted,
      permission, needsResolutionTarget:acknowledgedFix && !permission,
      symptom: projectSymptom.test(plain) };
  });
  const seen = parts.flatMap(part => part.codes);
  const lookup = !log && (knowledgeRequest.test(text) || fixedDefinition(question));
  const mentions = projectMentions(prose);
  const names = [...new Set(mentions.map(match => match.candidate))];
  const subjectText = normalizePcQuestion(unquoted(prose));
  const reference = quotation.test(subjectText) || comparison.test(subjectText)
    || !parts.some(part => part.retry) && history.test(subjectText) && !parts.some(part => part.correction || part.wrong);
  const quotedReference = !names.length && /['"“\x60]/u.test(original)
    && projectMentions(original.replace(/['"“”\x60]/gu, '')).length > 0;
  const named = names.length === 1 ? names[0] : null;
  const scopeOnly = !!named && mentions.some(mention => normalizePcQuestion(mention.text) === text);
  const verificationParts = parts.filter(part => part.verification);
  const verificationCodes = verificationParts.flatMap(part => part.codes.map(item => item.code));
  const verification = !log && !lookup && !reference && verificationParts.length
    && (verificationCodes.length || verificationParts.some(part =>
      /\b(?:manifest|package[.]json|cac loi|loi nay|loi (?:dang mo|dang theo doi)|errors?|dep(?:endency|endencies))\b/u.test(part.plain)))
    ? [...new Set(verificationCodes)] : null;
  const verificationLimit = verification && (/\bworkspace\b/u.test(text)
    ? 'Phép đọc hiện tại chỉ đối chiếu manifest và map root. Hãy cung cấp dữ kiện của workspace cần xác minh.'
    : /\b(?:khong (?:(?:can|muon) )?|dung |do not |don't )(?:doc|kiem tra|do|read|check)\b/u.test(text)
      ? 'Hãy xác nhận phần repository được phép đọc để đối chiếu lỗi.' : null);
  const goal = projectProblem(subjectText) || !!named && (log || scopeOnly || projectAction.test(subjectText)
    || verification || !!diagnosticQuestion(question) || seen.length && /\b(?:xay ra (?:o|trong|voi)|occurred in)\b/u.test(subjectText));
  const ambiguousScope = ambiguous || names.length > 1 || !!named && !lookup && !reference && !goal
    && (seen.length > 0 || parts.some(part => part.symptom) || diagnosisCue.test(text));
  const target = !lookup && !reference && !ambiguousScope && goal ? named : null;
  const follow = !lookup && parts.some(part => part.codes.length && (report.test(part.plain) || part.plain === part.codes[0].code.toLowerCase()
    || /^[A-Z][A-Z\d_]+(?:\s|$)/u.test(question) || part.endpoint || part.right || part.uncertain || part.deniedCode)
    || part.endpoint || part.fields.node || part.fields.operation && /^(?:npm|node)\b/u.test(text)
    || part.correction || part.wrong || part.resolved || part.runtime || part.success && part.fields.operation
    || part.restatement && part.codes.length || part.symptom || part.quoted
    || /^(?:(?:npm (?:error|err!) )?(?:path|workspace|module)|duong dan)\b/u.test(part.plain)
      && Object.values(part.fields).some(Boolean));
  const definiteLog = log && /^\s*(?:npm\s+(?:error|warn|ERR!)\s+|Error:)/iu.test(question)
    && lines.some(line => logCode.test(line) || /^Error:\s+[A-Z][A-Z\d_]+:/u.test(line));
  const starts = !lookup && (log && seen.some(event => definiteLog || !errorEntry(event.code)) || seen.some(event => event.kind === 'exit')
    || !/[\r\n]/u.test(question) && parts.some(part => part.endpoint && part.codes.some(event => network(event.code)))
    || parts.some(part => part.history && part.codes.length) && parts.some(part => part.retry && part.codes.length));
  return { parts, follow: follow || !!verification, starts, log, prose:original, target, verification, verificationLimit,
    checkout: target && !attribution,
    goal: !lookup && !reference && !ambiguousScope && goal,
    scopeQuestion: !lookup && (ambiguousScope || quotedReference || reference && names.length > 0) };
}

const getFact = (event, key) => event?.facts.find(fact => fact[0] === key)?.[2];
function observeFields(event, fields, turn) {
  for (const [key, value] of Object.entries(fields)) {
    if (!value || value === getFact(event, key)) continue;
    event.facts = [...event.facts.filter(fact => fact[0] !== key), [key, turn, value]];
  }
}

function collectEvents(task, input, notes) {
  let pending, runtime, unboundDetails;
  const observedHere = new Set();
  const unrecorded = new Set();
  let clarify = false, scopeIncomplete = false;
  const ask = message => { clarify = true; notes.add(message); };
  let addedHere = 0;
  const active = () => task.events.find(event => event.id === task.active);
  const latest = code => task.events.findLast(event => isOpen(event) && event.code === code);
  const target = (code, fields = {}, permission = false) => {
    const candidates = task.events.filter(event => isOpen(event) && (!code || event.code === code)
      && (!permission || ['EACCES','EPERM'].includes(event.code))
      && (!fields.workspace || getFact(event, 'workspace') === fields.workspace));
    return candidates.length === 1 ? candidates[0] : null;
  };
  const mark = (event, status) => {
    event.status = status;
    event.change = ['user', task.turn];
  };
  const add = (entry, retrying = false, fields = {}) => {
    const matching = task.events.filter(event => isOpen(event) && event.code === entry.code);
    const old = target(entry.code, fields);
    if (!retrying && matching.length && !old) {
      unrecorded.add(entry.code + ' / lần chạy');
      ask('Hãy xác định lần chạy hoặc workspace của ' + entry.code + ' trước khi nhập thêm dữ kiện.');
      return null;
    }
    if (old && !retrying) {
      task.active = old.id;
      observedHere.add(old.id);
      return old;
    }
    // Preserve unresolved observations if the user has not chosen a narrower scope.
    if (task.events.length >= 4 && !retireHistory(task)) {
      unrecorded.add(entry.code);
      ask('Đã tới giới hạn bốn sự kiện. ' + entry.code + ' chưa được lưu. Hãy xác định phạm vi ưu tiên.');
      return null;
    }
    const id = 'e' + task.turn + '-' + (++addedHere);
    const event = { id, ...entry, source: 'user', turn: task.turn, status: 'open', facts: [] };
    task.events.push(event);
    task.active = event.id;
    observedHere.add(event.id);
    return event;
  };
  if (input.verificationLimit) {
    ask(input.verificationLimit);
    return { observed: observedHere, clarify, unrecorded };
  }
  const cannotStore = (event, key) => {
    unrecorded.add(event.code + ' / ' + key);
    ask('Dữ kiện ' + key + ' của ' + event.code + ' (' + event.id + ') chưa được lưu.');
  };
  for (const part of input.parts) {
    if (input.verification && (!part.resolved || part.verification)) continue;
    const { codes, fields, endpoint } = part;
    const previous = target(codes[0]?.code, fields);
    const replacement = part.deniedCode && codes.length === 2 && codes.find(entry => entry.code !== part.deniedCode);
    if (part.history && (part.resolved || part.success
      || !part.correction && !part.wrong && (task.events.length || !input.parts.some(item => item.retry && item.codes.length)))) {
      notes.add('Đây là thông tin lịch sử theo mô tả của bạn. Hãy cho biết dòng lỗi của lần chạy hiện tại nếu có.');
      continue;
    }
    if (part.uncertain || part.questioning && (part.resolved || part.success || part.deniedCode || part.correction || part.wrong)
      || part.restatement && !replacement && !part.correction && !part.right && !part.wrong && !part.retry && !part.resolved) {
      ask('Bạn đang báo lỗi mới hay đính chính lỗi nào? Hãy cho biết lần chạy và dòng log tương ứng.');
      continue;
    }
    if (part.runtime) {
      runtime = part.runtime;
      task.environment = { ...task.environment, runtime: ['user', task.turn, runtime] };
    }
    if (!task.active && !codes.length && fields.operation && /^(?:npm|node)\b/u.test(part.plain))
      task.environment = { ...task.environment, operation: ['user', task.turn, fields.operation] };
    if (replacement || part.wrong || part.correction || pending && (part.right || part.restatement)
      || part.right && codes.length && !part.retry && !input.log) {
      const from = replacement ? target(part.deniedCode, fields)
        : part.wrong && codes.length || codes.length > 1 ? previous : pending ?? target(undefined, fields);
      const to = replacement || (part.wrong && codes.length === 1 ? null : codes.length > 1 ? codes[1] : codes[0]);
      if (from && (!to || to.code === from.code) && (endpoint || Object.values(fields).some(Boolean))) {
        const applicable = { ...fields, ...(network(from.code) && endpoint) };
        if (endpoint && (!network(from.code) || Object.values(endpoint).includes(null))
          || Object.values(applicable).some(value => typeof value === 'string' && Buffer.byteLength(value) > 140)) {
          ask('Hãy xác nhận dữ kiện thay thế hợp lệ và lỗi mà thông tin đó mô tả.');
          continue;
        }
        observeFields(from, applicable, task.turn);
        task.active = from.id;
        observedHere.add(from.id);
        notes.add('Đã ghi đính chính dữ kiện cho lỗi ' + from.code + '.');
        pending = null;
        continue;
      }
      if (from && to && from.code !== to.code) {
        const corrected = add(to, true);
        if (corrected) {
          mark(from, 'corrected');
          observeFields(corrected, fields, task.turn);
          const workspace = from.facts.find(fact => fact[0] === 'workspace');
          if (workspace && !fields.workspace) corrected.facts.push(workspace);
          notes.add('Đã ghi đính chính theo nội dung bạn cung cấp · ' + to.code + '.');
        }
        pending = null;
      } else if (from && !to) {
        pending = from;
      } else {
        ask('Hãy chỉ rõ lỗi cần đính chính và dữ kiện thay thế, hoặc cho biết đây là lỗi mới.');
      }
      continue;
    }
    if (part.deniedCode) {
      ask('Bạn đang đính chính mã lỗi hay xác nhận lỗi đã hết? Hãy nêu thông báo của đúng lần chạy.');
      continue;
    }
    if (part.resolved || part.success && fields.operation) {
      const references = [...new Set([...codes.map(entry => entry.code), ...part.quotedCodes])];
      const event = references.length > 1 || !references.length && part.needsResolutionTarget
        ? null : target(references[0], fields, !references.length && part.permission);
      if (event && (!part.success || fields.operation === getFact(event, 'operation'))) {
        mark(event, 'reported-resolved');
        notes.add('Bạn báo lỗi ' + event.code + ' đã hết. Agent chưa xác minh bằng công cụ.');
      } else {
        ask('Bạn báo lỗi nào đã hết? Hãy xác định mã lỗi hoặc thao tác.');
      }
      continue;
    }
    if (part.symptom && !codes.length) {
      ask('Triệu chứng này thuộc lần chạy nào của dự án? Hãy gửi thao tác và dòng thông báo chính xác liên quan.');
      continue;
    }
    // A mention of an earlier code in a sentence about a retry does not replace it.
    const relevant = part.retry && codes.length > 1 ? codes.slice(-1) : codes;
    let event = relevant.length || unboundDetails ? null : active();
    for (const code of relevant) {
      const hadEvents = task.events.length > 0;
      const prior = latest(code.code);
      event = add(code, part.retry && relevant.length === 1, fields);
      if (!event) continue;
      if (event !== prior && hadEvents) notes.add('Lỗi mới · ' + event.code + '.');
      if (runtime && event.turn === task.turn) observeFields(event, { runtime }, task.turn);
    }
    if (relevant.length) unboundDetails = relevant.length > 1 || !event;
    if (event && isOpen(event) && relevant.length <= 1) {
      const details = { ...fields };
      if (!/MODULE_NOT_FOUND$/u.test(event.code)) delete details.module;
      if (event.code !== 'EBADENGINE') delete details.node;
      if (!relevant.length && (fields.path || fields.workspace)
        && !/^(?:npm (?:error|err!) |path\b|file\b|tep\b|duong dan\b|workspace\b)/u.test(part.plain)) {
        delete details.path;
        delete details.workspace;
      }
      for (const [key, value] of Object.entries(details)) {
        if (typeof value === 'string' && Buffer.byteLength(value) > 140) {
          cannotStore(event, key);
          scopeIncomplete ||= key === 'workspace';
          delete details[key];
        }
      }
      const differing = Object.entries(details).filter(([key, value]) => value && getFact(event, key) && value !== getFact(event, key));
      if (differing.length && !part.retry) {
        for (const [key] of differing) {
          cannotStore(event, key);
          delete details[key];
        }
        ask('Dữ kiện khác với lần trước. Hãy xác nhận mục nào cần sửa hoặc mô tả môi trường của lần chạy mới.');
      }
      observeFields(event, details, task.turn);
    }
    if (endpoint && relevant.length > 1) {
      ask('Hãy gửi endpoint cùng mã của lỗi kết nối cần cập nhật.');
    } else if (endpoint) {
      if (!event || !isOpen(event) || !network(event.code)) {
        ask('Hãy cho biết endpoint thuộc lỗi nào hoặc xác nhận phạm vi kết nối.');
      } else if (Object.values(endpoint).includes(null)) {
        ask('Hãy cung cấp host hợp lệ và cổng trong khoảng 1–65535.');
      } else if (Object.entries(endpoint).some(([key, value]) => getFact(event, key) && getFact(event, key) !== value)) {
        for (const [key, value] of Object.entries(endpoint)) if (getFact(event, key) !== value) cannotStore(event, key);
        ask('Host hoặc cổng khác với dữ kiện trước. Hãy xác nhận đính chính hay môi trường mới.');
      } else {
        observeFields(event, endpoint, task.turn);
      }
    }
  }
  if (pending) ask('Bạn muốn thay mã lỗi nào và thay bằng dữ kiện gì? Hãy gửi dòng log đúng.');
  if (!isOpen(active() ?? {})) task.active = task.events.findLast(isOpen)?.id ?? task.active;
  return { observed: observedHere, clarify, unrecorded, scopeIncomplete };
}

export function unrecordedProjectUpdates(before, candidate, unrecorded) {
  const missing = new Set(unrecorded);
  for (const event of candidate.events) {
    const prior = before.events.find(item => item.id === event.id);
    if (!prior) missing.add(event.code + (before.events.some(item => item.code === event.code) ? ' / lần chạy mới' : ''));
    else if (prior.status !== event.status) missing.add(event.code + ' / ' + event.status);
    for (const [key, , value] of event.facts) {
      if (getFact(prior, key) !== value) missing.add(event.code + ' / ' + key);
    }
  }
  for (const key of ['runtime','operation']) {
    if (JSON.stringify(candidate.environment?.[key]) !== JSON.stringify(before.environment?.[key])) missing.add(key);
  }
  return missing;
}

export function diagnoseProject(task, input, now) {
  let candidate = structuredClone(task);
  const notes = new Set();
  const observations = collectEvents(candidate, input, notes);
  let { observed, clarify, unrecorded } = observations ?? {};
  let newTask = !observations.scopeIncomplete && compactTask(candidate, now);
  if (!newTask && !observations.scopeIncomplete) {
    // Recover space from this turn's new detail fields before declining an
    // entire event. Previously stored facts and counters remain intact.
    const changes = candidate.events.flatMap(event => event.facts.filter(fact => fact[1] === task.turn && fact[0] !== 'workspace')
      .map(fact => ({ event, fact })));
    changes.sort((a, b) => Buffer.byteLength(b.fact[2]) - Buffer.byteLength(a.fact[2]));
    for (const { event, fact } of changes) {
      const key = fact[0];
      const prior = task.events.find(item => item.id === event.id)?.facts.find(row => row[0] === key);
      event.facts = event.facts.filter(row => row[0] !== key);
      if (prior) event.facts.push(prior);
      unrecorded.add(event.code + ' / ' + key);
      notes.add('Dữ kiện ' + key + ' của ' + event.code + ' (' + event.id + ') chưa được lưu vì giới hạn phiên.');
      newTask = compactTask(candidate, now);
      if (newTask) break;
    }
  }
  if (!newTask) {
    observed = new Set();
    unrecorded = unrecordedProjectUpdates(task, candidate, unrecorded);
    candidate = structuredClone(task);
    clarify = true;
    notes.clear();
    notes.add('Phiên đã tới giới hạn dữ kiện. ' + [...unrecorded].map(code => code + ' chưa được lưu. ').join('')
      + 'Hãy xác định phạm vi ưu tiên hoặc gửi riêng giá trị cần kiểm tra.');
  } else {
    if (newTask.events.length < candidate.events.length)
      notes.add('Phiên đã lược lịch sử đã xử lý hoặc đính chính để giữ các lỗi đang mở.');
    candidate = newTask;
  }
  const current = candidate.events.find(event => event.id === candidate.active);
  const open = candidate.events.filter(isOpen);
  const currentOpen = current && isOpen(current) ? current : null;
  const code = current?.code;
  const entry = currentOpen && errorEntry(code);
  const host = getFact(current, 'host');
  const port = getFact(current, 'port');
  const endpoint = host && port && (isIP(host) === 6 ? '[' + host + ']' : host) + ':' + port;
  const versions = getFact(current, 'node') && suppliedNodeVersions(getFact(current, 'node'));
  const guidance = [task.scope === 'Chưa rõ dự án' ? null : 'Dự án · ' + task.scope + '.', ...notes];
  if (candidate.environment?.runtime && !getFact(current, 'runtime')) {
    const [, turn, runtime] = candidate.environment.runtime;
    guidance.push('Ở lượt ' + turn + ' bạn báo đã chuyển sang Node ' + runtime + '. Hãy xác nhận runtime của lần chạy đang xét.');
  }
  if (candidate.environment?.operation && !getFact(current, 'operation')) {
    const [, turn, operation] = candidate.environment.operation;
    guidance.push('Thao tác bạn nêu ở lượt ' + turn + ' · ' + operation + '. Hãy xác nhận thao tác của lần chạy đang xét.');
  }
  const status = code && (observed.size || !clarify) ? 'partial' : 'clarify';
  const resultEvents = [...observed].map(id => candidate.events.find(event => event.id === id)).filter(Boolean);
  const competing = resultEvents.length > 1;
  if (!code) {
    guidance.push('Hãy xác nhận tên hoặc gửi đường dẫn dự án, cho biết thao tác đã thực hiện và gửi dòng lỗi đầu tiên cùng phần log liên quan. Bỏ thông tin nhạy cảm trước khi gửi.');
  } else if (unrecorded.size && !observed.size) {
    guidance.push('Phiên giữ nguyên bốn lỗi đang theo dõi hoặc những dữ kiện đã lưu trước đó.');
  } else if (input.verification && currentOpen) {
    guidance.push('Đối chiếu dữ kiện của các sự kiện bạn chọn trong phạm vi checkout đã xác nhận.');
  } else if (!currentOpen) {
    guidance.push('Chưa có phép kiểm tra thực tế xác minh kết quả xử lý. Nếu cần tiếp tục, hãy cung cấp kết quả lần chạy kiểm tra.');
  } else {
    const label = current.kind === 'exit' ? 'Mã thoát' : 'Mã được báo';
    guidance.push(current.signal
      ? 'Dấu hiệu bạn cung cấp · ' + current.signal + '. Dấu hiệu phù hợp với ' + code + '.'
      : 'Dữ kiện bạn cung cấp · ' + label + ' ' + code + '.');
    for (const [key, label] of [['operation','Thao tác'],['workspace','Workspace'],['module','Module'],['path','Đường dẫn']]) {
      const value = getFact(current, key);
      if (value) guidance.push(label + ' bạn cung cấp · ' + value + '.');
    }
    if (!entry) {
      guidance.push(current.kind === 'unspecified' && /^-?\d/u.test(code)
        ? 'Chưa đủ thông tin để phân tích. Hãy cho biết lệnh và những dòng liền trước để xác định đây có phải mã thoát.'
        : 'Chưa đủ thông tin để phân tích mã này trong lần chạy đó. Hãy gửi thao tác, thông báo đầy đủ và dòng log liền trước.');
    } else {
      guidance.push(entry.meaning, 'Khả năng · ' + entry.hypotheses);
      if (network(code)) guidance.push(endpoint
        ? 'Đích bạn cung cấp · ' + endpoint + '. Kiểm tra tiếp · Đối chiếu trạng thái lắng nghe tại ' + endpoint + ' trong đúng môi trường của tiến trình lỗi.'
        : 'Thông tin hiện có chưa xác định dịch vụ và endpoint đầy đủ. Hãy gửi ' + (host ? 'cổng' : port ? 'host' : 'host và cổng')
          + ' của thao tác lỗi. Sau đó đối chiếu trạng thái lắng nghe.');
      else {
        guidance.push(...(versions ? nodeVersionGuidance(versions) : ['Kiểm tra tiếp · ' + entry.check]));
        if (versions?.compatibility === 'mismatch') guidance.push('Nếu checkout đã được đọc, mở Dự án tin cậy và chọn runtime phù hợp trước khi duyệt từng bước.');
        if (/MODULE_NOT_FOUND/u.test(code)) guidance.push('Nếu manifest xác nhận thiếu dependency đã khai báo, xem bước cài cần duyệt trong Dự án tin cậy.');
      }
      guidance.push('Chưa xác nhận nguyên nhân trên máy.', 'Nguồn tham khảo · ' + entry.sourceTitle + ' · ' + entry.source);
    }
    if (competing) guidance.push('Hãy kiểm tra dòng lỗi đầu tiên làm thao tác dừng và mã thoát.');
    else if (open.length > 1) guidance.push('Phiên còn ' + open.length + ' lỗi đang mở.');
  }
  candidate.next = !code ? 'details' : competing || !entry ? 'more' : network(code) ? 'listener' : code === 'EBADENGINE' ? 'runtime' : 'manifest';
  const considered = competing ? resultEvents.filter(isOpen) : currentOpen ? [currentOpen] : [];
  candidate.hypotheses = considered.filter(event => errorEntry(event.code)).slice(0, 2).map(event => [event.code, event.id]);
  candidate.missing = !code ? ['operation', 'error'] : competing ? ['first-failure', 'exit'] : network(code)
    ? [endpoint ? 'listener' : 'endpoint'] : code === 'EBADENGINE' && !versions ? ['node'] : ['runtime-evidence'];
  candidate.status = status;
  Object.assign(task, candidate);
  return { version: 1, status, display: guidance.filter(Boolean).join('\n'),
    result: { scope: task.scope, facts: task.facts, events: task.events, active: task.active,
      ...(unrecorded.size && { unrecorded: [...unrecorded] }),
      hypotheses: task.hypotheses.map(([value, evidence]) => ({ code: value, evidence: [evidence], source: 'rules' })),
      missing: task.missing, next: task.next } };
}

const projectChecks = {
  ECONNREFUSED: ['listener', 'check-listener', 'service', 'Dịch vụ nào phải lắng nghe ở bước gặp lỗi?'],
  EADDRINUSE: ['port-owner', 'check-port-owner', 'port-owner', 'Tiến trình nào đang sử dụng cổng ở bước bind?'],
  EBADENGINE: ['runtime', 'compare-engines', 'runtime-used', 'Phiên bản Node của chính lần chạy ghi trong log là gì?'],
  MODULE_NOT_FOUND: ['dependency', 'inspect-import', 'import', 'Import nào báo lỗi và tệp gọi thuộc package nào?'],
  ERR_MODULE_NOT_FOUND: ['dependency', 'inspect-import', 'import', 'Import nào báo lỗi và tệp gọi thuộc package nào?'],
  ENOENT: ['path', 'inspect-path', 'operation', 'Đường dẫn và thư mục làm việc của bước báo lỗi là gì?']
};

const commonCheck = { id:'separate-runs', missing:'first-failure',
  question:'Các lỗi thuộc cùng một lần chạy hay các lần chạy khác nhau?' };

export function diagnosticReasoningInput(task, result) {
  const events = task.events.filter(event => isOpen(event) && Object.hasOwn(projectChecks,event.code)
    && (event.turn === task.turn || task.hypotheses.some(([,id]) => id === event.id))).slice(0,3);
  const current = result?.reasoning;
  const relevant = current?.evidence.some(e => e.source === 'tool');
  if (events.length < 2 && !(events.length && relevant
    && current.hypotheses.some(item => item.state === 'supported' || item.state === 'contradicted'))) return null;
  const facts = events.map(event => ({ id:event.id, source:'user', kind:'error', value:event.code }));
  const checks = events.filter(event => event.code !== 'EBADENGINE' || !getFact(event, 'node') && !getFact(event, 'runtime')).map(event => {
    const [hypothesis, id, missing, question] = projectChecks[event.code];
    return { id, hypothesis, evidence:[event.id], missing, question };
  });
  if (events.length >= 2) checks.push({ ...commonCheck, hypothesis:'separate-run-context',
    evidence:events.slice(0,2).map(event => event.id) });
  for (const item of current?.evidence ?? []) {
    if (item.source === 'tool' && events.some(event => event.id === item.event)) facts.push({
      id:'r' + (facts.length - events.length + 1), source:'tool', kind:'root-observation', value:current.finding, event:item.event
    });
  }
  const hypotheses = checks.filter(check => check.id !== commonCheck.id).slice(0,3).map(check => ({
    id:check.hypothesis, evidence:check.evidence,
    state:'insufficient'
  }));
  const input = { goal:'diagnose-node-npm', scope:task.repository ? 'selected-root' : 'reported-project',
    facts:facts.slice(0,8), hypotheses, checks, steps:facts.filter(item => item.source === 'tool')
      .map(item => ({ evidence:item.id, outcome:'observed' })) };
  return checks.length && Buffer.byteLength(JSON.stringify(input)) <= 1800 ? input : null;
}

export function checkedDiagnosticProposal(value, input) {
  if (!exactKeys(value, ['hypothesis','evidence','missing','check'])
    || Buffer.byteLength(JSON.stringify(value)) > 640
    || typeof value.hypothesis !== 'string' || !Array.isArray(value.evidence) || value.evidence.length > 3
    || !Array.isArray(value.missing) || value.missing.length !== 1
    || new Set(value.evidence).size !== value.evidence.length || new Set(value.missing).size !== value.missing.length) return null;
  const sources = value.evidence.map(id => input.facts.find(fact => fact.id === id));
  if (sources.some(fact => !fact || !['user','tool'].includes(fact.source))) return null;
  const selected = input.checks.find(check => check.id === value.check && check.hypothesis === value.hypothesis
    && check.missing === value.missing[0] && check.evidence.every(id => value.evidence.includes(id))
    && sources.every(fact => fact.source === 'user' ? check.evidence.includes(fact.id)
      : check.id !== commonCheck.id && check.evidence.includes(fact.event)));
  return selected ? { ...value, source:'model', verified:false, guidance:selected.question } : null;
}

// Only these fixed labels and questions can reach document retrieval or the model.
const signatures = [
  [/\bsnapshot-(?:limit|source-(?:entries|bytes)|dependencies-(?:entries|bytes)|time-limit)\b/i,
    'snapshot', 'Giới hạn snapshot và node_modules', 'Kiểm tra số mục, số byte và loại giới hạn trong báo cáo snapshot.'],
  [/\boutput-(?:spam-)?limit\b/i, 'output', 'Giới hạn nhật ký npm và output-spam-limit',
    'Đối chiếu mã giới hạn, tổng byte và mã thoát. Nhật ký bị lược và lệnh bị dừng có ý nghĩa khác nhau.'],
  [/\butil\.isDate(?: is not a function)?/i, 'util.isDate', 'Node.js util.isDate dependency cũ',
    'Đối chiếu phiên bản Node của bước lỗi với stack trace và dependency gọi API.'],
  [/\b(?:TS\d{4,5}|TypeScript(?=.{0,80}(?:incompatible|không tương thích|mismatch|error|lỗi)))\b/i, 'TypeScript', 'TypeScript compiler dependency',
    'So phiên bản TypeScript thực thi, compilerOptions và dải phiên bản dependency khai báo.'],
  [/\b(?:ERR_DLOPEN_FAILED|NODE_MODULE_VERSION|native binding)\b/i, 'native binding', 'Native binding NODE_MODULE_VERSION và ERR_DLOPEN_FAILED',
    'Lệch ABI hoặc kiến trúc là giả thuyết. So kiến trúc, ABI của binary và runtime thật của bước lỗi.'],
  [/\boptional dependenc(?:y|ies)\b|\b(?:@rollup\/rollup-|@esbuild\/)/i, 'optional dependency', 'optional dependency theo hệ điều hành và kiến trúc',
    'Kiểm tra gói theo nền tảng, flags bỏ optional và nhật ký cài đặt.'],
  [/\b(?:ERESOLVE|EBADENGINE|MODULE_NOT_FOUND|TypeError|SyntaxError|npm error)\b|\bError:/i,
    'lỗi phần mềm', 'runtime và dependency', 'Xin dòng lỗi đầu tiên, phiên bản runtime và mã thoát.']
];

const logEntries = [
  [/^(?:!\s*\[rejected\].*\(non-fast-forward\)|error:.*non-fast-forward)/imu, {
    code: 'non-fast-forward',
    meaning: 'Dòng từ chối cho thấy Git không thể cập nhật nhánh đích theo kiểu fast-forward.',
    hypotheses: 'Nhánh đích có commit chưa có trong lịch sử nhánh nguồn, hoặc tên nhánh đích khác dự kiến.',
    check: 'Đối chiếu tên remote, nhánh đích và lịch sử hai nhánh trước khi chọn cách tích hợp.',
    source: 'https://git-scm.com/docs/git-push#_note_about_fast_forwards', sourceTitle: 'Git, git-push'
  }],
  [/^\s*(?:Error:\s*)?pull model manifest:\s*file does not exist\b/imu, {
    code: 'pull model manifest',
    meaning: 'Ollama báo không tìm thấy manifest cho tên hoặc tag được yêu cầu.',
    hypotheses: 'Tên hoặc tag có thể không khớp mục có trong thư viện Ollama.',
    check: 'Đối chiếu tên và tag đầy đủ với thư viện Ollama, rồi kiểm tra model hiện có bằng ollama list.',
    source: 'https://docs.ollama.com/cli', sourceTitle: 'Ollama CLI'
  }]
];

function observedDetails(code, text) {
  if (code === 'EBADENGINE') {
    const facts = [];
    const rows = text.matchAll(/^\s*(?:npm (?:warn|error|WARN|ERR!)\s+)?(?:EBADENGINE\s+)?(required|current):\s*\{([^\r\n}]{1,180})\}/gimu);
    for (const [, field, body] of rows) {
      const versions = [...body.matchAll(/\b(node|npm):\s*['"]([\dvxX*~^<>=.| -]{1,64})['"]/giu)]
        .map(([, name, version]) => name.toLowerCase() + ' ' + version.trim());
      if (versions.length && !facts.some(fact => fact.startsWith(field.toLowerCase() + ' · ')))
        facts.push(field.toLowerCase() + ' · ' + versions.join(', '));
    }
    return facts;
  }
  if (code === 'ECONNREFUSED') {
    const target = /\bECONNREFUSED\s+(localhost|(?:\d{1,3}\.){3}\d{1,3}|\[::1\]):(\d{1,5})\b/iu.exec(text);
    if (target && Number(target[2]) <= 65535)
      return ['Đích được ghi trong log · ' + target[1] + ':' + target[2] + '.'];
  }
  if (code === 'ENOENT') {
    const operation = /\bENOENT\b[^\r\n]{0,100}\b(open|stat|lstat|access|scandir|spawn)\b/iu.exec(text)?.[1];
    if (operation) return ['Thao tác được ghi trong log · ' + operation.toLowerCase() + '.'];
  }
  return [];
}

export function inspectLog(text) {
  const unresolved = text.split(/\r?\n/u).some(line => {
    const request = normalizePcQuestion(line).replace(/^(?:(?:hay|please) )?(?:giai thich|explain) (?:log|nhat ky)\b/u, '');
    return /\b(?:nguyen nhan|root cause|why did|tai sao|vi sao|muon biet|xac nhan|verify|khac phuc|fix)\b/u.test(request)
      || /(?:^|\b(?:va|and|roi|then|dong thoi) )(?:(?:hay|please) )?(?:do|kiem tra|check|measure|scan|tim|find|liet ke|list|giai thich|explain|recall|tra cuu|cho biet|cho (?:toi|minh) biet|tell me|identify|bao nhieu|which|what|how)\b/u.test(request);
  });
  const codes = errorCodes(text);
  const inferredCodes = [
    [/^\s*Error:\s*Cannot find module\s+['"]/imu, 'MODULE_NOT_FOUND'],
    [/^\s*npm (?:warn|error|ERR!)\s+Unsupported engine\b/imu, 'EBADENGINE']
  ].filter(([pattern, code]) => pattern.test(text) && !codes.includes(code)).map(([, code]) => code);
  const specific = signatures.slice(0,-1).filter(([pattern]) => pattern.test(text));
  const hits = specific.length ? specific : signatures.slice(-1).filter(([pattern]) => pattern.test(text));
  const extra = logEntries.filter(([pattern]) => pattern.test(text)).map(([, entry]) => entry);
  if (!codes.length && !inferredCodes.length && !hits.length && !extra.length) return null;
  const inputDigest = createHash('sha256').update(text).digest('hex');
  if (codes.length || inferredCodes.length || extra.length) {
    const diagnoses = [...[...codes, ...inferredCodes].map(errorEntry), ...extra];
    const entries = diagnoses.slice(0, 5);
    const [{ code }] = entries;
    const competing = diagnoses.length > 1 || specific.length > 0;
    const checks = entries.map(entry => entry.check);
    const display = entries.map(entry => technicalEvidence(entry, true, observedDetails(entry.code, text),
      inferredCodes.includes(entry.code))).join('\n\n');
    return { source: 'user-log', title: code, signature: code, query: code, inputDigest, system: true,
      unresolved: unresolved || competing || inferredCodes.length > 0, checks,
      display: display + (competing ? '\n\nƯu tiên tìm dòng lỗi đầu tiên khiến bước dừng và mã thoát. Sau đó đối chiếu các dấu hiệu theo từng bước. Kết luận · chưa xác nhận quan hệ nguyên nhân giữa chúng.' : '') };
  }
  const runtime = /\bnode(?:\.js)?[\s:@=]+v?(\d{1,3}(?:\.\d{1,3}){0,2})\b/i.exec(text)?.[1];
  const exit = /\b(?:exit(?:ed with)?(?: code)?|mã thoát|code)\s*[:=]?\s*(-?\d{1,5})\b/i.exec(text)?.[1];
  const dependency = /(?:node_modules[\\/]|cannot find module\s+['"])(@?[\w.-]+(?:[\\/][\w.-]+)?)/i.exec(text)?.[1];
  const first = hits.slice().sort((a,b) => text.search(a[0]) - text.search(b[0]))[0];
  const signature = first[0].exec(text)[0];
  const cause = 'Nguyên nhân gốc · chưa xác nhận từ nhật ký người dùng cung cấp.';
  const facts = ['Dấu hiệu trong log · ' + signature, runtime && 'Node trong log · ' + runtime,
    dependency && 'Dependency trong log · ' + dependency, exit && 'Mã thoát được báo · ' + exit].filter(Boolean);
  const known = explainProjectFailure('', text, { node: runtime ?? '' });
  const checks = hits.map(row => row[3]);
  if (dependency) checks.push('Đối chiếu ' + dependency + ' với manifest và lockfile của lần chạy lỗi.');
  checks.push(exit ? 'So mã thoát ' + exit + ' với kết quả lần kiểm tra độc lập gần nhất.'
    : 'Bổ sung mã thoát và phần log ngay trước dòng lỗi đầu tiên.');
  return { source: 'user-log', title: first[1], native: hits.some(row => row[1] === 'native binding'), signature, runtime, exit, dependency, query: first[2], checks,
    inputDigest, unresolved: unresolved || hits.length > 1,
    display: facts.join('\n') + '\n' + cause + (known.observation === 'Bước chạy kết thúc với lỗi.' ? '' : '\nNhận định từ log · ' + known.observation)
      + '\nCòn thiếu · bằng chứng từ đúng môi trường xảy ra lỗi.\n'
      + checks.map((line,i) => (i + 1) + '. ' + line).join('\n') };
}
