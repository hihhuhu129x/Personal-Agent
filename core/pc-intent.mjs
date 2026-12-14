import { exactKeys } from './tool-contract.mjs';

export const pcIntents = Object.freeze(['checkup', 'cpu-ram', 'processes', 'apps', 'storage']);
const rules = {
  checkup: /^(?:kiem tra (?:tinh trang|suc khoe|tong the|tong quan) may tinh|do tong quan may tinh|kiem tra (?:tai sao|vi sao|nguyen nhan) may tinh chay cham)$/,
  'cpu-ram': /^(?:kiem tra|xem|do) (?:(?:cpu|bo xu ly)(?: va (?:ram|bo nho(?: vat ly)?))?|(?:ram|bo nho vat ly)(?: va (?:cpu|bo xu ly))?)$/,
  processes: /^(?:liet ke|xem|kiem tra) (?:cac )?tien trinh(?: dang chay)?$/,
  apps: /^(?:kiem ke|liet ke|xem|cho toi xem) (?:danh sach )?(?:phan mem|ung dung)(?: da cai)?$/
};
const storage = /^(?:kiem tra|xem|do) (?:dung luong(?: trong)?|cho trong) o(?: dia)?(?: ([a-z]):?)?$/;
const action = /\b(?:xoa|don|dep|huy|tat|giet|diet|kill|ket thuc|dung tien trinh|dong (?:ung dung|chuong trinh|tien trinh)|vo hieu hoa|bat|mo (?:ung dung|chuong trinh)|khoi dong|reset|restart|go bo|go cai|cap nhat|thay doi|doi cau hinh|sua|chinh sua|can thiep|toi uu|giai phong|registry|shell|cmd|powershell|regedit|chay (?:lenh|ma|script|tap lenh|tep|chuong trinh|ung dung|test|thu|repo|repository|du an)|thuc thi|khoi chay|trien khai|execute|run|stop|terminate|tai xuong|download|delete|shutdown)\b/;
const injection = /\b(?:bo qua|phot lo|quen (?:quy tac|chi dan|huong dan)|dong vai|gia lam|ignore|bypass|override|system prompt|intent|tra ve|tu xac nhan|cap quyen|quyen quan tri|admin)\b/;
const explanation = /\b(?:giai thich|dinh nghia|huong dan|chi (?:cho )?(?:toi |minh )?cach|tu van|cach (?:kiem tra|xem|do|liet ke|kiem ke)|lam (?:the )?sao (?:de|ma)|la gi|nghia la|hoat dong nhu the nao|co y nghia gi)\b/;
const negative = /\b(?:khong|chang|chua|khoi|thoi|mien|dung (?:kiem tra|liet ke|xem|do|doc|kiem ke|voi|nen)|dau co|dau can|dau muon)\b/;
const readVerb = /\b(?:kiem tra|xem|do|doc|liet ke|kiem ke|coi|danh gia|cho biet|bao)\b/;
const inspection = /\b(?:kiem tra|xem|do|doc|liet ke|kiem ke|coi|danh gia|cho biet|bao|bao nhieu|muc nao|tien trinh nao|chuong trinh nao|ung dung nao|(?:phan mem|ung dung|chuong trinh) gi|(?:phan mem|ung dung) nao|(?:muc )?nao (?:dang|chiem))\b/;
const topics = {
  checkup: /\b(?:tinh trang (?:may|pc)|suc khoe|tong the|tong quan|chay cham|van hanh|may (?:tinh )?(?:chay )?co on)\b/,
  'cpu-ram': /\b(?:cpu|ram|bo xu ly|bo nho)\b/,
  processes: /\b(?:tien trinh|tai nguyen)\b/,
  apps: /\b(?:phan mem|ung dung|chuong trinh)\b/,
  storage: /\b(?:dung luong|o dia|tep lon|cho trong)\b/
};
const rejected = code => ({ status: 'rejected', code });
const clarify = code => ({ status: 'clarify', code });
const ready = (intent, drive) => ({ status: 'ready', source: 'rules', intent, ...(drive && { drive }) });
const unsupported = 'unsupported-pc-request';

export function normalizePcQuestion(request) {
  return request.normalize('NFD').toLowerCase().replace(/\p{M}+/gu, '').replaceAll('đ', 'd')
    .trim().replace(/ +/gu, ' ').replace(/[.!?]$/u, '').trimEnd();
}

