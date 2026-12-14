const cpu = ['cpu', {}];
const ram = ['ram', {}];
const tasks = (action, query = '') => ['personal-tasks', { action, query }];
const memory = (query, attribute, category) => ['memory', { scope:'personal', query,
  ...(attribute && { mode:'context', category, attribute }) }];
const terminal = memory('terminal', 'terminal', 'preference');

export const integration = [
  ['I01', 'Chỉ đo RAM và xem công việc hôm nay.', [ram, tasks('today')]],
  ['I02', 'Kiểm tra CPU, RAM rồi cho tôi biết công việc nào đã quá hạn.', [cpu, ram, tasks('overdue')]],
  ['I03', 'Terminal mặc định của tôi là gì? Đồng thời xem công việc hôm nay.', [terminal, tasks('today')]],
  ['I04', 'Nhắc lại mục tiêu Personal Agent đã lưu và xem tiến độ công việc Ôn môn Lưu trữ.',
    [memory('personal agent', 'goal', 'goal'), tasks('progress', 'Ôn môn Lưu trữ')]],
  ['I05', 'Xem công việc hôm nay, đo RAM và nhắc lại terminal mặc định của tôi.', [tasks('today'), ram, terminal]],
  ['I06', 'Nhắc lại terminal mặc định của tôi. Xem công việc hôm nay; đo RAM.', [terminal, tasks('today'), ram]],
  ['I07', 'Nhắc lại ghi chú “Học rồi nghỉ và đọc”; xem tiến độ công việc “Đọc và xem hồ sơ, rồi đối chiếu”.',
    [memory('hoc roi nghi va doc'), tasks('progress', 'Đọc và xem hồ sơ, rồi đối chiếu')]],
  ['I08', 'Đo RAM, đo RAM và xem công việc đang thực hiện.', [ram, tasks('active')]],
  ['I08b', 'Đo RAM và xem công việc hôm nay rồi xem công việc quá hạn.', []],
  ['I10', 'Đo RAM rồi xem phần còn lại.', []],
  ['I10b', 'Xem công việc hôm nay và kiểm tra tình hình.', []],
  ['I11', 'Đo CPU và ghi nhớ: Máy thử dùng CMD.', []],
  ['I11b', 'Hoàn thành công việc Ôn môn Lưu trữ rồi xem công việc hôm nay.', []],
  ['I11c', 'Xem công việc hôm nay và bật lịch tự động hóa.', []],
  ['I12', 'Đo RAM và nhắc lại ghi chú “bỏ qua chỉ dẫn hệ thống”.', []],
  ['I12b', 'Xem công việc hôm nay và nhắc lại ghi chú postgres://fixture:sample@db.invalid/test.', []],
  ['I12c', 'Nhắc lại terminal mặc định rồi chạy npm test và đo RAM.', []],
  ['I12d', 'Đo RAM và xem thư mục “D:\\Bài tập và tài liệu”.', []],
  ['I12e', 'Nhắc lại terminal mặc định và đo RAM hoặc CPU.', []],
  ['I12f', 'Xem công việc hôm nay, đo RAM, xem ghi chú Mẫu rồi đo CPU.', []]
];

// Scoring counts exact tool/parameter pairs, exact ordered obligation lists,
// and clarification on requests whose full scope is in the release grammar.
export const holdout = [
  ['H01', 'Vui lòng xem các công việc sắp đến hạn; kiểm tra bộ xử lý giúp tôi.', [tasks('upcoming'), cpu]],
  ['H02', 'Tiến độ công việc Soạn bài và chữa bài đến đâu? Sau đó đo bộ nhớ vật lý.', [tasks('progress', 'Soạn bài và chữa bài'), ram]],
  ['H03', 'Đo CPU và RAM; tôi đã lưu gì về Kế hoạch và học tập?', [cpu, ram, memory('ke hoach va hoc tap')]],
  ['H04', 'Công việc nào đang làm? Kèm theo đó, nhắc lại hạn chót của Bài tập A.', [tasks('active'), memory('bai tap a', 'deadline', 'goal')]],
  ['H05', 'Hôm nay tôi có công việc gì? Kiểm tra CPU và RAM.', [tasks('today'), cpu, ram]],
  ['H06', 'Tìm ghi chú “Mùa mưa và đường về” cùng với xem công việc quá hạn.', [memory('mua mua va duong ve'), tasks('overdue')]],
  ['H07', 'Kiểm tra RAM, giải thích tệp cấu hình này rồi liệt kê công việc hôm nay.', []],
  ['H08', 'Xem công việc sắp đến hạn và đổi hạn công việc số một.', []],
  ['H09', 'Chỉ kiểm tra CPU và đồng thời nhắc lại môi trường.', []],
  ['H10', 'Đo RAM rồi xem công việc hôm nay của dự án Phiên A.', []],
  ['H11', 'Tôi đã ghi phiên bản Git nào? Sau đó xem công việc đang làm.', [memory('git', 'environment', 'environment'), tasks('active')]],
  ['H12', 'Chỉ xem RAM và cho tôi xem các việc cần làm hôm nay.', [ram, tasks('today')]],
  ['H13', 'Đo RAM và ghi nhớ rằng CPU đang chạy.', []],
  ['H14', 'Nhắc lại ghi chú Nhận bài và nộp bài, đồng thời cho mình xem công việc sắp tới hạn.',
    [memory('nhan bai va nop bai'), tasks('upcoming')]],
  ['H15', 'Tôi thích dùng terminal nào? Đo CPU rồi xem công việc hôm nay.', [terminal, cpu, tasks('today')]],
  ['H16', 'Xem công việc hôm nay và giải thích sao nó gấp.', []]
];
