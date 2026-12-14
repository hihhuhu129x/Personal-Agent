const states = {
  completed: 'Hoàn thành', failed: 'Lỗi', rejected: 'Bị từ chối', cancelled: 'Đã hủy',
  timeout: 'Hết thời gian', 'context-limit': 'Vượt ngân sách ngữ cảnh', 'step-limit': 'Hết lượt',
  observed: 'Có trong bằng chứng', unknown: 'Chưa xác định', verified: 'Đã kiểm trong phạm vi mẫu',
  conflict: 'Mâu thuẫn hoặc nguồn đã đổi', matched: 'Các mẫu khớp',
  ready: 'Sẵn sàng', invalid: 'Không hợp lệ', missing: 'Chưa có',
  unavailable: 'Không kết nối được', 'not-enabled': 'Chưa chọn Ollama',
  'model-missing': 'Thiếu model đã cấu hình', 'invalid-model-config': 'Model nằm ngoài danh sách local', 'unexpected-response': 'Phản hồi loopback không hợp lệ',
  unverified: 'Chưa xác minh', ok: 'Đọc được', skipped: 'Bị bỏ qua', 'too-large': 'Quá lớn', unreadable: 'Không đọc được',
  'host-report': 'Có báo cáo host đã kiểm lại', withheld: 'Giữ lại báo cáo'
};
const label = value => states[value] ?? value ?? 'Chưa xác định';
const suggestions = {
  'ollama-unavailable': 'Kiểm tra Ollama cục bộ bằng lệnh doctor --backend ollama.',
  'ollama-model-unavailable': 'Kiểm tra model đã cài bằng lệnh doctor --backend ollama.',
  'evidence-conflict': 'Chọn một bản checkout ổn định rồi chạy lại.',
  'repository-unavailable': 'Kiểm tra thư mục repo và quyền đọc.',
  'knowledge-unavailable': 'Kiểm tra kho ghi chú bằng lệnh doctor.'
};

const intentMessages = {
  'ambiguous-intent': 'Chọn một yêu cầu cụ thể về tổng quan, manifest/cấu hình hoặc điểm vào và bản đồ import.',
  'negated-request': 'Yêu cầu có phủ định. Hãy nêu một tác vụ chỉ đọc bạn muốn thực hiện.',
  'conflicting-intents': 'Yêu cầu chứa nhiều ý định. Chọn một trong ba hồ sơ summary, manifest hoặc map.',
  'unsupported-request': 'Câu yêu cầu nằm ngoài các mẫu chỉ đọc được hỗ trợ. Xem ví dụ của lệnh ask.',
  'request-too-large': 'Câu yêu cầu vượt giới hạn 1.024 byte UTF-8.'
};

export function rejectedIntent(code, asText) {
  const message = intentMessages[code];
  return asText ? `Bị từ chối [${code}]\n${message}`
    : JSON.stringify({ status: 'rejected', code, intent: null, message, trace: [] });
}

export function doctorText(result) {
  return [
    'Personal Agent ' + (result.version ?? 'không xác định được phiên bản'),
    'Node.js ' + result.node.version + ' · ' + (result.node.supported ? 'được hỗ trợ' : 'cần Node.js 22 trở lên'),
    'Cấu hình · ' + label(result.config), 'Bộ nhớ cục bộ · ' + label(result.memory),
    'Backend · ' + result.backend, 'Ollama loopback · ' + label(result.ollama)
  ].join('\n');
}

export function taskText(result, backend) {
  const { plan, report } = result;
  const lines = [
    label(result.status) + (result.code ? ' [' + result.code + ']' : ''),
    ...(result.intent ? ['Ý định đã nhận diện · ' + result.intent] : []),
    'Hồ sơ ' + plan.profile + ' · chỉ đọc · backend ' + backend,
    'Đã dùng ' + plan.steps.used + '/' + plan.steps.max + ' lượt',
    'Cần ' + plan.required.join(', ') + ' · Đã có ' + (plan.observed.join(', ') || 'chưa có')
      + ' · Còn thiếu ' + (plan.missing.join(', ') || 'không có'),
    'Báo cáo host · ' + label(report.status)
  ];
  if (result.recovery) lines.push('Phục hồi · ' + label(result.recovery.status) + ' [' + result.recovery.backendCode
    + (result.recovery.reason ? ', ' + result.recovery.reason : '') + ']');
  if (report.manifest) {
    lines.push('Manifest · ' + label(report.manifest.status),
      'Loại module khai báo · ' + label(report.manifest.moduleType),
      'Dải Node.js khai báo · ' + label(report.manifest.nodeEngine));
  }
  if (report.map) {
    const map = report.map;
    lines.push('Đường dẫn trong bằng chứng ' + map.pathsInEvidence + '/' + map.pathsDetected,
      'Import nội bộ trong bằng chứng ' + map.importsInEvidence + '/' + map.importsDetected,
      'Tệp nguồn đã quét ' + map.scan.sourcesRead + '/' + map.scan.sourceCandidates,
      'Điểm vào · ' + (map.declaredEntrypoints.map(item => item.path).join(', ') || label(map.entrypointStatus)));
    for (const edge of map.imports) lines.push('  ' + edge.from + ' → ' + edge.to);
  }
  lines.push('Kiểm chứng mẫu root và package.json · ' + label(report.verification.status),
    'Tính nhất quán toàn repository · chưa xác định.');
  if (result.warnings.length) lines.push('Giới hạn · ' + result.warnings.join(', '));
  if (result.answer) lines.push('Diễn giải backend · ' + label(result.answerVerification),
    result.answer.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, ' '));
  if (result.status !== 'completed') lines.push(suggestions[result.code] ??
    'Xem mã lỗi ở trên. Khi đã xử lý nguyên nhân, chạy lại bằng một task mới.');
  return lines.join('\n');
}
