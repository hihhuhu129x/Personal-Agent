import { BackupError, createBackup, restoreBackup, verifyBackup } from './local-backup.mjs';
import { checkAgent, readAgentVersion } from './doctor.mjs';
import { doctorText } from './cli-presentation.mjs';

async function doctor(root, args) {
  const options = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const [flag, value] = args.slice(index, index + 2);
    const choices = flag === '--backend' ? ['mock', 'ollama'] : flag === '--format' ? ['text', 'json'] : [];
    if (!choices.includes(value) || options.has(flag)) throw new TypeError('Chọn backend mock hoặc ollama và định dạng text hoặc json.');
    options.set(flag, value);
  }
  const result = await checkAgent(root, options.get('--backend') ?? 'mock');
  console.log(options.get('--format') === 'json' ? JSON.stringify(result) : doctorText(result));
  return result.config === 'ready' && result.node.supported && result.memory !== 'invalid'
    && ['ready', 'not-enabled'].includes(result.ollama) ? 0 : 1;
}

async function backup(root, [action, directory, ...args]) {
  if (!directory || directory.startsWith('--')) throw new TypeError('Cần chỉ định thư mục gói hoặc thư mục đích.');
  if (action === 'verify' && args.length === 0) return verifyBackup(directory);
  if (action === 'restore' && args.length === 1 && !args[0].startsWith('--')) {
    return restoreBackup({ root, directory, destination: args[0] });
  }
  if (action === 'create') {
    let includeMemory = false;
    let gitBundle;
    for (let index = 0; index < args.length; index++) {
      const flag = args[index];
      if (flag === '--include-memory' && !includeMemory) includeMemory = true;
      else if (flag === '--git-bundle' && !gitBundle && args[index + 1] && !args[index + 1].startsWith('--')) {
        gitBundle = args[++index];
      } else throw new TypeError('Tùy chọn sao lưu không hợp lệ hoặc bị lặp.');
    }
    return createBackup({ root, destination: directory, includeMemory, gitBundle });
  }
  throw new TypeError('Chọn backup create, verify hoặc restore và nhập đúng số đường dẫn.');
}

export async function maintenance(root, [command, ...args], usage) {
  try {
    if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
      console.log(usage);
      return 0;
    }
    if (command === 'doctor') return await doctor(root, args);
    if (command === '--version') {
      if (args.length) throw new TypeError('Lệnh --version không nhận tùy chọn.');
      console.log(await readAgentVersion(root));
    } else {
      const result = await backup(root, args);
      console.log(JSON.stringify(result));
      if (result.omittedEntries > 0) return 3;
    }
    return 0;
  } catch (error) {
    if (error instanceof TypeError) {
      console.error(error.message + '\n' + usage);
      return 2;
    }
    console.error(error instanceof BackupError ? error.message :
      'Không thể hoàn tất thao tác. Kiểm tra cấu hình, quyền đọc và thư mục đích.');
    return 1;
  }
}
