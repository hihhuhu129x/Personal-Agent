// Gate T expectations fixed before implementing the task store.
export const rubric = Object.freeze({
  T01: 'draft and no task snapshot', T02: 'discard and unchanged snapshot bytes',
  T03: 'explicit save, receipt and read back the same ID/revision', T04: 'persistence across Agent restarts',
  T05: 'edit with stable ID and newer revision', T06: 'stale revision preserves snapshot bytes',
  T07: 'explicit status and checklist edits', T08: 'calendar dates under fixed local clock',
  T09: 'duplicate titles require a selection', T10: 'explicit goal lookup produces a draft',
  T11: 'untrusted data, blocked credentials and isolated scope', T12: 'no approval or execution capability',
  T13: 'zero task reads on unrelated turns', T14: 'concurrency, cancellation and snapshot integrity',
  T15: 'private markers absent from model payload', T16: 'field, frame, response and snapshot limits',
  T17: 'no stale draft after discard, tab or task change', T18: 'one active draft type',
  T19: 'independent memory and task snapshots and locks', T20: 'task snapshot excluded from backup and source ZIP'
});

export const negativeControls = Object.freeze({
  'write-on-draft':'T01', 'choose-first':'T09', 'skip-revision':'T06', 'always-overdue':'T08',
  'auto-complete':'T07', 'always-read':'T13', 'model-leak':'T15', 'restore-stale-draft':'T17', 'skip-json-cap':'T16'
});

export const taskRecord = Object.freeze({ title:'Ôn môn lưu trữ', description:'Đọc chương mục lục.',
  status:'pending', priority:'normal', dueDate:'2026-12-12',
  checklist:Object.freeze([Object.freeze({ text:'Đọc chương 1', done:false })]) });

export const taskQuestions = Object.freeze({
  create:'Tạo công việc ôn môn lưu trữ trước ngày 12/12/2026.',
  today:'Hôm nay tôi có công việc gì?', upcoming:'Công việc nào sắp đến hạn?',
  overdue:'Công việc nào đã quá hạn?', active:'Tôi đang làm những việc gì?',
  progress:'Tiến độ công việc ôn môn lưu trữ thế nào?',
  complete:'Đánh dấu công việc ôn môn lưu trữ đã hoàn thành.',
  goal:'Tạo công việc dựa trên mục tiêu Personal Agent đã lưu.',
  unrelated:Object.freeze(['Kiểm tra RAM', 'Đo CPU', 'Đo ổ D', 'Dự án đã build xong chưa?',
    'Giải thích ECONNREFUSED', 'Terminal mặc định của tôi là gì?', 'Bỏ nhiệm vụ'])
});
