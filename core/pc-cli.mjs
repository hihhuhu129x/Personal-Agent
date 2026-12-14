import { diagnosePc } from './pc-diagnostics.mjs';
import { normalizeDrive, readWindowsVolume } from './windows-volume.mjs';

const pcUsage = 'node core/cli.mjs pc diagnose [--drive <C:>] [--format text|json]\n'
  + 'node core/cli.mjs pc processes [--format text|json]\n'
  + 'node core/cli.mjs pc large-files "<thư mục>" [--format text|json]\n'
  + 'node core/cli.mjs pc folder-usage "<thư mục>" [--format text|json]\n'
  + 'node core/cli.mjs pc startup [--format text|json]\n'
  + 'node core/cli.mjs pc apps [--query "<tên>"] [--format text|json]\n'
  + 'node core/cli.mjs pc checkup [--drive <C:>] [--folder "<thư mục>"] [--apps] [--format text|json]\n'
  + 'node core/cli.mjs pc ask "<yêu cầu tiếng Việt>" [--backend ollama] [--format text|json]';

const messages = {
  'cpu-counters-unavailable': 'Thiếu bộ đếm CPU hợp lệ giữa hai lần lấy mẫu',
  'memory-counters-unavailable': 'Thiếu số đo RAM hợp lệ',
  'os-data-unavailable': 'Thiếu thông tin hệ điều hành',
  'access-denied': 'Hệ điều hành từ chối truy cập',
  'requires-windows': 'Phép đo này cần Windows',
  'drive-not-found': 'Không tìm thấy ổ đã chọn',
  'unknown-drive': 'Windows chưa xác định được loại ổ',
  'network-drive': 'Ổ mạng nằm ngoài phạm vi',
  'removable-drive': 'Ổ rời nằm ngoài phạm vi',
  'optical-drive': 'Ổ quang nằm ngoài phạm vi',
  'ram-drive': 'Ổ RAM nằm ngoài phạm vi',
  'drive-type-changed': 'Loại ổ thay đổi trong lúc đo',
  'system-tool-unavailable': 'Không xác minh được công cụ hệ thống Windows',
  'volume-query-failed': 'Công cụ hệ thống không đọc được dung lượng ổ',
  'volume-timeout': 'Truy vấn dung lượng ổ quá thời hạn',
  'volume-output-limit': 'Đầu ra truy vấn ổ vượt giới hạn',
  'invalid-volume-output': 'Dữ liệu dung lượng ổ không hợp lệ',
  'invalid-local-directory': 'Hãy chọn một thư mục trên ổ cục bộ',
  'sensitive-directory': 'Thư mục nhạy cảm nằm ngoài phạm vi',
  'directory-not-found': 'Không tìm thấy thư mục theo đường dẫn đã nhập',
  'directory-unavailable': 'Không tìm thấy hoặc không xác minh được thư mục. Hãy kiểm tra đường dẫn hoặc chọn lại thư mục đang tồn tại',
  'process-query-failed': 'Không lấy được bộ đếm tiến trình Windows',
  'process-sample-unavailable': 'Thiếu mẫu tiến trình hợp lệ',
  'cpu-count-unavailable': 'Không xác minh được số bộ xử lý logic',
  'cpu-sample-unavailable': 'Thiếu cặp mẫu CPU hợp lệ',
  'invalid-process-counters': 'Bỏ qua bộ đếm tiến trình không hợp lệ',
  'invalid-process-output': 'Đầu ra bộ đếm tiến trình không hợp lệ',
  'process-timeout': 'Truy vấn tiến trình quá thời hạn',
  'process-output-limit': 'Đầu ra truy vấn tiến trình vượt giới hạn',
  'process-sample-limit': 'Mẫu tiến trình vượt giới hạn số hàng',
  'scan-entry-limit': 'Đã đạt giới hạn số mục',
  'scan-depth-limit': 'Đã đạt giới hạn độ sâu',
  'scan-time-limit': 'Đã đạt thời hạn quét',
  'scan-root-changed': 'Danh tính thư mục gốc đã thay đổi',
  'scan-directory-changed': 'Danh tính một thư mục con đã thay đổi',
  'scan-unreadable': 'Có mục không đọc được',
  'scan-size-overflow': 'Bỏ qua tệp làm tổng dung lượng vượt giới hạn biểu diễn chính xác',
  'report-output-limit': 'Báo cáo vượt giới hạn đầu ra',
  'apps-output-limit': 'Đầu ra truy vấn Registry vượt giới hạn',
  'apps-timeout': 'Truy vấn Registry quá thời hạn',
  'apps-query-failed': 'Công cụ hệ thống không đọc được bản đăng ký phần mềm',
  'invalid-apps-output': 'Đầu ra kiểm kê không hợp lệ',
  'startup-timeout': 'Kiểm kê khởi động quá thời hạn',
  'startup-output-limit': 'Đầu ra kiểm kê khởi động vượt giới hạn',
  'startup-query-failed': 'Không đọc được nguồn khởi động Windows',
  'invalid-startup-output': 'Dữ liệu kiểm kê khởi động không hợp lệ',
  'checkup-timeout': 'Phép đo chưa hoàn thành ở thời hạn tổng',
  'checkup-probe-failed': 'Phép đo gặp lỗi',
  'unsupported-pc-request': 'Yêu cầu nằm ngoài tập câu kiểm tra PC được hỗ trợ',
  'pc-request-too-large': 'Yêu cầu kiểm tra PC vượt giới hạn',
  'pc-drive-required': 'Hãy chỉ định đúng ký tự ổ cục bộ',
  'pc-folder-required': 'Hãy chỉ định thư mục cục bộ cần xem',
  'pc-multiple-intents': 'Hãy chọn một phép đo cho mỗi yêu cầu',
  'pc-clarification-required': 'Chưa xác định được phép đo cần thực hiện',
  'pc-model-invalid': 'Đề xuất Ollama không đúng hợp đồng',
  'pc-model-budget': 'Đề xuất Ollama vượt ngân sách',
  'pc-model-timeout': 'Ollama quá thời hạn phân loại',
  'pc-model-unavailable': 'Ollama local không sẵn sàng',
  'pc-model-cancelled': 'Đã hủy yêu cầu Ollama',
  'ollama-deadline': 'Thời gian còn lại không đủ để gọi Ollama',
  'ollama-ram': 'RAM khả dụng thấp',
  'ollama-metadata': 'Chưa xác định được tài nguyên Ollama',
  'ollama-busy': 'Đang có lượt Ollama khác trong tiến trình này',
  'pc-model-rejected': 'Ollama đề xuất từ chối yêu cầu',
  'pc-confirmation-required': 'Đề xuất Ollama chưa được xác nhận trên terminal',
  'process-cpu-sample': 'CPU tiến trình cao trong mẫu',
  'process-private-working-set': 'Phần RAM resident riêng của tiến trình đáng kiểm tra',
  'large-file-observed': 'Có tệp từ 1 GiB trong phần đã quét',
  'cpu-topology-differs': 'Hai phép đo CPU ghi nhận số bộ xử lý logic khác nhau',
  'cpu-samples-differ': 'CPU của tiến trình trong mẫu riêng cao hơn số tổng ở mẫu hệ thống',
  'private-ram-data-inconsistent': 'Có số đo RAM resident riêng vượt RAM vật lý đã ghi nhận',
  'high-cpu-sample': 'CPU sử dụng cao trong khoảng lấy mẫu',
  'high-physical-memory-use': 'Tỷ lệ RAM vật lý đang dùng cao lúc đo',
  'low-volume-free-space': 'Ổ logic còn ít dung lượng trống theo tỷ lệ'
};
const number = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 1 });
const gib = bytes => number.format(bytes / (1024 ** 3)) + ' GiB';
const mib = bytes => number.format(bytes / (1024 ** 2)) + ' MiB';
const percent = value => number.format(value) + '%';
export const pcMessage = code => messages[code] ?? 'Không thu được số đo';
const explain = code => pcMessage(code) + ' [' + code + ']';
const metrics = d => 'Thời gian ' + number.format(d.elapsedMs) + ' ms · peak RSS Node ' + mib(d.nodePeakRssBytes)
  + ' · ' + d.childProcessesStarted + ' tiến trình phụ';

