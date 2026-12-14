import { fold } from './store.mjs';

const stopwords = new Set(('a an the which what who how why when where is are was were be been do does did for '
  + 'of to and or in with from on by at it its this that these those me i my you your he she they their we our '
  + 'as has have had can could should would will if then just says said another only already '
  + 'tai sao the nao cai gi dieu la co va cua trong voi cho khi de da mot nhung duoc dung hay thi se con '
  + 'can bao ve cung rat dang nay do o tu den ra theo bang nhu nhieu lai truoc sau lam cach khong van phai nen moi chua').split(' '));

// Local vocabulary for software and agent operations. Match phrases before
// removing stopwords so a Vietnamese phrase counts as one piece of evidence.
const technical = [
  ['backend', 'backend adapter', 'model provider', 'adapter', 'bo noi'],
  ['permission', 'permissions', 'authorization', 'authorize', 'authorized', 'approved', 'quyen', 'quyen thuc thi', 'phan quyen', 'cap quyen'],
  ['scope', 'pham vi', 'gioi han truy cap'],
  ['argument', 'arguments', 'parameter', 'parameters', 'tham so', 'doi so'],
  ['summary', 'summarize', 'summarise', 'tong hop', 'tom tat'],
  ['evidence', 'observations', 'observation', 'bang chung', 'quan sat', 'du kien', 'du lieu kiem chung'],
  ['conclusion', 'conclude', 'ket luan', 'chot'],
  ['explanation', 'narrative', 'interpretation', 'loi giai thich', 'loi dien giai', 'dien giai', 'giai thich'],
  ['count', 'counts', 'totals', 'so dem', 'so lieu'],
  ['retry', 'retries', 'retried', 'reattempt', 'attempt', 'attempts', 'try again', 'thu lai', 'goi lai'],
  ['cancel', 'cancelled', 'canceled', 'cancellation', 'abort', 'aborted', 'huy', 'ngat'],
  ['transient failure', 'temporary error', 'transient error', 'temporary failure', 'loi tam thoi', 'loi nhat thoi', 'http 502', 'http 503', 'http 504'],
  ['deadline', 'time limit', 'han chot', 'gioi han thoi gian', 'thoi han'],
  ['excerpt', 'excerpts', 'trich doan', 'doan trich'],
  ['compact', 'shorten', 'shortening', 'rut gon', 'thu gon'],
  ['dependency graph', 'do thi phu thuoc'],
  ['entry point', 'entrypoint', 'entrypoints', 'diem vao'],
  ['split certificate', 'chung chi chia', 'chung chi phep chia'],
  ['fallback', 'escape hatch', 'phuong an du phong', 'du phong'],
  ['code navigation', 'dieu huong ma', 'repository map', 'code map', 'ban do kho ma', 'ban do repository'],
  ['model input', 'dau vao mo hinh'],
  ['native binding', 'native addon', 'native module', 'module native', 'node module version', 'err dlopen failed'],
  ['runtime mismatch', 'runtime incompatibility', 'incompatible runtime', 'loi tuong thich runtime', 'khong tuong thich runtime', 'lech runtime', 'ebadengine'],
  ['old dependency', 'legacy dependency', 'outdated dependency', 'dependency cu', 'phu thuoc cu'],
  ['snapshot limit', 'snapshot budget', 'gioi han snapshot', 'tran snapshot'],
  ['output limit', 'log limit', 'log truncation', 'output spam limit', 'gioi han nhat ky', 'cat nhat ky', 'luoc nhat ky'],
  ['disk space', 'disk usage', 'storage', 'dung luong', 'o dia', 'cho trong', 'luu tru'],
  ['memory usage', 'working set', 'private working set', 'ram', 'bo nho vat ly'],
  ['cpu usage', 'cpu utilization', 'processor usage', 'cpu', 'bo xu ly']
];

// These concepts contribute evidence in combination with other topics.
const common = [
  ['note', 'notes', 'ghi chu'],
  ['source', 'sources', 'nguon'],
  ['complete', 'completion', 'hoan thanh'],
  ['example', 'examples', 'vi du', 'sample', 'samples', 'mau'],
  ['context', 'context window', 'cua so ngu canh', 'cua so dau vao', 'ngu canh'],
  ['budget', 'ngan sach'],
  ['model', 'mo hinh'],
  ['repository', 'repo', 'kho ma']
];

const byFirstWord = new Map();
for (const [groups, specific] of [[technical, true], [common, false]]) {
  for (const group of groups) {
    const key = ':' + group[0];
    for (const literal of group) {
      const words = literal.split(' ');
      const first = words[0];
      if (!byFirstWord.has(first)) byFirstWord.set(first, []);
      byFirstWord.get(first).push({ key, literal, words, specific });
    }
  }
}
for (const entries of byFirstWord.values()) entries.sort((a, b) => b.words.length - a.words.length);

export function searchTerms(value) {
  const words = fold(value).match(/[\p{L}\p{N}]+/gu) ?? [];
  const keywords = new Set(words.filter(word => !stopwords.has(word)));
  const terms = new Map();
  for (let i = 0; i < words.length;) {
    const word = words[i];
    const alias = byFirstWord.get(word)?.find(entry =>
      entry.words.every((part, offset) => part === words[i + offset]));
    if (alias) {
      const previous = terms.get(alias.key);
      if (!previous || previous.words.length < alias.words.length) terms.set(alias.key, alias);
      i += alias.words.length;
    } else {
      if (keywords.has(word)) terms.set(word, { literal: word, words: [word], specific: false });
      i++;
    }
  }
  return { terms, keywords };
}

export function evidenceIdentifiers(value) {
  const names = value.match(/\b[A-Z][a-z\d]+(?:[A-Z][a-z\d]+)+\b/gu) ?? [];
  const codes = value.match(/\b(?:E(?:BADENGINE|RESOLVE|CONNREFUSED|NOENT|ACCES|TIMEDOUT|ADDRINUSE)|(?:ERR|NODE|MODULE)_[A-Z0-9_]+|TS\d{4,5})\b/giu) ?? [];
  return new Set([...names, ...codes].map(name => name.toLowerCase()));
}

// Personal-memory vocabulary stays separate from document and name ranking.
export const memoryVocabulary = Object.freeze({
  console: /\b(?:terminal|console|shell|dong lenh|trinh dong lenh|cua so lenh|command prompt|cmd|powershell)\b/u,
  deadline: /\b(?:deadline|han hoan thanh|han chot|thoi han|due date)\b/u,
  goal: /\b(?:muc tieu|goal|objective)\b/u,
  preference: /\b(?:so thich|preference|uu tien|prefer|mac dinh|default)\b/u,
  environment: /\b(?:moi truong|environment|phien ban|version)\b/u,
  work: /\b(?:cong viec|ban giao|work|handoff)\b/u
});
