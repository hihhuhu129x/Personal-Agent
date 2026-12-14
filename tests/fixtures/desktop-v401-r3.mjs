const ram = ['ram', {}];
const cpu = ['cpu', {}];
const tasks = (action, query = '') => ['personal-tasks', { action, query }];
const recall = query => ['memory', { scope:'personal', query }];
const terminal = ['memory', { scope:'personal', query:'terminal', mode:'context', category:'preference', attribute:'terminal' }];
const read = (id, question, required, evidence = []) => ({ id, question, status:'completed', required, evidence });
const wait = (id, question, code, session) => ({ id, question, status:'clarify', code, session, required:[] });

// Freeze before editing the resolver. These are the cases used during implementation.
export const development = [
  read('P3.1','RAM hiện tại còn bao nhiêu và tôi có việc nào quá hạn không?',[ram,tasks('overdue')],['Còn khả dụng 3 KiB','Hồ sơ quá hạn']),
  read('P3.2','Tôi cần làm gì hôm nay, máy còn bao nhiêu RAM?',[tasks('today'),ram],['Còn khả dụng 3 KiB','Hồ sơ hôm nay']),
  read('P3.3','Máy đang dùng bao nhiêu RAM, đồng thời xem công việc hôm nay.',[ram,tasks('today')],['Đang dùng 5 KiB','Hồ sơ hôm nay']),
  read('P3.4','Nhắc tôi các việc sắp đến hạn rồi kiểm tra CPU.',[tasks('upcoming'),cpu],['Hồ sơ sắp đến hạn','502 ms']),
  read('P3.5','Hôm nay có việc nào cần làm và terminal mặc định của tôi là gì?',[tasks('today'),terminal],['Hồ sơ hôm nay','Tôi thích dùng CMD.']),
  wait('C1','Đo RAM và nhắc lại ghi chú Alpha và ghi chú Beta.','composite-memory-limit'),
  wait('C1.bare','Đo RAM; ghi chú Alpha và ghi chú Beta.','composite-memory-limit'),
  wait('C1.no-pc','Nhắc lại ghi chú Alpha và ghi chú Beta.','composite-memory-limit'),
  wait('C1.title','Nhắc lại ghi chú Alpha và ghi chú Beta và ghi chú Gamma.','composite-memory-limit'),
  wait('C1.quotes','Đo RAM; nhắc lại ghi chú "Alpha" và "Beta".','composite-memory-limit'),
  wait('C1.task','Đo RAM; xem tiến độ công việc Alpha và công việc Beta.','composite-task-limit'),
  wait('C1.filters','Đo RAM; xem công việc hôm nay và quá hạn.','composite-task-limit'),
  read('RAM.single','RAM còn bao nhiêu và RAM đang dùng bao nhiêu?',[ram],['Đang dùng 5 KiB','còn khả dụng 3 KiB']),
  read('RAM.composite','RAM còn bao nhiêu và RAM đang dùng bao nhiêu; xem công việc hôm nay.',[ram,tasks('today')],['Đang dùng 5 KiB','còn khả dụng 3 KiB','Hồ sơ hôm nay']),
  read('RAM.machine','Máy còn bao nhiêu RAM, rồi liệt kê các công việc đang thực hiện.',[ram,tasks('active')],['Còn khả dụng 3 KiB','Hồ sơ đang làm']),
  wait('J04.open','Nhắc lại ghi chú đo CPU và xem công việc hôm nay','composite-name'),
  read('J04.literal','Nhắc lại ghi chú "đo CPU"; xem công việc hôm nay',[recall('do cpu'),tasks('today')],['Nội dung ghi chú giả','Hồ sơ hôm nay']),
  read('NAME.note','Đo RAM; nhắc lại ghi chú "Alpha và ghi chú Beta".',[ram,recall('alpha va ghi chu beta')]),
  read('NAME.free','Nhắc lại ghi chú Nắng và Mưa; xem công việc hôm nay.',[recall('nang va mua'),tasks('today')]),
  read('NAME.task','Xem tiến độ công việc "Alpha và công việc Beta"; đo CPU.',[tasks('progress','Alpha và công việc Beta'),cpu]),
  wait('DENY.negation','Đừng đo RAM và xem công việc hôm nay.','composite-unresolved'),
  wait('DENY.write','Máy còn bao nhiêu RAM và hoàn thành công việc Hồ sơ hôm nay.','composite-read-write'),
  wait('DENY.unknown','Xem công việc hôm nay, đo RAM và xử lý việc đó.','composite-unresolved'),
  wait('SESSION.project','RAM hiện tại còn bao nhiêu và tôi có việc nào quá hạn không?','composite-pending','project'),
  wait('SESSION.bad','Tôi cần làm gì hôm nay, máy còn bao nhiêu RAM?','composite-pending','bad'),
  wait('SESSION.wait','Hôm nay có việc nào cần làm và terminal mặc định của tôi là gì?','composite-pending','waiting'),
  wait('LOG.mixed','Máy còn bao nhiêu RAM?\r\nnpm error code ECONNREFUSED\r\n\tat boot (D:\\CPU, RAM\\fixture.js:2:7)','composite-log'),
  read('LOG.wrapped','Máy đang dùng bao nhiêu RAM,\r\n\tđồng thời xem công việc hôm nay.',[ram,tasks('today')],['Đang dùng 5 KiB'])
];