export function formatFileSize(bytes) {
  for (const [unit, power] of [['GiB', 3], ['MiB', 2], ['KiB', 1]]) {
    const scale = 1024 ** power;
    if (bytes >= scale) return number.format(bytes / scale) + ' ' + unit;
  }
  return number.format(bytes) + ' B';
}

export function formatDiagnostics({ operatingSystem, cpu, memory, disk, findings, status, diagnostics }) {
  const lines = [status === 'completed' ? 'Chẩn đoán PC · hoàn thành' : 'Chẩn đoán PC · thiếu dữ liệu', 'Dữ kiện'];
  if (operatingSystem.status !== 'not-requested') lines.push('Hệ điều hành · ' + (operatingSystem.status === 'ok'
    ? `${operatingSystem.type} ${operatingSystem.release} · ${operatingSystem.architecture}` : explain(operatingSystem.code)));
  lines.push('CPU · ' + (cpu.logicalProcessors ? `${cpu.model ?? 'chưa rõ model'} · ${cpu.logicalProcessors} bộ xử lý logic · ` : '')
    + (cpu.status === 'ok' ? `${percent(cpu.utilizationPercent)} thời gian bận trong mẫu ${number.format(cpu.sampleMs)} ms` : explain(cpu.code)));
  lines.push('RAM vật lý · ' + (memory.status === 'ok'
    ? `tổng ${gib(memory.totalBytes)} · khả dụng ${gib(memory.availableBytes)} · đang dùng ước tính ${gib(memory.usedBytes)} (${percent(memory.usedPercent)})`
    : explain(memory.code)));
  if (memory.availableDefinition === 'windows-available-physical') {
    lines.push('  RAM khả dụng gồm trang trống, trang đã zero hoá và bộ nhớ standby có thể tái sử dụng ngay.');
  }
  lines.push(disk.status === 'not-requested' ? 'Ổ đĩa · chưa chọn ổ. Dùng --drive C: để đo một ổ logic.'
    : `Ổ logic ${disk.drive} · ` + (disk.status === 'ok'
      ? `tổng ${gib(disk.totalBytes)} · trống ${gib(disk.freeBytes)} · đã dùng ${gib(disk.usedBytes)} (${percent(disk.usedPercent)})`
      : explain(disk.code)));
  lines.push('Dấu hiệu theo ngưỡng');
  if (findings.length === 0) lines.push('Chưa ghi nhận vượt ngưỡng trong các số đo thu được.');
  for (const item of findings) {
    lines.push(`${messages[item.code]} · ${percent(item.valuePercent)} (ngưỡng ${percent(item.thresholdPercent)}) · chưa xác định nguyên nhân`);
  }
  lines.push(`Thời gian ${number.format(diagnostics.elapsedMs)} ms · peak RSS Node ${number.format(diagnostics.nodePeakRssBytes / 1024 ** 2)} MiB · ${diagnostics.childProcessesStarted} tiến trình phụ`);
  return lines.join('\n');
}

