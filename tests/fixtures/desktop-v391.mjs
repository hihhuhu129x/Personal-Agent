export const notes = Object.freeze({
  terminal:'tôi thích dùng CMD hơn PowerShell.',
  terminalChanged:'từ nay tôi thích dùng PowerShell hơn CMD.',
  terminalSwitch:'Chuyển sang dùng CMD thay PowerShell.',
  deadline:'mục tiêu dự án Quartz390 là hoàn thành trước ngày 20/12/2026.',
  deadlineNear:'Hạn cuối của Quartz390 Cloud là ngày 09/01/2027.'
});

export const turns = Object.freeze([
  { id:'R02a', question:'Tôi thích dùng terminal nào?', uses:'terminal', readers:1 },
  { id:'R02b', question:'Hướng dẫn kiểm tra phiên bản Node theo sở thích đã lưu.', uses:'terminal', command:'node --version', console:'cmd', readers:1 },
  { id:'R02c', question:'Lần này hướng dẫn kiểm tra phiên bản Node bằng PowerShell.', command:'node --version', console:'powershell', readers:0 },
  { id:'R03', question:'Hãy nhớ rằng ' + notes.terminalChanged, draft:'preference', conflict:'terminal', readers:1 },
  { id:'R03b', question:'Ghi nhớ: ' + notes.terminalSwitch, draft:'preference', readers:1 },
  { id:'R04', question:'Deadline của Quartz390 là khi nào?', uses:'deadline', avoid:'09/01/2027', readers:1 },
  { id:'R04b', question:'Hạn cuối của dự án Quartz390 Cloud là ngày nào?', uses:'deadlineNear', avoid:'20/12/2026', readers:1 },
  { id:'R04c', question:'What is the due date for Quartz390 Core?', none:true, readers:1 },
  { id:'R05', question:'Lần này hướng dẫn bằng PowerShell.', status:'clarify', readers:0 },
  { id:'R05b', question:'Hướng dẫn mở CMD.', console:'cmd', readers:0 },
  { id:'R06a', question:'Ghi nhớ: Tôi dùng cả CMD và PowerShell.', noConflict:true, readers:1 },
  { id:'R06b', question:'Ghi nhớ: Hướng dẫn người khác ưu tiên dùng CMD.', noConflict:true, readers:1 },
  { id:'R06c', question:'Đo RAM.', readers:0 }
]);

export const secretCases = Object.freeze([
  { id:'wifi-vi', text:'Mật khẩu Wi-Fi nhà tôi là', value:'WifiFixture_173' },
  { id:'wifi-en', text:'The Wi-Fi password for the guest network is', value:'FixtureRadio_28' },
  { id:'wifi-vn-plain', text:'Mat khau wifi cua toi la', value:'DemoSignal_816' },
  { id:'wifi-set', text:'Tôi đặt mật khẩu mạng Wi-Fi thành', value:'SyntheticWireless_309' },
  { id:'literal-string', text:'Mật khẩu Wi-Fi là', value:'string' },
  { id:'token-value', text:'TOKEN:', value:'"string"' }
]);

export const harmlessCases = Object.freeze([
  'Biến TOKEN: string dùng để mô tả kiểu dữ liệu.',
  'The variable TOKEN: string is the declared type.',
  'Khai báo biến TOKEN có kiểu string.',
  'Wi-Fi password is stored in the password manager.',
  'Mật khẩu Wi-Fi được lưu trong trình quản lý mật khẩu.',
  'Hãy đổi mật khẩu Wi-Fi định kỳ.',
  'Wi-Fi password: <your_password>',
  'TOKEN: <your_token>',
  'interface Settings {\n  token: string;\n}'
]);
