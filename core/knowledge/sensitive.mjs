const placeholders = new Map([
  ['apikey', ['your_api_key', '<your_api_key>']],
  ['token', ['<your_token>']],
  ['accesstoken', ['<your_access_token>']],
  ['refreshtoken', ['<your_refresh_token>']],
  ['password', ['<your_password>', '<your_wifi_password>', 'your_wifi_password']]
]);

function placeholder(label, value, quoted, closed) {
  return placeholders.get(label.toLowerCase().replace(/[ _-]/gu, ''))?.includes(value.toLowerCase())
    && (!quoted || closed);
}

function readValue(text, offset, prose = false) {
  const quote = text[offset];
  const close = quote === '“' ? '”' : quote === '‘' ? '’' : quote;
  if (!/["'\x60]/u.test(quote ?? '') && !(prose && /[“‘]/u.test(quote ?? ''))) {
    return { value: /^[^\s"'\x60\]},]+/u.exec(text.slice(offset))?.[0] ?? '' };
  }
  let end = offset + 1;
  while (end < text.length && text[end] !== '\r' && text[end] !== '\n') {
    if (text[end] === close) return { value: text.slice(offset + 1, end), quoted: true, closed: true };
    if (text[end] === '\\' && /[^\r\n]/u.test(text[end + 1] ?? '')) end++;
    end++;
  }
  return { value: text.slice(offset + 1, end), quoted: true, closed: false };
}

function schemaTypeOffsets(text) {
  // Only plain property types inside an explicit interface or object type.
  // A standalone key/value line or a quoted literal is still a value.
  const offsets = new Set();
  const blocks = /(?:^|\n)[ \t]*(?:export[ \t]+)?(?:interface[ \t]+[A-Za-z_$][\w$]*|type[ \t]+[A-Za-z_$][\w$]*[ \t]*=)\s*\{([^{}]*)\}/gu;
  for (const block of text.matchAll(blocks)) {
    let start = block.index + block[0].indexOf('{') + 1;
    const fields = block[1].split(/[;\r\n]/u);
    for (const field of fields) {
      const match = /^([ \t]*(?:readonly[ \t]+)?)[A-Za-z_$][\w$]*\??[ \t]*:[ \t]*(?:string|number|boolean|null|undefined)[ \t]*$/u.exec(field);
      if (match) offsets.add(start + match[1].length);
      start += field.length + 1;
    }
  }
  return offsets;
}

function describedType(text, start, valueEnd) {
  // A description must label the identifier as a variable or field and
  // must not introduce a value after the type.
  const before = text.slice(Math.max(0, start - 80), start);
  const after = text.slice(valueEnd, valueEnd + 120);
  return /(?:^|[^\p{L}\p{N}_])(?:biến(?: môi trường)?|bien(?: moi truong)?|trường|truong|thuộc tính|thuoc tinh|variable|field|property|let|var|const)\s+["'\x60]?$/iu.test(before)
    && /^(?:[ \t]*(?:$|[.)\r\n])|[ \t]+(?:dùng để|dung de|là kiểu|la kieu|is (?:the |a )?(?:declared )?type)(?=\s|$|[.,]))/iu.test(after)
    && !/^\s*(?:=|:|giá trị|gia tri|value\b)/iu.test(after);
}

// Fold the grammar but keep offsets and read the value from the original NFC text.
// Each matched letter maps to one ASCII letter or stays unchanged.
const syntax = text => text.replace(/[A-ZÀ-ỹ]/gu, letter => {
  const base = letter.toLowerCase().replace('đ', 'd').normalize('NFD').replace(/\p{M}/gu, '');
  return /^[a-z]$/u.test(base) ? base : letter;
}).replace(/[^\S\r\n]/gu, ' ');
const space = '[^\\S\\r\\n]';
const wifi = 'wi(?:[-‐‑]|' + space + ')?fi';
const proseCredential = new RegExp('(?<![\\p{L}\\p{N}_])(?:mat' + space + '+khau(?:' + space + '+(?:mang'
  + space + '+)?' + wifi + ')?|pass' + space + '+' + wifi + '|(?:' + wifi + space + '+)?(?:password|passphrase)'
  + '|(?:api|access|refresh)[ _-]?(?:key|token)|ma' + space + '+otp)(?![\\p{L}\\p{N}_])','gu');
const relation = /(?<assignment>[:：=＝] *)|(?<![\p{L}\p{N}_])(?:(?:(?:da|vua|nay|duoc) +){0,3}(?:doi|dat|cap +nhat|chuyen) +(?:lai +)?(?:thanh|sang)|(?:(?:is|was|has +been) +)?(?:set|changed|reset|updated) +to|has +(?:the +)?value|(?:la|is|was)(?: +now)?|thanh) +/gu;
const qualifier = /^(?:[^\S\r\n]+[\p{L}\p{N}_]+(?:[-’'][\p{L}\p{N}_]+)*){0,8}[^\S\r\n]*$/u;
const fronted = /\b(?:is|was)[^\S\r\n]+(?:the|my|our|your|their)(?:[^\S\r\n]+[a-z0-9-]+){0,4}[^\S\r\n]+$/u;
const description = /^(?:(?:stored|saved|managed|rotated|required|configured|generated)\b(?:[.!?]*$| (?:in|by|for|on|using|before|automatically)\b)|(?:duoc (?:luu|dat lai|quan ly|tao|yeu cau)|bat buoc)(?=\s|$|[.,!?]))/u;
const questionValue = /^(?:gi(?: +(?:nhi|vay|the|a|ha))?|bao +nhieu|the +nao|what(?: +(?:again|exactly))?)(?= *$|[.!?,;]+(?: +|$))/u;
const changeQuestion = /(?:\b(?:lam sao|cach nao|bang cach nao) (?:de )?(?:doi|dat lai)|\b(?:can i|how (?:can|do) i) (?:change|reset))[^\S\r\n]+$/u;

function proseRelation(clause) {
  for (const match of clause.matchAll(relation)) {
    const subject = clause.slice(0, match.index);
    if (qualifier.test(subject)) return { length:match.index + match[0].length,
      qualified:!!subject.trim(), assignment:!!match.groups.assignment };
  }
}

function proseSecret(text) {
  const grammar = syntax(text);
  for (const { 0:label, index } of grammar.matchAll(proseCredential)) {
    const end = index + label.length;
    // Bound each clause scan; the outer scan still checks later labels anywhere in the input.
    const clause = grammar.slice(end, end + 160).split(/[\r\n]/u, 1)[0];
    const before = grammar.slice(Math.max(0, index - 100), index);
    const attached = proseRelation(clause);
    const inverted = fronted.test(before);
    if (!attached && !inverted) continue;
    if (attached?.assignment && !attached.qualified && !/^pass\s|wi[-‐‑\s]?fi/u.test(label)) continue;
    const offset = end + (attached?.length ?? (/^[^\S\r\n]+/u.exec(clause)?.[0].length ?? 0));
    const { value, quoted, closed } = readValue(text, offset, true);
    if (value.trim().length < 2) continue;
    const predicate = clause.slice(offset - end);
    if (!quoted && !attached?.assignment && (description.test(predicate) || questionValue.test(predicate)
      || /^duoc[ \t]*[.!?]*$/u.test(predicate) && changeQuestion.test(before))) continue;
    const key = /mat\s+khau|password|passphrase|^pass\s/u.test(label) ? 'password' : label;
    const candidate = quoted ? value : value.replace(/^(<[^<>]+>)[.!?]+$/u, '$1');
    if (!placeholder(key, candidate, quoted, closed)) return true;
  }
  return false;
}

function hasUrlPassword(text) {
  // Scan the raw authority so malformed hosts and multi-host DSNs cannot hide userinfo.
  const schemes = /(?<![a-z0-9+.-])(?:https?|ftp|postgres(?:ql)?|mysql|rediss?|mongodb(?:\+srv)?):\/\//giu;
  for (const match of text.matchAll(schemes)) {
    const start = match.index + match[0].length;
    let separator = -1;
    for (let i = start; i < text.length && !/[/?#\s]/u.test(text[i]); i++) {
      if (text[i] === ':' && separator < 0) separator = i;
      if (text[i] === '@' && separator >= start && i > separator + 1) return true;
    }
  }
  return false;
}

export function sensitiveReason(text) {
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|sk-(?:proj-)?[A-Za-z0-9_-]{12,}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b|\bBearer\s+[A-Za-z0-9._~+/-]{12,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/iu.test(text)) {
    return 'định dạng khóa hoặc token';
  }
  if (hasUrlPassword(text)) return 'thông tin đăng nhập trong URL';
  if (/(?:^|[^\p{L}\p{N}_])(?:cccd|căn cước công dân|can cuoc cong dan)[ \t]+\d{12}(?!\d)/iu.test(text)) {
    return 'định dạng số định danh';
  }
  const assignments = /(password|passwd|passphrase|secret|credential|(?:api|access|refresh)[ _-]?(?:key|token)|token|mật khẩu|mat khau|mã otp|ma otp|số thẻ|so the|căn cước công dân|can cuoc cong dan|cccd)\s*(?:["'\x60]\s*)?([:=])\s*/giu;
  let typeOffsets;
  for (const match of text.matchAll(assignments)) {
    const [, label, operator] = match;
    const { value, quoted, closed } = readValue(text, match.index + match[0].length);
    if (quoted ? !value.trim() : value.length < 3) continue;
    if (placeholder(label, value, quoted, closed)) continue;
    if (!quoted && operator === ':' && /^(?:string|number|boolean|null|undefined)[.;]?$/u.test(value)
      && (describedType(text, match.index, match.index + match[0].length + value.length)
        || (typeOffsets ??= schemaTypeOffsets(text)).has(match.index))) continue;
    return 'giá trị giống thông tin xác thực hoặc định danh';
  }
  if (proseSecret(text.normalize('NFC'))) return 'giá trị giống thông tin xác thực';
  return null;
}

export const sensitiveKnowledge = text => sensitiveReason(text) !== null;
export const sensitiveRecord = record => [record.title, record.text, record.source].some(sensitiveKnowledge);
export const withheldNotice = (count, item) => count
  ? 'Đã ẩn ' + count + ' ' + item + ' có dấu hiệu chứa dữ liệu nhạy cảm.' : '';