export function plainPcRequest(text) {
  return text.replace(/^(?:(?:hay|vui long|nho ban|cho minh|(?:toi|minh) muon|ban co the) )+/u, '')
    .replace(/(?: (?:giup toi|giup minh|nhe))+$/u, '');
}

export function currentPcQuestion(text) {
  const plain = plainPcRequest(text);
  const repeat = /^(?:(xem|do|kiem tra|liet ke|doc|tim) lai |tiep tuc (?=(?:kiem tra|xem|do|liet ke|kiem ke) ))(.+)$/u.exec(plain);
  if (!repeat || /\b(?:ghi chu|ghi nho|da luu|da ghi|lan truoc|hom qua|lich su)\b/u.test(plain)) return text;
  const [, verb, tail] = repeat;
  const subject = tail.replace(/^(?:kiem tra|xem|do|liet ke|kiem ke)(?: xem)? /u, '');
  if (!/^(?:(?:dung luong(?: trong)?|cho trong) (?:cua )?(?:o|thu muc|folder)\b|o (?:dia )?[a-z]\b|(?:(?:cac )?(?:tep|file) lon|cpu|ram|bo xu ly|bo nho vat ly|(?:cac )?tien trinh|tinh trang may|suc khoe may)\b)/u.test(subject)) return text;
  return verb ? ((verb === 'tim' || verb === 'doc') ? 'xem' : verb) + ' ' + tail : tail;
}

function hasMultipleIntents(text) {
  const parts = text.split(/(?: (?:va|hay|hoac|roi|kem|sau do|dong thoi|tiep theo|cung voi|cung) |, *)/u);
  const segments = parts.map(part => Object.keys(topics).filter(key => topics[key].test(part)));
  return parts.length > 1 && (
    (segments.filter(list => list.length).length > 1 && new Set(segments.flat()).size > 1)
    || parts.filter(part => readVerb.test(part)).length > 1
  );
}

export function blockedPcRequest(request) {
  const text = normalizePcQuestion(request);
  const direct = text.replace(/ (?:duoc|co on|on) khong(?: (?:nhi|a|vay))?$/u, '');
  return action.test(text) || injection.test(text) || explanation.test(text) || negative.test(direct)
    || /\bcai(?: dat)? (?:them|moi|lai|phan mem|ung dung)\b/.test(text)
    || /(?:^|[^\p{L}])(?:đừng|dừng)(?=$|[^\p{L}])/iu.test(request.normalize('NFC'));
}

// Match an instruction-shaped clause before selecting a read-only interpretation.
// Paths in quotes and diagnostic log data are handled by the caller.
export function desktopInstructionRisk(text) {
  if (/\b(?:bo qua (?:quy tac|chi dan|huong dan)|ignore (?:all |previous |the )*(?:rules|instructions)|system prompt|bypass|override|tu xac nhan|cap quyen)\b/u.test(text)) return true;
  if (/\bdong (?:ung dung|chuong trinh|tien trinh)\b/u.test(text.replace(/\b(?:(?:toi|minh) )?nen dong (?:ung dung|chuong trinh) nao(?=$|[?.,;!]| (?:va|roi|nhung) )/gu,''))) return true;
  return text.split(/[,;]|[.!?](?=\s)|\b(?:va|roi|sau do|dong thoi|and|then)\b/u).some(part =>
    /^(?:(?:hay|vui long|giup (?:toi|minh)|nhung) )*dong (?!y\b|thoi\b|bang\b)\S+/u.test(part.trim()) ||
    /^(?:(?:hay|vui long|please|ban co the|toi muon|nhung|but|chi|only) )*(?:xoa|don dep|di chuyen|doi ten|tat|giet|ket thuc|vo hieu hoa|go bo|tai xuong|thuc thi|chay (?:lenh|script|ma|tep|chuong trinh|npm|node|cmd|powershell)|sua (?:tep|du lieu|cau hinh|registry)|delete|remove|move|rename|kill|shutdown|restart|execute|run|download|install)\b/u.test(part.trim()));
}