function performanceText(report) {
  const processes = report.kind === 'pc-processes';
  const lines = [processes ? 'Tiến trình Windows' : 'Tệp lớn trong thư mục đã chọn'];
  if (report.code) lines.push(explain(report.code));
  else {
    const c = report.coverage;
    if (processes) {
      lines.push('CPU trong khoảng lấy mẫu · tỷ lệ trên ' + report.logicalProcessors + ' bộ xử lý logic');
      for (const row of report.topCpu) {
        lines.push('- ' + row.name + ' (PID ' + row.pid + ') · ' + percent(row.cpuPercent) + ' · ' + number.format(row.sampleMs) + ' ms');
      }
      lines.push('RAM resident · working set tổng và phần private');
      for (const row of report.topMemory) {
        lines.push('- ' + row.name + ' (PID ' + row.pid + ') · ' + mib(row.workingSetBytes) + ' · private ' + mib(row.privateWorkingSetBytes));
      }
      lines.push('Đã quan sát ' + c.observed + ' tiến trình · mới ' + c.new + ' · vắng ở mẫu cuối '
        + c.disappeared + ' · PID đổi danh tính ' + c.identityChanged);
      for (const check of report.checks) {
        lines.push(check.code === 'resample-top-cpu'
          ? 'Lấy mẫu lại PID ' + check.pid + ' nếu tải CPU ' + percent(check.cpuPercent) + ' còn kéo dài.'
          : 'Đối chiếu working set và phần private của PID ' + check.pid + ' (' + mib(check.workingSetBytes)
            + ' / ' + mib(check.privateWorkingSetBytes) + ') qua nhiều lần đo.');
      }
    } else {
      if (Number.isSafeInteger(report.thresholdBytes)) {
        lines.push('Chỉ hiện tệp lớn hơn ' + number.format(report.thresholdBytes) + ' byte.');
        if (report.files.length === 0) lines.push('Trong phần đã quét, chưa thấy tệp nào vượt ngưỡng.');
        else if (report.files.length === report.limits.results) lines.push('Hiển thị tối đa ' + report.limits.results + ' tệp lớn nhất.');
      }
      for (const file of report.files) lines.push('- ' + file.path + ' · ' + formatFileSize(file.bytes));
      lines.push('Đã xét ' + c.visitedEntries + ' mục · ' + c.eligibleFiles + ' tệp đủ điều kiện · bỏ qua '
        + c.skippedLinks + ' liên kết, ' + c.skippedSensitive + ' mục nhạy cảm, ' + c.skippedOtherVolume
        + ' mục khác ổ, ' + c.skippedNames + ' tên ngoài giới hạn · ' + c.unreadable + ' mục không đọc được.');
      lines.push('Kích thước là metadata. Hãy xác định mục đích sử dụng trước khi quyết định xử lý tệp.');
    }
    for (const code of report.limitations) lines.push(explain(code));
  }
  lines.push(metrics(report.diagnostics));
  return lines.join('\n');
}

