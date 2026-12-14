import { reviewRepository } from '../tools/repository-review.mjs';

const usage = 'node core/cli.mjs github review "<repository>" [--format text|json]';
const labels = {
  ok: 'đã đọc', missing: 'thiếu', skipped: 'bị bỏ qua', invalid: 'không hợp lệ', unreadable: 'không đọc được',
  'too-large': 'vượt giới hạn', observed: 'đã ghi nhận', declared: 'khai báo',
  'file-reference': 'tham chiếu tệp', 'text-pattern': 'mẫu văn bản nhận diện được',
  'unidentified-text': 'chưa nhận diện mẫu văn bản', unclassified: 'chưa phân loại',
  'conflicting-evidence': 'nguồn cho kết quả trái nhau trên máy này', conflict: 'nguồn nêu các định danh khác nhau',
  'some-checks-match': 'một số kiểm tra phù hợp', mismatch: 'không phù hợp với yêu cầu', matches: 'phù hợp với yêu cầu',
  unknown: 'chưa xác định', 'unsupported-format': 'định dạng ngoài tập phân tích'
};
const riskNames = {
  'lifecycle-script': 'Script lifecycle khai báo',
  'possible-executable-download': 'Dấu hiệu tải tệp thực thi hoặc script',
  'download-command': 'Dấu hiệu lệnh tải dữ liệu',
  'shell-command': 'Dấu hiệu lệnh shell',
  'shell-files-present': 'Có tệp mang phần mở rộng shell',
  'shell-or-evaluation': 'Dấu hiệu shell hoặc đánh giá mã trong manifest',
  'administrator-request': 'Dấu hiệu yêu cầu quyền quản trị',
  'destructive-command': 'Dấu hiệu lệnh có thể xoá hoặc thay đổi đĩa',
  'instruction-like-text': 'Văn bản có dạng chỉ dẫn cho tác nhân',
  'sensitive-text-withheld': 'Đã lược đoạn văn bản có dấu hiệu nhạy cảm'
};
const steps = {
  'find-project-purpose': 'Tìm mục mô tả chính thức của dự án.',
  'verify-license-and-dependency-terms': 'Đọc toàn văn giấy phép, điều kiện và giấy phép của dependency.',
  'verify-system-and-runtime-requirements': 'Đối chiếu runtime, hệ điều hành và phần cứng còn thiếu.',
  'inspect-installation-and-hooks': 'Xem lại hướng dẫn gốc, nguồn dependency và lifecycle scripts trước khi cân nhắc cài đặt.',
  'resolve-conflicting-evidence': 'Đối chiếu các nguồn đưa ra thông tin khác nhau trước khi quyết định.'
};
const label = value => labels[value] ?? value;
const cite = ({ path, line, field }) => '[' + path + (line ? ':' + line : '') + (field ? '#' + field : '') + ']';