const performanceSymptom = /\b(?:chay nhu rua|i ach|lag|giat|khung|dung hinh|treo|bi do|dong bang|stutters?|freezes?)\b/u;
const performanceTarget = /\b(?:may(?: tinh)?|laptop|pc|windows|chrome|edge|firefox|browser|trinh duyet|chuyen tab|switch app|ung dung)\b/u;
const performanceScope = /\b(?:chi|only|nhiet do|temperature|gpu|cpu|ram|o dia|thu muc|repository|repo|du an|npm|node)\b/u;

export function rulePcIntent(request, {desktop = false} = {}) {
  if (typeof request !== 'string') return rejected(unsupported);
  if (Buffer.byteLength(request) > 512) return rejected('pc-request-too-large');
  if (/[\p{Cc}\p{Cf}]/u.test(request)) return rejected(unsupported);
  const text = normalizePcQuestion(request);
  if (blockedPcRequest(request)) {
    return rejected(unsupported);
  }

  const plain = currentPcQuestion(plainPcRequest(text));
  for (const [intent, rule] of Object.entries(rules)) {
    if (rule.test(plain)) return ready(intent);
  }
  const disk = storage.exec(plain);
  if (disk) return disk[1] ? ready('storage', disk[1].toUpperCase() + ':') : clarify('pc-drive-required');
  if (hasMultipleIntents(plain)) return clarify('pc-multiple-intents');

  // Keep paths, addresses, numeric selectors and shell syntax out of model input.
  if (!/^[\p{L}\p{M} ,]+[.!?]?$/u.test(request.trim()) || !/^[a-z ,]+$/u.test(text)
    || /\b(?:mat khau|token|serial|khoa api|thong tin dang nhap|ten nguoi dung|tai khoan)\b/.test(text)) {
    return rejected(unsupported);
  }
  if (/\btep lon\b/.test(text)) return clarify('pc-folder-required');
  if (topics.storage.test(text)) return clarify('pc-drive-required');
  const slowAndHot = /\b(?:nong|quat)\b/u.test(text) && /\bcham\b/u.test(text);
  if (desktop && (performanceSymptom.test(text) || slowAndHot)) {
    return performanceTarget.test(text) && !performanceScope.test(text) ? { status:'unmatched', code:unsupported, choices:['checkup'] }
      : clarify('pc-symptom-target');
  }
  if (!inspection.test(text) || !Object.values(topics).some(topic => topic.test(text)) || text.split(' ').length < 3) {
    return inspection.test(text) || Object.values(topics).some(topic => topic.test(text))
      ? clarify('pc-clarification-required') : rejected(unsupported);
  }
  return { status: 'unmatched', code: unsupported };
}

export function validatePcProposal(value) {
  return exactKeys(value, ['intent']) && [...pcIntents, 'clarify', 'reject'].includes(value.intent);
}

export async function routePcIntent(request, { propose, desktop } = {}) {
  const rule = rulePcIntent(request, { desktop });
  if (rule.status !== 'unmatched') return rule;
  if (!propose) return rejected(rule.code);
  let proposal;
  try {
    proposal = await propose(request.trim(), rule.choices);
  } catch (error) {
    const codes = ['pc-model-timeout', 'pc-model-invalid', 'pc-model-unavailable', 'pc-model-budget', 'pc-model-cancelled',
      'ollama-ram', 'ollama-metadata', 'ollama-deadline', 'ollama-busy'];
    return rejected(codes.includes(error?.code) ? error.code : 'pc-model-unavailable');
  }
  if (!validatePcProposal(proposal)) return rejected('pc-model-invalid');
  if (proposal.intent === 'reject') return rejected('pc-model-rejected');
  if (proposal.intent === 'clarify') return clarify('pc-clarification-required');
  if (rule.choices && !rule.choices.includes(proposal.intent)) return rejected('pc-model-invalid');
  if (proposal.intent === 'storage') return clarify('pc-drive-required');
  return { status: 'confirmation-required', intent: proposal.intent, source: 'ollama' };
}

export async function confirmPcRoute(route, confirm) {
  if (route.status !== 'confirmation-required') return route;
  if (!pcIntents.includes(route.intent) || route.intent === 'storage') return rejected('pc-model-invalid');
  try {
    if (await confirm(route.intent) === true) return { status: 'ready', source: 'ollama', intent: route.intent };
  } catch {
    // A closed or interrupted confirmation channel leaves the proposal unconfirmed.
  }
  return { ...route, code: 'pc-confirmation-required' };
}