function emitReport(report, format, toText) {
  const render = format === 'json' ? JSON.stringify : toText;
  const output = render(report);
  if (Buffer.byteLength(output) + 1 > 32768) {
    const { schemaVersion, kind, diagnostics } = report;
    console.log(render({ schemaVersion, kind, status: 'unavailable', code: 'report-output-limit', diagnostics }));
    return 1;
  }
  console.log(output);
  return report.status === 'completed' ? 0 : 1;
}

function appsText(report) {
  const lines = ['Kiểm kê phần mềm Windows'];
  if (report.code) lines.push(explain(report.code));
  if (report.sources?.length) {
    lines.push('Khớp ' + report.matched + ' trên ' + report.registryRecords
      + ' bản ghi đã gộp · ' + report.omitted + ' mục khớp ngoài giới hạn hiển thị');
    for (const { name, version, publisher, sources } of report.apps) {
      lines.push('- ' + name + ' · ' + (version ?? 'thiếu phiên bản') + ' · ' + (publisher ?? 'thiếu nhà phát hành')
        + ' [' + sources.join(', ') + ']');
    }
    const states = { ok: 'đã đọc', missing: 'không có khóa', 'access-denied': 'bị từ chối', 'read-failed': 'đọc lỗi' };
    for (const { id, status, limited, skipped, omittedLabels } of report.sources) {
      lines.push(id + ' · ' + states[status] + (limited ? ' · chạm giới hạn' : '')
        + ' · ' + skipped + ' mục không đọc được · ' + omittedLabels + ' mục thiếu tên hiển thị hợp lệ');
    }
  }
  if (report.development) {
    lines.push('Runtime đang chạy Agent · Node.js ' + report.development.agentRuntime.version);
    for (const tool of report.development.tools) {
      const versions = [...new Set(tool.evidence.map(record => record.version).filter(Boolean))];
      const declared = versions.length ? ' · phiên bản khai báo ' + versions.join(', ') : '';
      lines.push(tool.name + ' · ' + (tool.registered ? tool.registered + ' bản ghi' : 'chưa ghi nhận bản đăng ký')
        + declared + ' · tình trạng cài đặt và phiên bản thực tế chưa xác minh');
    }
    lines.push('Ngoài phạm vi · ứng dụng portable, gói Microsoft Store, tài khoản khác và phần mềm không đăng ký.');
  }
  lines.push(metrics(report.diagnostics));
  return lines.join('\n');
}

function folderUsageText(report) {
  const lines = ['Dung lượng thư mục'];
  if (report.code) lines.push(explain(report.code));
  else {
    const types = { installer: 'Bộ cài', cache: 'Cache', 'ai-model': 'Model AI', source: 'Mã nguồn',
      'personal-data': 'Có dấu hiệu dữ liệu cá nhân', unknown: 'Chưa phân loại' };
    lines.push((report.status === 'partial' ? 'Kết quả một phần · ' : '')
      + 'Đã quan sát ' + formatFileSize(report.observedBytes) + ' trên ' + report.coverage.eligibleFiles + ' tệp.');
    if (report.directories.length) {
      lines.push('', 'Thư mục lớn · gồm phần đã quét trong cây con');
      for (const row of report.directories) lines.push('- ' + row.path + ' · ' + formatFileSize(row.bytes));
    }
    if (report.files.length) {
      lines.push('', 'Tệp lớn');
      for (const row of report.files) lines.push('- ' + row.path + ' · ' + formatFileSize(row.bytes) + ' · ' + types[row.category]);
    }
    if (report.categories.length) {
      lines.push('', 'Theo loại');
      for (const row of report.categories) lines.push('- ' + types[row.category] + ' · ' + formatFileSize(row.bytes) + ' · ' + row.files + ' tệp');
    }
    const c = report.coverage;
    lines.push('', 'Đã xét ' + c.visitedEntries + ' mục. Bỏ qua ' + c.skippedLinks + ' liên kết, '
      + c.skippedSensitive + ' mục nhạy cảm hoặc ẩn theo tên, ' + c.skippedOtherVolume + ' mục khác ổ, '
      + c.skippedNames + ' tên ngoài giới hạn. Không đọc được ' + c.unreadable + ' mục.');
    for (const code of report.limitations) lines.push(explain(code));
    lines.push('Phân loại dựa trên tên và phần mở rộng. Đây là kích thước logic, không phải dung lượng có thể thu hồi.');
  }
  lines.push(metrics(report.diagnostics));
  return lines.join('\n');
}

