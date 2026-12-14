import { analyzeRepository, createRepositoryScope } from '../tools/github-agent.mjs';
import { buildRepositoryMap } from '../tools/repository-map.mjs';
import { isTaskKind, runTask } from './agent.mjs';
import { createMockBackend } from '../models/mock-backend.mjs';
import { createOllamaBackend } from '../models/ollama-backend.mjs';
import { memoryUsage, runMemoryCommand } from './knowledge/cli.mjs';
import { KnowledgeError, validScope } from './knowledge/store.mjs';
import { fileURLToPath } from 'node:url';
import { doctorText, rejectedIntent, taskText } from './cli-presentation.mjs';
import { classifyTaskRequest } from './task-intent.mjs';

const usage = 'Usage: node core/cli.mjs analyze "<local-repository-path>" [--allowed-root "<directory>"]\n'
  + '       node core/cli.mjs map "<local-repository-path>" [--max-bytes <512..65536>] [--allowed-root "<directory>"]\n'
  + '       node core/cli.mjs task "<exact-local-repository-path>" [--backend mock|ollama] [--kind summary|manifest|map]'
  + ' [--memory-scope <slug> --memory-query <text>] [--format json|text]\n'
  + '       node core/cli.mjs ask "<exact-local-repository-path>" "<request>" [--backend mock|ollama] [--format text|json]\n' + memoryUsage
  + '\n       node core/cli.mjs doctor [--backend mock|ollama] [--format text|json]'
  + '\n       node core/cli.mjs pc diagnose [--drive <C:>] [--format text|json]'
  + '\n       node core/cli.mjs pc processes [--format text|json]'
  + '\n       node core/cli.mjs pc large-files "<directory>" [--format text|json]'
  + '\n       node core/cli.mjs pc folder-usage "<directory>" [--format text|json]'
  + '\n       node core/cli.mjs pc startup [--format text|json]'
  + '\n       node core/cli.mjs pc apps [--query "<name>"] [--format text|json]'
  + '\n       node core/cli.mjs pc checkup [--drive <C:>] [--folder "<directory>"] [--apps] [--format text|json]'
  + '\n       node core/cli.mjs pc ask "<Vietnamese request>" [--backend ollama] [--format text|json]'
  + '\n       node core/cli.mjs github review "<repository>" [--format text|json]'
  + '\n       node core/cli.mjs github plan "<repository>"'
  + '\n       node core/cli.mjs knowledge search "<câu hỏi>"'
  + '\n       node core/cli.mjs knowledge ask "<câu hỏi>"'
  + '\n       node core/cli.mjs backup create "<thư mục mới>" [--include-memory] [--git-bundle "<tệp bundle>"]'
  + '\n       node core/cli.mjs backup verify "<thư mục gói>"'
  + '\n       node core/cli.mjs backup restore "<thư mục gói>" "<thư mục mới>"'
  + '\n       node core/cli.mjs files backup "<absolute-local-file>"'
  + '\n       node core/cli.mjs --version'
  + '\n\nVí dụ CMD: node core\\cli.mjs task "D:\\Du An\\repo" --format text\n';
const agentRoot = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const [command, location, ...tail] = args;
const analyze = command === 'analyze';
const map = command === 'map';
const task = command === 'task';
const ask = command === 'ask';
const flags = ask ? tail.slice(1) : tail;
const options = new Map();
let invalid = flags.length % 2 !== 0;
function allowsFlag(flag, value) {
  if (task || ask) {
    return (flag === '--backend' && ['mock', 'ollama'].includes(value))
      || (flag === '--format' && ['json', 'text'].includes(value))
      || (task && ((flag === '--kind' && isTaskKind(value)) || (flag === '--memory-scope' && validScope(value))
        || (flag === '--memory-query' && value.trim() && Buffer.byteLength(value) <= 512)));
  }
  return flag === '--allowed-root' || (map && flag === '--max-bytes' && /^\d+$/.test(value));
}
for (let i = 0; i + 1 < flags.length; i += 2) {
  const [flag, value] = [flags[i], flags[i + 1]];
  if (options.has(flag) || !value || value.startsWith('--') || !allowsFlag(flag, value)) invalid = true;
  options.set(flag, value);
}