// Held back from development runs and scored after freezing the resolver.
export const holdoutR3 = [
  read('HR01','Vui lòng cho tôi xem công việc quá hạn, RAM khả dụng bao nhiêu?',[tasks('overdue'),ram],['Còn khả dụng 3 KiB','Hồ sơ quá hạn']),
  read('HR02','Nhắc mình những việc sắp tới hạn; đo CPU.',[tasks('upcoming'),cpu],['Hồ sơ sắp đến hạn']),
  read('HR03','Mình cần làm gì hôm nay? Terminal mặc định của mình là gì?',[tasks('today'),terminal]),
  read('HR04','Bộ nhớ vật lý đang dùng bao nhiêu; cho mình xem công việc hôm nay.',[ram,tasks('today')],['Đang dùng 5 KiB']),
  read('HR05','Xem công việc hôm nay; Bộ nhớ vật lý còn bao nhiêu?', [tasks('today'),ram],['Còn khả dụng 3 KiB']),
  read('HR06','Tìm ghi chú “Phương án và báo cáo”; kiểm tra RAM.',[recall('phuong an va bao cao'),ram]),
  read('HR07','Nhắc lại ghi chú Chiều mưa và gió rồi đo RAM.',[recall('chieu mua va gio'),ram]),
  wait('HR08','Đo CPU, nhắc lại ghi chú Cam và ghi chú Quýt.','composite-memory-limit'),
  wait('HR09','Nhắc lại ghi chú Hải đăng và xem công việc sắp đến hạn.','composite-name'),
  wait('HR10','Đo RAM; tôi có việc nào đã quá hạn không và ghi nhớ thông tin này.','composite-read-write'),
  wait('HR11','Xem công việc hôm nay; RAM khả dụng bao nhiêu?','composite-pending','project'),
  wait('HR12','npm error code ENOENT\r\nnpm error path D:\\CPU, RAM và ghi chú\r\nTôi cần làm gì hôm nay?','composite-log')
];

// Added after the first candidate probe exposed a truncated object head.
export const truncatedScope = [
  wait('C1.truncated-note','Đo RAM và nhắc lại ghi chú Alpha và ghi chú.','composite-memory-limit'),
  wait('C1.truncated-task','Đo RAM và xem tiến độ công việc Alpha và công việc.','composite-task-limit'),
  wait('C1.missing-name','Đo RAM và ghi chú.','composite-unresolved'),
  wait('C1.negative-task','Đo RAM và đừng xem việc nào quá hạn.','composite-unresolved')
];