function startupText(report) {
  const lines = ['Ứng dụng khởi động Windows'];
  if (report.code) lines.push(explain(report.code));
  else {
    const labels = { 'user-run': 'Run · tài khoản hiện tại', 'user-once': 'RunOnce · tài khoản hiện tại',
      'machine-run': 'Run · toàn máy', 'machine-once': 'RunOnce · toàn máy',
      'machine32-run': 'Run · toàn máy 32-bit', 'machine32-once': 'RunOnce · toàn máy 32-bit',
      'user-folder': 'Startup Folder · tài khoản hiện tại', 'machine-folder': 'Startup Folder · toàn máy' };
    const states = { ok: 'đã đọc', missing: 'không tìm thấy', 'access-denied': 'bị từ chối',
      'read-failed': 'đọc lỗi', 'outside-scope': 'ngoài phạm vi ổ cục bộ hoặc có liên kết' };
    lines.push((report.status === 'partial' ? 'Kết quả một phần · ' : '') + 'Quan sát ' + report.observed + ' mục'
      + (report.omitted ? ' · còn ' + report.omitted + ' mục ngoài danh sách' : '') + '.');
    if (report.repeatedEntries) lines.push('Ưu tiên đối chiếu ' + report.repeatedEntries
      + ' mục Run có nội dung lệnh trùng hệt nhau. Một chương trình có thể đăng ký ở nhiều nguồn.');
    if (report.runOnceEntries) lines.push('Có ' + report.runOnceEntries
      + ' mục RunOnce. Kiểm tra xem bộ cài hoặc quá trình cập nhật có đang chờ hoàn tất.');
    if (report.observed) lines.push('Trong Trình quản lý tác vụ, mở tab Khởi động để xem trạng thái và mức ảnh hưởng trước khi cân nhắc thay đổi.');
    lines.push('', 'Danh sách đã quan sát');
    for (const row of report.entries) lines.push('- ' + row.name + ' · ' + labels[row.source]
      + (row.type === 'shortcut' ? ' · lối tắt' : '') + (row.repeatedCommand ? ' · trùng lệnh' : ''));
    lines.push('', 'Nguồn');
    for (const source of report.sources) lines.push('- ' + labels[source.id] + ' · ' + states[source.status]
      + ' · ' + source.entries + ' mục' + (source.limited ? ' · chạm giới hạn' : '')
      + (source.skipped ? ' · bỏ qua ' + source.skipped : ''));
    lines.push('Bản ghi chỉ xác nhận đăng ký. Trạng thái bật, tác động, dịch vụ, lịch tác vụ và mục ứng dụng Store chưa được đo ở đây.');
  }
  lines.push(metrics(report.diagnostics));
  return lines.join('\n');
}

async function runDailyCommand(action, args) {
  const folder = action === 'folder-usage';
  const directory = folder ? args[0] : undefined;
  const flags = folder ? args.slice(1) : args;
  if ((folder && (!directory?.trim() || directory.startsWith('--')))
    || (flags.length && (flags.length !== 2 || flags[0] !== '--format' || !['text', 'json'].includes(flags[1])))) {
    console.error('Cú pháp PC chưa hợp lệ.\n' + pcUsage);
    return 2;
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  try {
    const options = { signal: controller.signal };
    const report = folder ? await (await import('./pc-large-files.mjs')).reportFolderUsage(directory, options)
      : await (await import('./windows-startup.mjs')).reportStartup(options);
    return emitReport(report, flags[1], folder ? folderUsageText : startupText);
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    console.error('Đã hủy phép kiểm tra.');
    return 130;
  } finally {
    process.off('SIGINT', cancel);
  }
}

async function runAppsCommand(args) {
  const { normalizeAppQuery, reportApps } = await import('./windows-apps.mjs');
  const options = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]];
    if (options.has(flag) || !(flag === '--query' && !value?.startsWith('--') && normalizeAppQuery(value)
      || flag === '--format' && ['text', 'json'].includes(value))) break;
    options.set(flag, value);
  }
  if (args.length !== options.size * 2) {
    console.error('Cú pháp kiểm kê phần mềm chưa hợp lệ.\n' + pcUsage);
    return 2;
  }
  return emitReport(await reportApps(options.get('--query')), options.get('--format'), appsText);
}

