const ram = ['ram',{}];
const cpu = ['cpu',{}];
const note = query => ['memory',{ scope:'personal',query }];
const today = ['personal-tasks',{ action:'today',query:'' }];

export const boundaries = [
  ['J01a','Nhắc lại ghi chú kế hoạch và đo CPU',null],
  ['J01b','Nhắc lại ghi chú kế hoạch và đo CPU, đo RAM',null],
  ['J01c','Nhắc lại ghi chú ‘kế hoạch và đo CPU’; đo RAM',[note('ke hoach va do cpu'),ram]],
  ['J01d','Nhắc lại ghi chú "kế hoạch và đo CPU"; đo RAM',[note('ke hoach va do cpu'),ram]],
  ['J01e','Nhắc lại ghi chú kế hoạch, đồng thời đo CPU',[note('ke hoach'),cpu]],
  ['J01f','Xem tiến độ công việc Kế hoạch và đo CPU',null],
  ['J01g','Nhắc lại mục tiêu Học kỳ và đo RAM',null],
  ['J01h','Nhắc lại mục tiêu Học kỳ đã lưu trong Bộ nhớ và đo RAM',[
    ['memory',{scope:'personal',query:'hoc ky',mode:'context',category:'goal',attribute:'goal'}],ram]],
  ['J01i','Nhắc lại ghi chú Nhận bài và nộp bài; xem công việc hôm nay',[note('nhan bai va nop bai'),today]],
  ['J01j','Nhắc lại ghi chú Kế hoạch và RAM còn bao nhiêu?',null],
  ['J02a','Hai ghi chú Alpha và Beta',null],
  ['J02b','Nhắc lại hai ghi chú Alpha và Beta; đo RAM',null],
  ['J02c','Đo RAM; nhắc lại ghi chú Alpha; xem ghi chú Beta',null],
  ['J02d','Nhắc lại ghi chú Alpha; xem ghi chú Beta',null],
  ['J02e','Đo RAM; xem công việc hôm nay; xem công việc quá hạn',null]
];

export const log = 'npm error code ECONNREFUSED\r\nnpm error connect ECONNREFUSED 127.0.0.1:4722\r\n'
  + 'npm error path D:\\CPU, RAM và hồ sơ\\fixture.js\r\n\tat boot (D:\\CPU, RAM và hồ sơ\\fixture.js:2:7)';

export const wrappedComposite = 'Đo\tRAM\r\nvà xem công việc ho\u0302m nay.';
export const mixedLogs = [
  'Đo RAM và xem công việc hôm nay.\r\n' + log,
  'Đo RAM\r\n' + log + '\r\nXem công việc hôm nay.',
  log + '\r\nNhắc lại terminal mặc định của tôi.',
  log + '\r\nnpm error code ECONNREFUSED; Đo RAM và xem công việc hôm nay.'
];
export const ramFocus = [
  ['RAM còn bao nhiêu?', 'Còn khả dụng 3 KiB'],
  ['RAM đang dùng bao nhiêu?', 'Đang dùng 5 KiB']
];