const memoryScope = options.get('--memory-scope');
const memoryQuery = options.get('--memory-query');
if (ask && (tail.length === 0 || location?.startsWith('--'))) invalid = true;
const intent = ask && location && !invalid ? classifyTaskRequest(tail[0]) : undefined;
const asText = options.get('--format') === 'text';
if (command === 'files') {
  if (location !== 'backup' || tail.length !== 1 || !tail[0] || tail[0].startsWith('--')) {
    console.error('Cú pháp: node core/cli.mjs files backup "<đường dẫn tuyệt đối>"');
    process.exitCode = 2;
  } else {
    const { previewFileBackup } = await import('./file-backup.mjs');
    console.log(JSON.stringify(await previewFileBackup(tail[0]), null, 2));
    process.exitCode = 1;
  }
} else if (command === 'pc') {
  const { runPcCommand } = await import('./pc-cli.mjs');
  process.exitCode = await runPcCommand(args.slice(1));
} else if (command === 'github' && location === 'plan') {
  const { runActionPlan } = await import('./action-plan-cli.mjs');
  process.exitCode = await runActionPlan(tail);
} else if (command === 'github') {
  const { runRepositoryReview } = await import('./repository-review-cli.mjs');
  process.exitCode = await runRepositoryReview(args.slice(1));
} else if (['doctor', 'backup', '--version'].includes(command)) {
  const { maintenance } = await import('./maintenance-cli.mjs');
  process.exitCode = await maintenance(agentRoot, args, usage);
} else if (command === 'knowledge') {
  if (!['search', 'ask'].includes(location) || tail.length !== 1) {
    console.error('Dùng knowledge search hoặc knowledge ask với đúng một câu hỏi.');
    process.exitCode = 2;
  } else {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once('SIGINT', cancel);
    try {
      const { queryKnowledge, knowledgeText } = await import('./knowledge/answer.mjs');
      const result = await queryKnowledge(tail[0], { synthesize: location === 'ask', signal: controller.signal });
      console.log(knowledgeText(result));
      process.exitCode = ['definition', 'answer', 'references', 'documented'].includes(result.status) ? 0 : 1;
    } catch {
      console.error(controller.signal.aborted ? 'Đã hủy.' : 'Câu hỏi quá dài, không hợp lệ hoặc có dấu hiệu nhạy cảm.');
      process.exitCode = controller.signal.aborted ? 130 : 2;
    } finally { process.off('SIGINT', cancel); }
  }
} else if (command === 'memory') {
  try {
    console.log(JSON.stringify(await runMemoryCommand(args.slice(1))));
  } catch (error) {
    console.error(error instanceof KnowledgeError || error instanceof TypeError ? error.message : 'Could not access local knowledge.');
    process.exitCode = error instanceof TypeError && !(error instanceof KnowledgeError) ? 2 : 1;
  }
} else if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
  console.log(usage);
} else if ((!analyze && !map && !task && !ask) || !location || invalid || Boolean(memoryScope) !== Boolean(memoryQuery)) {
  console.error('Lệnh hoặc tùy chọn chưa hợp lệ. Kiểm tra tên lệnh và đặt đường dẫn có dấu cách trong dấu ngoặc kép.\n' + usage);
  process.exitCode = 2;
} else if (intent?.code) {
  console.log(rejectedIntent(intent.code, asText));
  process.exitCode = 1;
} else {
  try {
    if (task || ask) {
      const controller = new AbortController();
      const cancel = () => controller.abort();
      process.on('SIGINT', cancel);
      try {
        const backend = options.get('--backend') === 'ollama' ? createOllamaBackend() : createMockBackend();
        const result = await runTask({
          repository: location, kind: intent?.kind ?? options.get('--kind'), backend, signal: controller.signal,
          memory: memoryScope ? { scope: memoryScope, query: memoryQuery } : undefined
        });
        if (ask) result.intent = intent.kind;
        console.log(asText ? taskText(result, options.get('--backend') ?? 'mock') : JSON.stringify(result));
        process.exitCode = result.status === 'completed' ? 0 : result.status === 'cancelled' ? 130 : 1;
      } finally {
        process.off('SIGINT', cancel);
      }
    } else {
      const allowedRoot = options.get('--allowed-root');
      const scope = allowedRoot === undefined ? undefined : await createRepositoryScope(allowedRoot);
      if (analyze) {
        console.log(JSON.stringify(await analyzeRepository(location, { scope }), null, 2));
      } else {
        const value = options.get('--max-bytes');
        const maxBytes = value === undefined ? undefined : Number(value);
        console.log(JSON.stringify(await buildRepositoryMap(location, { scope, maxBytes })));
      }
    }
  } catch (error) {
    console.error(task || ask ? 'Không thể khởi tạo hoặc ghi nhật ký task. Kiểm tra đường dẫn đã chọn và thư mục nhật ký.' :
      error.code ? 'Cannot inspect the directory (' + error.code + ').' : error.message);
    process.exitCode = error instanceof RangeError && map ? 2 : 1;
  }
}