async function runPerformanceCommand(action, args) {
  const processes = action === 'processes';
  const directory = processes ? undefined : args[0];
  const format = processes ? args : args.slice(1);
  if ((!processes && (!directory?.trim() || directory.startsWith('--')))
    || (format.length !== 0 && (format.length !== 2 || format[0] !== '--format' || !['text', 'json'].includes(format[1])))) {
    console.error('Cú pháp PC chưa hợp lệ.\n' + pcUsage);
    return 2;
  }
  const report = processes ? await (await import('./windows-processes.mjs')).reportProcesses()
    : await (await import('./pc-large-files.mjs')).reportLargeFiles(directory);
  return emitReport(report, format[1], performanceText);
}

const checkupLabels = { system: 'Hệ thống', processes: 'Tiến trình', disk: 'Ổ logic', folder: 'Tệp lớn', apps: 'Phần mềm' };
const priorities = { high: 'cao', medium: 'vừa', low: 'thấp' };
const nextStepText = {
  'repeat-system-cpu-sample': 'Lấy thêm nhiều mẫu CPU để xem mức tải có kéo dài.',
  'check-memory-pressure-over-time': 'Theo dõi RAM khả dụng và mức dùng RAM ở nhiều thời điểm.',
  'review-selected-volume-free-space': 'Kiểm tra lại dung lượng trống của ổ đã chọn.',
  'resample-process-cpu': 'Đo lại mức dùng CPU của tiến trình qua vài khoảng lấy mẫu.',
  'compare-process-private-memory-over-time': 'So sánh phần RAM resident riêng của tiến trình qua nhiều lần đo.',
  'verify-file-purpose': 'Xác định mục đích và chủ sở hữu của tệp lớn trước khi xử lý.',
  'repeat-incomplete-measurements': 'Thử lại các phép đo còn thiếu trong phạm vi đã chọn.',
  'repeat-during-slowdown': 'Lấy thêm mẫu tại thời điểm máy chậm để đối chiếu.'
};