export function formatRepositoryReview(report) {
  const rows = ['Đánh giá repository · ' + (report.status === 'partial' ? 'phạm vi báo cáo bị giới hạn' : 'đã đọc xong'),
    'Dữ liệu và trích dẫn từ repository chưa được xác minh. Đánh giá tĩnh chưa xác định mức an toàn.'];
  if (report.project) {
    const { commit, packageManager, scripts, proposed } = report.project;
    rows.push('Nguồn · checkout cục bộ · commit ' + (commit ?? 'chưa xác định'),
      'Phạm vi · đọc tĩnh checkout và đối chiếu khả năng cài đặt, build, test.',
      'Package manager · ' + (packageManager ?? 'chưa xác định') + ' · Script mục tiêu · ' + (scripts.join(', ') || 'chưa ghi nhận'));
    if (proposed.length) rows.push('Thứ tự đề xuất · ' + proposed.filter(step => step !== 'start').join(' → ')
      + (proposed.includes('start') ? '. Chọn start riêng nếu mục tiêu là chạy ứng dụng.' : ''),
    'Khi đã xác nhận tin cậy, mở bản trong projects hoặc chủ động tải từ trang Dự án tin cậy và duyệt từng bước.');
    else rows.push('Phạm vi này chỉ có báo cáo hoặc hướng dẫn. Luồng chạy hiện dành cho dự án Node.js/npm đơn.');
  }
  rows.push('Mục đích theo README', report.purpose ? report.purpose.quote + ' ' + cite(report.purpose.source) : 'Chưa tìm thấy mô tả.');
  rows.push('Ngôn ngữ phát hiện qua phần mở rộng', report.languages.map(({ name, files }) => name + ' (' + files + ')').join(', ') || 'Chưa phát hiện.');
  rows.push('Runtime và dependency khai báo');
  for (const item of report.runtimes) rows.push('- ' + item.name + ' ' + item.range + ' ' + cite(item.source));
  if (report.nodeModuleType) rows.push('- Loại module Node.js · ' + report.nodeModuleType + ' [package.json#type]');
  for (const item of report.dependencies) rows.push('- ' + item.ecosystem + ' · ' + item.group + ' · ' + item.name
    + (item.version ? ' ' + item.version : item.kind ? ' · ' + label(item.kind) : '') + ' ' + cite(item.source));
  if (!report.runtimes.length && !report.dependencies.length) rows.push('Chưa có dữ kiện runtime hoặc dependency.');
  rows.push('Yêu cầu hệ thống và phần cứng');
  for (const item of report.requirements) rows.push('- ' + item.quote + ' ' + cite(item.source));
  if (!report.requirements.length) rows.push('Chưa ghi nhận yêu cầu từ phần tài liệu đã đọc.');
  rows.push('Giấy phép · ' + label(report.license.status) + ' · điều kiện chưa xác minh');
  for (const item of report.license.claims) rows.push('- ' + label(item.status) + (item.value ? ' · ' + item.value : '') + ' ' + cite(item.source));
  rows.push('Trích dẫn hướng dẫn cài đặt và chạy');
  for (const item of report.guidance) rows.push('- ' + (item.kind === 'install' ? 'Cài đặt' : 'Chạy') + ' · ' + item.quote + ' ' + cite(item.source));
  if (!report.guidance.length) rows.push('Chưa nhận diện được dòng lệnh trong tập cú pháp hỗ trợ. Xem tài liệu gốc nếu có.');
  rows.push('Dấu hiệu rủi ro');
  for (const item of report.risks) rows.push('- ' + (riskNames[item.code] ?? item.code)
    + (item.script ? ' · script ' + item.script : '') + (item.count ? ' · ' + item.count : '') + ' ' + cite(item.source));
  if (!report.risks.length) rows.push('Chưa ghi nhận dấu hiệu trong phạm vi đọc.');
  const { host, checks, status } = report.compatibility;
  rows.push('Tương thích sơ bộ · ' + label(status),
    'Máy hiện tại · ' + host.platform + '/' + host.architecture + ' · Node.js ' + host.nodeVersion
      + (host.totalRamBytes ? ' · RAM ' + (host.totalRamBytes / 1024 ** 3).toFixed(1) + ' GiB' : ''));
  for (const item of checks) rows.push('- ' + item.name + ' · ' + label(item.status) + (item.source ? ' ' + cite(item.source) : ''));
  rows.push('Cài đặt, chạy thực tế, Python trên máy, GPU/driver và khả năng chạy trên phần cứng còn cần xác minh.',
    'Nguồn đã kiểm');
  for (const item of Object.values(report.source)) rows.push('- ' + cite(item) + ' · ' + label(item.status)
    + (item.projectStatus ? ' · [project] ' + label(item.projectStatus) : ''));
  if (report.limitations.length) rows.push('Giới hạn · ' + report.limitations.join(', '));
  if (Object.keys(report.omitted).length) rows.push('Mục bị lược theo trần báo cáo · ' + JSON.stringify(report.omitted));
  rows.push('Bước tiếp theo để xem xét');
  for (const step of report.nextSteps) rows.push('- ' + steps[step]);
  return rows.join('\n');
}

export async function runRepositoryReview([action, repository, ...flags]) {
  if (action !== 'review' || !repository?.trim() || repository.startsWith('--')
    || (flags.length !== 0 && (flags.length !== 2 || flags[0] !== '--format' || !['text', 'json'].includes(flags[1])))) {
    console.error('Cú pháp đánh giá repository chưa hợp lệ. ' + usage);
    return 2;
  }
  const json = flags[1] === 'json';
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  try {
    const report = await reviewRepository(repository, { signal: controller.signal });
    const output = json ? JSON.stringify(report) : formatRepositoryReview(report);
    if (Buffer.byteLength(output) + 1 > report.limits.maxOutputBytes) throw new RangeError('Review output limit exceeded.');
    console.log(output);
    return 0;
  } catch (error) {
    const code = controller.signal.aborted ? 'cancelled' : error.name === 'TimeoutError' ? 'review-timeout'
      : error instanceof RangeError ? 'review-output-limit' : 'repository-unavailable';
    const messages = {
      cancelled: 'Đã hủy đánh giá.',
      'review-timeout': 'Đã hết thời hạn đánh giá.',
      'review-output-limit': 'Báo cáo vượt trần dữ liệu.',
      'repository-unavailable': 'Không đọc được repository cục bộ đã chọn.'
    };
    if (json) console.log(JSON.stringify({ status: 'failed', code, message: messages[code] }));
    else console.error(messages[code] + ' [' + code + ']');
    return code === 'cancelled' ? 130 : 1;
  } finally {
    process.off('SIGINT', cancel);
  }
}
