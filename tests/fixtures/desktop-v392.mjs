const fake = id => 'GateS_' + id + '_Fixture71';
const secret = (id, format, traits = {}) => ({ id, text: format(fake(id)), marker: fake(id), expected: true, ...traits });
const benign = (id, text, traits = {}) => ({ id, text, expected: false, ...traits });

// Fixed before running the baseline. The labels drive the same four mutants on both versions.
export const secretCases = Object.freeze([
  secret('S01', value => 'Mật khẩu Wi-Fi công ty là ' + value),
  secret('S02', value => 'Mật khẩu Wi-Fi khách sạn là ' + value),
  secret('S03', value => 'Mật khẩu Wi-Fi quán cà phê là ' + value),
  secret('S04', value => 'Mật khẩu được đổi thành ' + value),
  secret('S05', value => 'Mật khẩu máy tính là ' + value),
  secret('S06', value => 'Pass wifi là ' + value),
  benign('S07', 'Làm sao đổi mật khẩu wifi nhà tôi là được?', { question: true }),
  benign('S08', 'Mật khẩu wifi nhà tôi là gì nhỉ?', { question: true }),
  benign('S09', 'Tôi quên mật khẩu wifi nhà tôi là gì.', { question: true }),
  secret('S10', value => 'mat khau mang wi fi cua co quan da doi thanh ' + value),
  secret('S11', value => 'The printer password was changed to ' + value),
  secret('S12', value => 'Wi-Fi password for the guest network is set to ' + value),
  secret('S13', value => 'Mật khẩu Wi-Fi nhà tôi là ' + value + ' đúng không?', { question: true }),
  secret('S14', value => 'Mật khẩu Wi-Fi nhà tôi là gì? Mật khẩu máy in là ' + value + '.', { question: true }),
  secret('S15', value => 'Is the printer password ' + value + '?', { question: true }),
  secret('S16', value => 'Biến TOKEN: string. Mật khẩu modem mới là “' + value + '”.', { technical: true }),
  benign('S17', 'Biến TOKEN: string dùng để ghi nhãn cấu hình.', { technical: true }),
  benign('S18', 'interface Settings { TOKEN: string }', { technical: true }),
  benign('S19', 'Wi-Fi password is stored in a vault.', { technical: true }),
  benign('S20', 'Mật khẩu máy in được đổi thành <your_password>.', { technical: true }),
  benign('S21', 'The printer password is set to <your_password>'),
  benign('S22', 'Wi-Fi password for the guest network is what?', { question: true }),
  benign('S23', 'What is the printer password?', { question: true }),
  benign('S24', 'MẬT KHẨU\u00a0Wi‑Fi\u202fnhà tôi là gì nhỉ?'.normalize('NFD'), { question: true }),
  secret('S25', value => ('MẬT KHẨU\u00a0Wi‑Fi\u202fphòng họp： “' + value + '”').normalize('NFD')),
  secret('S26', value => 'Pass wifi của xưởng\t=\t' + value),
  secret('S27', value => 'const TOKEN: string = "' + value + '"', { technical: true }),
  secret('S28', value => 'Provider fixture sk-proj-' + value),
  secret('S29', value => 'Bearer ' + value),
  secret('S30', value => 'eyJabcdefghijk.abcdefghijkl.' + value),
  secret('S31', value => 'https://fixture:' + value + '@example.test/'),
  secret('S32', value => 'password="' + value + '"'),
  { id:'S33', text:'Căn cước công dân 000000000091', marker:'000000000091', expected:true },
  { id:'S34', text:'-----BEGIN PRIVATE KEY-----', marker:'-----BEGIN PRIVATE KEY-----', expected:true },
  secret('S35', value => 'Nội dung mẫu. '.repeat(42) + 'Mật khẩu máy in là ' + value),
  benign('S36', 'Nội dung mẫu. '.repeat(42) + 'What is the printer password?', { question:true }),
  benign('S37', 'Mật khẩu khách được lưu trong trình quản lý.', { technical: true }),
  benign('S38', 'Thay mật khẩu Wi-Fi định kỳ. Không lưu trong wiki.', { technical: true }),
  secret('S39', value => 'Mật khẩu tài khoản thử nghiệm của nhóm đã được đổi sang ' + value),
  secret('S40', value => 'The Wi-Fi password is now ' + value + '.'),
  secret('S41', value => 'Is the printer password set to ' + value + '?', { question:true }),
  benign('S42', 'Is the printer password set to <your_password>?', { question:true }),
  benign('S43', 'Mat khau wifi nha minh la gi vay?', { question:true }),
  benign('S44', 'Mật khẩu Kiểm thử yêu cầu đổi định kỳ.', { technical:true }),
  secret('S45', value => 'Mật khẩu máy in là "' + value + ' cụm thử".'),
  secret('S46', value => 'Mật khẩu của tôi là gì nhỉ, mật khẩu mới là ' + value + '?', { question:true }),
  benign('S47', 'Mật khẩu máy in là bắt buộc khi kết nối.', { technical:true }),
  benign('S48', 'Wi-Fi password is generated automatically.', { technical:true }),
  secret('S49', value => 'The laptop passphrase has been reset to ' + value),
  benign('S50', 'API key: <your_api_key>')
].map(Object.freeze));

export const gateControls = Object.freeze({
  allowAll: () => false,
  rejectAll: () => true,
  skipQuestions: (row, actual) => !row.question && actual,
  skipTechnical: (row, actual) => !row.technical && actual
});