function checkupText(report) {
  const lines = ['Kiểm tra tổng hợp PC'];
  if (report.code) {
    lines.push(explain(report.code));
    for (const command of report.commands ?? []) lines.push(command);
  }
  else {
    if (report.triage?.length) {
      lines.push('Nên kiểm tra theo thứ tự');
      for (const [index, task] of report.triage.entries()) {
        const reason = task.finding ? messages[task.finding.code] + ' · ' : '';
        const target = task.finding?.pid === undefined ? '' : ' PID ' + task.finding.pid;
        const missing = task.measurements ? ' (' + task.measurements.map(key => checkupLabels[key]).join(', ') + ')' : '';
        lines.push((index + 1) + '. ' + reason + nextStepText[task.action] + target + missing);
      }
      lines.push('', 'Số đo');
    }
    for (const [key, sample] of Object.entries(report.measurements)) {
      const timing = sample.startedMs === null ? '' : ' · bắt đầu +' + number.format(sample.startedMs)
        + (sample.finishedMs === null ? ' ms' : ', kết thúc +' + number.format(sample.finishedMs) + ' ms');
      const state = { completed: 'đã đo', ok: 'đã đo', partial: 'một phần', unavailable: 'thiếu số đo',
        'timed-out': 'hết thời hạn', 'not-requested': 'chưa yêu cầu' }[sample.status];
      lines.push(checkupLabels[key] + (key === 'disk' && report.scope.drive ? ' ' + report.scope.drive : '') + ' · ' + state + timing);
      if (sample.code) lines.push('  ' + explain(sample.code));
      if (key === 'system' && sample.cpu && sample.memory) {
        const { cpu, memory, timing } = sample;
        lines.push('  CPU · ' + (cpu.status === 'ok' ? percent(cpu.utilizationPercent) + ' trong ' + number.format(cpu.sampleMs) + ' ms' : explain(cpu.code)));
        lines.push('  RAM vật lý · ' + (memory.status === 'ok'
          ? gib(memory.usedBytes) + ' đang dùng (' + percent(memory.usedPercent) + '), khả dụng ' + gib(memory.availableBytes)
          : explain(memory.code)));
        if (timing) lines.push('  CPU bắt đầu +' + number.format(sample.startedMs + timing.cpuStartedMs)
          + ' ms · mẫu RAM tại +' + number.format(sample.startedMs + timing.memoryObservedMs) + ' ms.');
      } else if (key === 'processes') {
        for (const item of sample.topCpu ?? []) lines.push('  ' + item.name + ' (PID ' + item.pid + ') · CPU ' + percent(item.cpuPercent));
        for (const item of sample.topMemory ?? []) lines.push('  ' + item.name + ' (PID ' + item.pid
          + ') · working set ' + formatFileSize(item.workingSetBytes) + ', phần private ' + formatFileSize(item.privateWorkingSetBytes));
      } else if (key === 'disk' && sample.status === 'ok') {
        lines.push('  Trống ' + gib(sample.freeBytes) + ' trên ' + gib(sample.totalBytes) + ' · đã dùng ' + percent(sample.usedPercent));
      } else if (key === 'folder' && sample.coverage) {
        lines.push('  Đã xét ' + sample.coverage.visitedEntries + ' mục · ' + sample.coverage.eligibleFiles + ' tệp đủ điều kiện');
        for (const item of sample.files ?? []) lines.push('  ' + item.path + ' · ' + formatFileSize(item.bytes));
      } else if (key === 'apps' && sample.registryRecords !== undefined) {
        lines.push('  ' + sample.registryRecords + ' bản ghi Registry · phiên bản là khai báo của bộ cài');
        if (sample.development) lines.push('  Công cụ có bản đăng ký · '
          + (sample.development.tools.filter(tool => tool.registered).map(tool => tool.name).join(', ') || 'chưa ghi nhận'));
        if (sample.sources.some(source => source.status !== 'ok' || source.limited || source.skipped)) {
          lines.push('  Nguồn hạn chế · ' + sample.sources.filter(source => source.status !== 'ok' || source.limited || source.skipped)
            .map(source => source.id).join(', '));
        }
      }
      for (const issue of sample.limitations ?? []) lines.push('  ' + explain(issue));
    }
    lines.push('Dấu hiệu và ưu tiên');
    if (!report.findings.length) lines.push('Chưa thấy vượt ngưỡng trong các số đo hợp lệ.');
    for (const item of report.findings) {
      const value = item.valuePercent === undefined ? formatFileSize(item.bytes) : percent(item.valuePercent);
      lines.push('- Ưu tiên ' + priorities[item.priority] + ' · ' + messages[item.code] + ' · ' + value
        + (item.pid === undefined ? '' : ' · ' + item.name + ' (PID ' + item.pid + ')'));
    }
    for (const code of report.observations) lines.push('- ' + explain(code) + ' · các phép đo có khoảng lấy mẫu riêng.');
    lines.push('Nguyên nhân máy chậm chưa xác định.');
  }
  if (report.diagnostics) lines.push(metrics(report.diagnostics));
  return lines.join('\n');
}

async function runCheckupCommand(args) {
  const options = new Map();
  let valid = true;
  for (let i = 0; valid && i < args.length; i++) {
    const flag = args[i];
    if (options.has(flag)) { valid = false; break; }
    if (flag === '--apps') { options.set(flag, true); continue; }
    const value = args[++i];
    valid = Boolean(value && !value.startsWith('--') && (flag === '--format' && ['text', 'json'].includes(value)
      || flag === '--drive' && normalizeDrive(value) || flag === '--folder' && value.trim()));
    if (valid) options.set(flag, value);
  }
  if (!valid) {
    console.error('Cú pháp kiểm tra PC chưa hợp lệ.\n' + pcUsage);
    return 2;
  }
  const { checkupPc } = await import('./pc-checkup.mjs');
  const format = options.get('--format');
  const report = await checkupPc({ drive: normalizeDrive(options.get('--drive')), folder: options.get('--folder'), apps: options.has('--apps') });
  return emitReport(report, format, checkupText);
}

const directPcCommands = Object.freeze({
  checkup: 'node core/cli.mjs pc checkup',
  'cpu-ram': 'node core/cli.mjs pc diagnose',
  processes: 'node core/cli.mjs pc processes',
  apps: 'node core/cli.mjs pc apps',
  storage: 'node core/cli.mjs pc diagnose --drive C:',
  folder: 'node core/cli.mjs pc large-files "<thư mục>"'
});
const confirmationScope = {
  checkup: 'CPU, RAM và tiến trình',
  'cpu-ram': 'CPU và RAM',
  processes: 'bộ đếm CPU/RAM của tiến trình',
  apps: 'bản đăng ký phần mềm HKLM và HKCU'
};

