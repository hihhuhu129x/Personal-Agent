import { compareVersionRange } from '../tools/node-version-range.mjs';
import { sensitiveKnowledge } from './knowledge/sensitive.mjs';

export const privateKeyBoundary = /-----\s*(?:BEGIN|END)\s+[A-Z ]*PRIVATE KEY-----/iu;
const environmentSecret = /(?:^|[^\w])(?:npm_config_)?(?:_auth(?:token)?|aws_secret_access_key|private_key|db_pass)\s*["']?\s*[:=]/iu;
const credentialHeader = /\b(?:proxy-authorization|authorization|set-cookie|cookie)\s*["']?\s*[:=]/iu;
const credentialUrl = /\b[a-z][a-z\d+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/iu;
const signingAssignment = /(\b(?:[a-z][a-z\d_]{0,39}_)?(?:secret|signing)_key["']?\s*([:=])\s*)("(?:[^"\\]|\\.)*(?:"|$)|'(?:[^'\\]|\\.)*(?:'|$)|<[^>]*>|\[[^\]]*\]|[^\s,;\]}]+)/giu;
const placeholderKey = /^(?:example|placeholder|replace[-_]me|change[-_]me|unset|null|undefined|\[redacted\]|<(?:(?:your[_ -])?(?:secret|signing)[_ -]key|placeholder)>|your_(?:secret|signing)_key)$/iu;

function filterNamedProjectKeys(line) {
  return line.replace(signingAssignment, (all, assignment, operator, raw) => {
    const quoted = raw.startsWith('"') || raw.startsWith("'");
    const closed = !quoted || raw.length >= 2 && raw[0] === raw.at(-1);
    const value = quoted && closed ? raw.slice(1, -1) : raw;
    if (closed && (value === '' || placeholderKey.test(value)
      || operator === ':' && !quoted && /^(?:string|number|boolean)$/u.test(value))) return all;
    return assignment + '[ẩn]';
  });
}

export function filterProjectOutput(text, privateKey = false) {
  const plain = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, '').replace(/[\p{Cf}\u0000-\u0008\u000b\u000c\u000e-\u001f]/gu, '');
  if (privateKey || privateKeyBoundary.test(plain)) return 'Đã ẩn nhật ký có dấu hiệu chứa khóa riêng.';
  return plain.split('\n').map(line => sensitiveKnowledge(line) || credentialHeader.test(line)
    || environmentSecret.test(line) || credentialUrl.test(line)
    ? '[ẩn]' : filterNamedProjectKeys(line)).join('\n');
}

export function suppliedNodeVersions(text) {
  const versions = { required: new Set(), current: new Set() };
  const fields = /\b(required|current)\s*(?::\s*)?(?:\{([^}\r\n]{1,200})\}|node(?:\.js)?\s*[:=]?\s*([^,;\r\n]{1,160}?)(?=[,;\r\n]|[.!?](?:\s|$)|\s+(?:(?:and|và)\s+)?(?:required|current)\b|$))/giu;
  for (const [, field, object, plain] of text.matchAll(fields)) {
    const value = plain?.trim().replace(/^(['"`])(.*)\1$/u, '$2')
      ?? /\bnode\s*:\s*(['"])([^'"\r\n]{1,160})\1/iu.exec(object)?.[2].trim();
    if (value && /^[\w .+*^~<>=|/-]+$/u.test(value)) versions[field.toLowerCase()].add(value);
  }
  if (versions.required.size !== 1 || versions.current.size !== 1) return null;
  const [required] = versions.required;
  const [current] = versions.current;
  return { required, current, compatibility: compareVersionRange(current.replace(/^v/iu, ''), required) };
}

export function nodeVersionGuidance({ required, current, compatibility }) {
  const comparison = compatibility === 'mismatch' ? ' không đáp ứng ' : compatibility === 'matches' ? ' đáp ứng ' : null;
  return [
    'Dữ kiện được cung cấp · required Node ' + required + ', current Node ' + current + '.',
    comparison ? 'Đối chiếu · Node ' + current.replace(/^v/iu, '') + comparison + required + '.'
      : 'Đối chiếu · Chưa xác định được với cú pháp dải hoặc phiên bản này.',
    compatibility === 'mismatch'
      ? 'Kiểm tra tiếp · Chọn runtime Node phù hợp với engines. Xác minh lại phiên bản Node và npm trong đúng terminal hoặc cấu hình dự án, rồi kiểm tra lại bước lỗi.'
      : 'Kiểm tra tiếp · Đối chiếu engines của đúng gói và xác minh runtime Node/npm của bước lỗi.'
  ];
}

export function explainProjectFailure(code, output, runtime) {
  const detail = (observation, suggestion) => ({ observation, suggestion });
  // The log is untrusted data. Only recognized signatures select fixed explanations.
  const text = output.replace(/\x1b\[[0-9;]*m/gu, '');
  if (code === 'command-timeout') return detail('Bước chạy vượt thời hạn được duyệt.',
    'Xem phần cuối nhật ký để biết lệnh đang chờ, rồi kiểm tra kết nối hoặc thời gian chạy mà dự án yêu cầu.');
  if (code === 'output-spam-limit') return detail('Bước chạy đã dừng vì tổng đầu ra vượt 64 MiB.',
    'Đối chiếu phần đầu và cuối nhật ký để tìm lệnh đang ghi đầu ra liên tục trước khi duyệt lại.');
  if (/\b(?:TypeError:\s*)?util\.isDate\s+is not a function\b/iu.test(text)) {
    const known = ['core-assert', 'eslint-plugin-ava'].filter(name =>
      text.includes('node_modules\\' + name) || text.includes('node_modules/' + name));
    const location = known.length ? ' Stack trace đi qua ' + known.join(' và ') + '.' : '';
    const removed = Number(runtime.node.split('.')[0]) >= 23;
    return detail('Nhật ký báo util.isDate không tồn tại.' + location
      + (removed ? ' Node.js đã bỏ API này từ v23 và bước dùng Node.js ' + runtime.node + '.' : ''),
    removed ? 'Chọn Node.js 22 portable nếu dự án hỗ trợ rồi duyệt lại test đầy đủ. Kết quả các bước sau lỗi này còn cần kiểm tra.'
      : 'Đối chiếu Node.js mà script thực sự gọi và kiểm tra dependency xuất hiện trong stack trace.');
  }
  if (/\b(?:EBADENGINE|Unsupported engine)\b/iu.test(text)) {
    const versions = suppliedNodeVersions(text);
    return detail('npm báo phiên bản Node.js hoặc npm không khớp yêu cầu engines của dự án hay dependency.',
      (versions ? nodeVersionGuidance(versions).slice(0, 2).join('\n') + '\n' : '')
        + 'Tìm tên gói trong log, so required với current và đối chiếu engines của đúng phiên bản gói. Xác minh runtime trước khi duyệt lại.');
  }
  if (/\b(?:ERR_REQUIRE_ESM|ERR_REQUIRE_ASYNC_MODULE)\b/u.test(text)) return detail(
    'Nhật ký báo xung đột khi nạp module CommonJS và ES module.',
    'Đối chiếu phiên bản Node.js và dependency được nêu trong stack trace với hướng dẫn của dự án.');
  if (/\bNODE_MODULE_VERSION\b|\bERR_DLOPEN_FAILED\b/u.test(text)) return detail(
    'Node.js không nạp được module native.',
    'Kiểm tra phiên bản và kiến trúc Node.js trong nhật ký. Khi đã chọn đúng runtime, duyệt cài bằng runtime đó nếu dự án yêu cầu.');
  if (/\bERESOLVE\b/u.test(text)) return detail('npm không giải được cây phiên bản dependency.',
    'Đọc các dòng dependency và peer dependency xung đột rồi đối chiếu lockfile và npm mà dự án yêu cầu.');
  if (/npm ci.*(?:in sync|package-lock\.json|lockfile)/iu.test(text)) return detail(
    'npm ci báo lockfile thiếu hoặc chưa khớp manifest.',
    'So package.json và package-lock.json với bản upstream rồi chọn lại checkout hợp lệ.');
  if (/\bmissing script\b/iu.test(text)) return detail(
    'npm báo script yêu cầu không tồn tại ở thời điểm chạy.',
    'Đọc mục scripts của đúng package.json, sau đó chọn bước được dự án khai báo.');
  if (/\bECONNREFUSED\b/u.test(text)) return detail(
    'Đầu ra của bước có ECONNREFUSED. Đích đã từ chối kết nối và chưa xác định được dịch vụ gặp lỗi.',
    'Xác định host và cổng của thao tác lỗi, rồi đối chiếu trạng thái lắng nghe tại đích. Chỉ duyệt lại khi có dữ kiện mới.');
  if (/\b(?:MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND)\b|not recognized/iu.test(text)) return detail(
    'Nhật ký báo không tìm thấy module hoặc lệnh mà script cần.',
    'Kiểm tra dependency được nêu và kết quả của bước cài đặt trên checkout này.');
  if (/\b(?:EAI_AGAIN|ENOTFOUND|ETIMEDOUT|ECONNRESET)\b/u.test(text)) return detail(
    'Nhật ký có lỗi phân giải tên, kết nối hoặc hết thời gian chờ.',
    'Kiểm tra kết nối tới registry hoặc nguồn tải được ghi trong nhật ký.');
  return detail('Bước chạy kết thúc với lỗi.',
    'Tìm thông báo lỗi đầu tiên trong nhật ký và đối chiếu với README. Duyệt riêng mỗi lần chạy tiếp.');
}
