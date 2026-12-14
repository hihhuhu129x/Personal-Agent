const maxRequestBytes = 1024;
const repository = '(?:(?:the |this )?(?:selected |local )?(?:repo(?:sitory)?|project)|(?:repo(?:sitory)?|kho ma|du an)(?: nay| da chon| cuc bo)?)';
const repositorySuffix = `(?:(?: of| for| in| cua| trong| cho)? ${repository})?`;
const article = '(?:the |this |a |an |cac )?';
const and = '(?: and | va |, )';

const inspect = '(?:analy[sz]e|inspect|review|check|examine|read|list|show(?: me)?|report(?: on)?|display|scan|locate|identify|look at|'
  + 'phan tich|kiem tra|doc|xem|liet ke|lap|in|bao cao|mo ta|cho (?:toi |minh )?(?:xem|biet))';
const configuration = '(?:(?:project |package )?(?:configuration|config)|cau hinh(?: du an)?)';
const manifest = '(?:(?:(?:file|tep) )?package\\.json|(?:package )?manifest(?: goi)?)';
const declaration = '(?:declared (?:node\\.js|node) (?:version(?: range)?|engine)|declared module type|'
  + '(?:phien ban|dai phien ban) node(?:\\.js)? khai bao|kieu module khai bao)';
const entry = '(?:entry[ -]?points?|diem vao|diem khoi chay)';
const imports = '(?:(?:internal )?import (?:map|graph|edges)|(?:internal )?imports|(?:ban do|so do|canh) import(?: noi bo)?|import noi bo)';
const map = `(?:${entry}(?:${and}${article}${imports})?|${imports}(?:${and}${article}${entry})?|(?:repo(?:sitory)? )?map|ban do kho ma)`;
const overview = '(?:summary|(?:(?:brief|quick|high-level) )?overview|tong quan|tom tat|tom luoc)';

const manifestTopic = `(?:${manifest}(?:${and}${article}${configuration})?|${configuration}(?:${and}${article}${manifest})?|`
  + `${declaration}(?:(?: in| trong) ${article}${manifest})?)`;
const patterns = Object.entries({
  summary: [
    `(?:(?:${inspect}|give(?: me)?|provide(?: me with)?) ${article})?${overview}(?:(?: of| for| about| ve| cua)? ${repository})?`,
    `(?:${inspect} )?${repository} (?:summary|overview)`,
    `(?:summari[sz]e|tom tat|tom luoc) ${repository}`,
    `(?:describe ${repository} (?:at a glance|in brief)|mieu ta tong quan ${repository})`
  ],
  manifest: [
    `(?:${inspect} )?${article}${manifestTopic}${repositorySuffix}`,
    `what is declared in ${article}${manifest}${repositorySuffix}`
  ],
  map: [
    `(?:${inspect} )?${article}${map}${repositorySuffix}`,
    `map ${article}(?:internal )?imports${repositorySuffix}`,
    `(?:where|what) (?:is|are) ${article}${entry}${repositorySuffix}`
  ]
}).map(([kind, phrases]) => [kind, new RegExp(`^(?:${phrases.join('|')})$`, 'u')]);

const politeStart = /^(?:(?:please|(?:can|could|would|will) you(?: please)?|hay|xin(?: hay)?|vui long|nho ban) )/u;
const politeEnd = /(?:,? please| giup (?:toi|minh)| nhe| duoc khong)$/u;
const negation = /\b(?:no|not|never|without|skip|avoid|do(?:n['’]t|nt)|(?:can|could|should|would|must)(?:n['’]t|nt)|khong|chang|chua|bo qua|khoi can)\b/u;
const bareDung = /\bdung (?:phan tich|tom tat|tom luoc|xem|doc|kiem tra|liet ke|lap|in)\b/u;
const ambiguous = new RegExp(`^(?:(?:${inspect}|help(?: me)?|giup(?: toi| minh)?)(?: ${repository})?|${repository})?$`, 'u');

function unwrap(text) {
  return text.replace(/[.!?]$/u, '').trimEnd().replace(politeStart, '').replace(politeEnd, '');
}

function matchTask(text) {
  return patterns.find(([, pattern]) => pattern.test(text))?.[0];
}

// Match the entire request. Only this fixed kind crosses into the task runner.
export function classifyTaskRequest(request) {
  if (Buffer.byteLength(request) > maxRequestBytes) return { code: 'request-too-large' };
  if (/[\p{Cc}\p{Cf}]/u.test(request)) return { code: 'unsupported-request' };
  const text = unwrap(request.normalize('NFD').toLowerCase().replace(/\p{M}+/gu, '').replaceAll('đ', 'd')
    .trim().replace(/ +/gu, ' '));
  if (negation.test(text) || bareDung.test(text) || /(?:^|[^\p{L}])đừng(?=$|[^\p{L}])/iu.test(request.normalize('NFC'))) {
    return { code: 'negated-request' };
  }

  const kind = matchTask(text);
  if (kind) return { kind };

  const parts = text.split(/(?:,? (?:and|or|then|with|va|hoac|hay|roi|kem) |, |; *)/u);
  if (parts.length > 1) {
    const kinds = parts.map(part => matchTask(unwrap(part)));
    if (kinds.every(Boolean)) return { code: new Set(kinds).size > 1 ? 'conflicting-intents' : 'ambiguous-intent' };
  }
  return { code: ambiguous.test(text) ? 'ambiguous-intent' : 'unsupported-request' };
}