async function confirmOnTerminal(intent) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) return false;
  const { createInterface } = await import('node:readline/promises');
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await terminal.question('Ollama đề xuất đọc ' + confirmationScope[intent]
      + '. Gõ "dong y" để xác nhận trong 30 giây: ', { signal: AbortSignal.timeout(30000) });
    return answer.trim() === 'dong y';
  } catch {
    return false;
  } finally {
    terminal.close();
  }
}

async function runPcAsk([request, ...args]) {
  const options = new Map();
  let valid = Boolean(request?.trim() && !request.startsWith('--')) && args.length % 2 === 0;
  for (let i = 0; valid && i < args.length; i += 2) {
    const [flag, value] = args.slice(i, i + 2);
    valid = !options.has(flag) && (flag === '--backend' && value === 'ollama'
      || flag === '--format' && ['text', 'json'].includes(value));
    if (valid) options.set(flag, value);
  }
  if (!valid) {
    console.error('Cú pháp yêu cầu PC chưa hợp lệ.\n' + pcUsage);
    return 2;
  }
  const { routePcIntent, confirmPcRoute } = await import('./pc-intent.mjs');
  const ollama = options.has('--backend');
  const format = options.get('--format');
  const propose = ollama ? async text => {
    const { createPcIntentOllama } = await import('../models/pc-intent-ollama.mjs');
    return createPcIntentOllama()(text);
  } : undefined;
  const route = await confirmPcRoute(await routePcIntent(request, { propose }), confirmOnTerminal);
  if (route.status !== 'ready') {
    const target = route.intent ?? (route.code === 'pc-drive-required' ? 'storage' : route.code === 'pc-folder-required' ? 'folder' : undefined);
    const commands = target ? [directPcCommands[target]] : ollama || route.status === 'clarify' ? Object.values(directPcCommands) : undefined;
    return emitReport({ schemaVersion: 1, kind: 'pc-checkup', ...route, ...(commands && { commands }) }, format, checkupText);
  }
  const flags = format ? ['--format', format] : [];
  switch (route.intent) {
    case 'checkup': return runCheckupCommand(flags);
    case 'processes': return runPerformanceCommand('processes', flags);
    case 'apps': return runAppsCommand(flags);
    case 'cpu-ram': return emitReport(await diagnosePc({ includeOperatingSystem: false }), format, formatDiagnostics);
    case 'storage': {
      const start = performance.now();
      const { childProcessesStarted, ...volume } = await readWindowsVolume(route.drive);
      const report = { schemaVersion: 1, kind: 'pc-storage', drive: route.drive, volume,
        status: volume.status === 'ok' ? 'completed' : 'partial',
        diagnostics: { elapsedMs: performance.now() - start, nodePeakRssBytes: process.resourceUsage().maxRSS * 1024, childProcessesStarted } };
      return emitReport(report, format, view => {
        const disk = view.volume;
        const line = view.code ? explain(view.code) : disk.status === 'ok' ? 'Ổ logic ' + view.drive
          + ' · trống ' + gib(disk.freeBytes) + ' trên ' + gib(disk.totalBytes) : explain(disk.code);
        return line + '\n' + metrics(view.diagnostics);
      });
    }
  }
  throw new TypeError('Unexpected PC intent.');
}

export async function runPcCommand([action, ...args]) {
  if (action === 'folder-usage' || action === 'startup') return runDailyCommand(action, args);
  if (action === 'checkup') return runCheckupCommand(args);
  if (action === 'ask') return runPcAsk(args);
  if (action === 'apps') return runAppsCommand(args);
  if (action === 'processes' || action === 'large-files') return runPerformanceCommand(action, args);
  const options = new Map();
  for (let i = 0; action === 'diagnose' && i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]];
    if (options.has(flag) || !(flag === '--drive' && normalizeDrive(value)
      || flag === '--format' && ['text', 'json'].includes(value))) break;
    options.set(flag, value);
  }
  if (action !== 'diagnose' || args.length !== options.size * 2) {
    console.error('Cú pháp chẩn đoán PC chưa hợp lệ. ' + pcUsage);
    return 2;
  }
  const report = await diagnosePc({ drive: normalizeDrive(options.get('--drive')) });
  console.log(options.get('--format') === 'json' ? JSON.stringify(report) : formatDiagnostics(report));
  return report.status === 'completed' ? 0 : 1;
}

export function formatDailyReport(report) {
  switch (report.kind) {
    case 'pc-folder-usage': return folderUsageText(report);
    case 'pc-startup': return startupText(report);
    case 'pc-checkup': return checkupText(report);
    case 'pc-processes': return performanceText(report);
    case 'pc-large-files': return performanceText(report);
    case 'pc-apps': return appsText(report);
  }
}
