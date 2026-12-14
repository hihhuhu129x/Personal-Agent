import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { applyFileThreshold, compositeGoal, coverage, directoryEvidence, documentLookupQuery, measured, obligation, validObligations } from './desktop-obligations.mjs';
import { promisify } from 'node:util';
import { exactKeys, isRecord } from './tool-contract.mjs';
import { checkoutContinuation, planPersonalRequest, validPlanWait, windowsTriagePlan } from './desktop-plan.mjs';
import { checkedDiagnosticProposal, diagnoseProject, diagnosticReasoningInput, diagnosticQuestion, fixedDefinition,
  projectInput, technicalError, technicalEvidence, unrecordedProjectUpdates } from './problem-diagnosis.mjs';
import { askDeadlineMs, compactTask, desktopTaskEnabled, newTask, recoverTask, sessionMs, taskEnvelope, taskFact, unboundRepository,
  turnBudget } from './desktop-task-state.mjs';
import { interruptible } from './agent.mjs';
import { desktopInstructionRisk, normalizePcQuestion } from './pc-intent.mjs';
import { sensitiveKnowledge } from './knowledge/sensitive.mjs';
import { probeOllama, readAgentVersion } from './doctor.mjs';
import { readWindowsDriveType, readWindowsVolume } from './windows-volume.mjs';
import { missingGithubProject, routeGithubReview, validFollowUp } from './desktop-conversation.mjs';
import { activeDesktopContext, contextChange, desktopMetric, validDesktopContext } from './desktop-context.mjs';
import { contextForDecision, resolveDesktopIntent } from './desktop-intent.mjs';
import { isDesktopLog, resolveCompositeRequest } from './desktop-composite.mjs';
import { explicitWindowsPath } from './desktop-path.mjs';
import { formatDailyReport, formatDiagnostics, formatFileSize, pcMessage } from './pc-cli.mjs';
import { desktopOllama, intentMinimumMs, knowledgeMinimumMs, modelNotice } from '../models/local-model-profile.mjs';
import { taskDraftDisplay, validTaskDraftRecord } from './personal-task-intent.mjs';

const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
const root = fileURLToPath(new URL('../', import.meta.url));
const invoke = promisify(execFile);
const format = ['--format', 'json'];
const { reasoningTimeoutMs, reasoningMinimumMs } = desktopOllama;
const operations = new Map([
  ['ask', ['question', null]],
  ['checkup', [null, ['pc', 'checkup']]],
  ['diagnose', [null, ['pc', 'diagnose']]],
  ['processes', [null, ['pc', 'processes']]],
  ['apps', [null, ['pc', 'apps']]],
  ['volume', ['drive', null]],
  ['large-files', ['path', ['pc', 'large-files']]],
  ['folder-usage', ['path', ['pc', 'folder-usage']]],
  ['startup', [null, ['pc', 'startup']]],
  ['repository-review', ['path', ['github', 'review']]],
  ['repository-plan', ['path', ['github', 'plan']]],
  ['file-backup', ['path', ['files', 'backup']]],
  ['status', [null, null]]
]);

function localPath(value) {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cf}]/u.test(value)) return false;
  if (value.split(/[\\/]/u).some(part => part === '.' || part === '..')) return false;
  if (process.platform !== 'win32') return value.startsWith('/') && !value.startsWith('//');
  return explicitWindowsPath(value);
}

function validRequest(request) {
  if (!isRecord(request) || request.version !== 1 || !operations.has(request.operation)) return false;
  const [field] = operations.get(request.operation);
  const keys = field ? ['version', 'operation', field] : ['version', 'operation'];
  if (field === 'question') {
    if (Object.hasOwn(request, 'session')) {
      if ('followUp' in request || 'context' in request || !validSession(request.session)) return false;
      keys.push('session');
    }
    if (Object.hasOwn(request, 'localModel')) {
      if (request.localModel !== true) return false;
      keys.push('localModel');
    }
    if (Object.hasOwn(request, 'followUp')) {
      if (!validFollowUp(request.followUp) && !validPlanWait(request.followUp)) return false;
      keys.push('followUp');
    }
    if (Object.hasOwn(request, 'context')) {
      if (!validDesktopContext(request.context)) return false;
      keys.push('context');
    }
  }
  if (request.operation === 'large-files' && Object.hasOwn(request, 'thresholdBytes')) {
    if (!Number.isSafeInteger(request.thresholdBytes) || request.thresholdBytes < 0
      || request.thresholdBytes >= Number.MAX_SAFE_INTEGER) return false;
    keys.push('thresholdBytes');
  }
  if (!exactKeys(request, keys)) return false;
  if (field === 'drive') return typeof request.drive === 'string' && /^[A-Z]:$/u.test(request.drive);
  if (field === 'path') return localPath(request.path) && Buffer.byteLength(request.path) <= 1024;
  return field !== 'question' || (typeof request.question === 'string' && !!request.question.trim()
    && !request.question.startsWith('--') && !/[\p{Cc}\p{Cf}]/u.test(request.question.replace(/[\r\n\t]/gu, '')));
}

const response = (status, code) => ({ version: 1, status, ...(code && { code }) });
function recoverSessionTask(session, now) {
  return session?.task?.data?.expires === session?.expiresAt && session?.task
    ? recoverTask(session.task, now, session.context, session.followUp) : null;
}

function askInputRejection(request) {
  const { question, session } = request;
  const size = Buffer.byteLength(question);
  if (size <= 512) return null;
  const log = isDesktopLog(question);
  const maximum = log ? 3000 : 512;
  if (size <= maximum) return null;
  const now = Date.now();
  if (session && (session.expiresAt <= now || session.expiresAt > now + sessionMs || session.task && !recoverSessionTask(session, now)))
    return response('rejected', 'invalid-request');
  return { ...response('rejected', 'ask-input-limit'), result: { limit: log ? 'log' : 'question', bytes: maximum },
    display: log ? 'Log vượt 3000 byte UTF-8. Hãy chia nhỏ và gửi dòng lỗi đầu tiên cùng phần liên quan.'
      : 'Câu hỏi vượt 512 byte UTF-8. Hãy tách thành các câu ngắn rồi gửi lại.' };
}
const memoryOperations = new Set(['memory-list', 'memory-show', 'memory-save', 'memory-delete']);
const taskOperations = new Set(['task-list', 'task-show', 'task-save']);
const windowsAssessment = {
  'ram-low': 'Mẫu RAM khả dụng ở mốc ưu tiên 10% hoặc thấp hơn. Hãy theo dõi cùng tải tiến trình nếu máy vẫn chậm.',
  'ram-available': 'Mẫu RAM khả dụng trên mốc ưu tiên 10%. Hãy đo lại trong lúc máy chậm để kiểm tra áp lực RAM.',
  'cpu-busy': 'CPU đạt mốc ưu tiên 85% trong mẫu ngắn. Hãy đối chiếu tiến trình nếu tình trạng lặp lại.',
  'cpu-sampled': 'Mẫu CPU dưới mốc ưu tiên 85%. Mẫu ngắn có thể bỏ qua đợt tải cao xảy ra lúc khác.'
};
const ambiguousConfirmation = /^(?:dong y|xac nhan|ok(?:ay)?|yes|sure|confirm|do (?:di|lai(?: di| nhe)?)|do it|measure again)$/u;
const triageGoal = windowsTriagePlan().goal;
const verificationSteps = ['ram', 'cpu'].map(tool => obligation(tool, {sample:'verification'}).id);
const processStep = obligation('processes').id;

async function runCore(operation, command, selectedPath, signal) {
  const preview = operation === 'repository-plan' || operation === 'file-backup';
  if (process.platform === 'win32' && ['repository-review', 'repository-plan'].includes(operation)) {
    const drive = selectedPath.slice(0, 2).toUpperCase();
    const volume = await readWindowsDriveType(drive, { signal });
    if (volume.status !== 'ok') return response(preview ? 'blocked' : 'rejected', 'local-volume-required');
  }
  const args = [cli, ...command, ...(selectedPath ? [selectedPath] : []), ...(preview ? [] : format)];
  let stdout;
  try {
    ({ stdout } = await invoke(process.execPath, args, {
      cwd: root, windowsHide: true, shell: false, timeout: 12500, maxBuffer: 48 * 1024, encoding: 'buffer', signal
    }));
  } catch (error) {
    if (error.killed) return response(preview ? 'blocked' : 'failed', 'core-timeout');
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return response(preview ? 'blocked' : 'failed', 'output-limit');
    if (error.code !== 1 || !error.stdout?.length) return response(preview ? 'blocked' : 'failed', 'core-unavailable');
    stdout = error.stdout;
  }
  const result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(stdout));
  if (!isRecord(result)) return response(preview ? 'blocked' : 'failed', 'invalid-core-response');
  if (preview) {
    const observed = result.preview ?? result;
    if (observed.execution !== 'closed' || observed.status !== 'blocked') return response('blocked', 'invalid-preview');
    return { ...response('blocked', result.code), result };
  }
  if (!['completed', 'partial', 'rejected', 'clarify', 'unavailable', 'failed'].includes(result.status)) {
    return response('failed', 'invalid-core-response');
  }
  return { ...response(result.status, result.code), result };
}

function withDisplay(reply, display, followUp) {
  if (!display) return reply;
  const report = { ...reply, display, ...(followUp && { followUp }) };
  if (Buffer.byteLength(JSON.stringify(report)) < 60 * 1024) return report;
  delete report.result;
  return report;
}

const pcCommands = {
  checkup: ['pc', 'checkup'],
  'cpu-ram': ['pc', 'ask', 'Kiểm tra CPU và RAM'],
  processes: ['pc', 'processes'],
  apps: ['pc', 'apps'],
  startup: ['pc', 'startup'],
  'folder-usage': ['pc', 'folder-usage'],
  'large-files': ['pc', 'large-files'],
  'repository-review': ['github', 'review']
};

function storageDisplay(result, goalBytes) {
  const { drive, volume } = result;
  if (volume.status !== 'ok') return 'Ổ ' + drive + ' · ' + pcMessage(volume.code) + '.';
  let display = 'Ổ ' + drive + ' còn trống ' + formatFileSize(volume.freeBytes) + ' trên tổng '
    + formatFileSize(volume.totalBytes) + ' theo số liệu Windows.';
  if (goalBytes) display += '\nMục tiêu bạn nêu là ' + formatFileSize(goalBytes)
    + ' (' + goalBytes.toLocaleString('vi-VN') + ' byte). '
    + 'Hãy gửi đường dẫn thư mục cần xem để tìm các tệp lớn.';
  return display;
}

async function processMemory(name, signal) {
  const { measureWindowsProcesses } = await import('./windows-processes.mjs');
  const result = await measureWindowsProcesses({ processName: name, signal });
  if (result.code) return withDisplay({ ...response(result.status, result.code), result },
    'Chưa đo được RAM của ' + name + '. ' + pcMessage(result.code) + '.');
  const display = result.matched ? 'Windows ghi nhận ' + result.matched + ' tiến trình ' + name
    + '. Tổng RAM resident riêng tại thời điểm đo là ' + formatFileSize(result.privateBytes)
    + '. Tổng working set là ' + formatFileSize(result.workingSetBytes) + ', có thể tính trùng trang dùng chung.'
    : 'Chưa tìm thấy tiến trình ' + name + ' trong mẫu Windows. Nếu ứng dụng đang mở, hãy đối chiếu tên tiến trình trong Task Manager.';
  return withDisplay({ ...response(result.status), result }, display + ' Đã quan sát ' + result.observed + ' tiến trình.'
    + (result.limitations.length ? '\n' + result.limitations.map(pcMessage).join('. ') + '.' : ''));
}

function progress(phase) {
  if (process.argv[2] === '--progress') console.log(JSON.stringify({ version: 1, status: 'progress', result: { phase } }));
}

function validSession(s) {
  if (!isRecord(s) || !exactKeys(s, ['phase','source','expiresAt', ...['followUp','context','task'].filter(k => k in s)])
    || !Number.isSafeInteger(s.expiresAt) || s.expiresAt <= 0 || Buffer.byteLength(JSON.stringify(s)) > 2600) return false;
  if (s.phase === 'cancelled') return s.source === 'winforms' && !s.context && !s.followUp && !s.task;
  if (s.phase === 'task-limit') return s.source === 'host' && exactKeys(s, ['phase','source','expiresAt']);
  return s.source === 'host' && ['waiting','completed','partial','unavailable','failed'].includes(s.phase)
    && (!s.task || isRecord(s.task))
    && (s.phase === 'waiting' ? validFollowUp(s.followUp) || validPlanWait(s.followUp) || !!s.task
      : !s.followUp && !!(s.context || s.task))
    && (!('context' in s) || validDesktopContext(s.context));
}

export async function conversation(request, adapters = {}) {
  const milliseconds = Math.min(adapters.deadlineMs ?? askDeadlineMs, askDeadlineMs);
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new DOMException('Request deadline', 'TimeoutError')), milliseconds);
  const turn = { domain:'unknown', goal:'clarification', reason:'unresolved', lifecycle:'clarify' };
  try {
    const reply = await runConversation(request, adapters, deadline.signal, performance.now() + milliseconds, turn);
    if (reply.code === 'invalid-request') return reply;
    const result = { ...reply, decisionTrace:decisionTrace(turn, reply) };
    if (Buffer.byteLength(JSON.stringify(result)) <= 60 * 1024) return result;
    const limited = { ...response('partial','output-limit'), ...(reply.session && { session:reply.session }),
      display:'Chi tiết vượt giới hạn đầu ra. Hãy chọn phần cần xem lại.' };
    return { ...limited, decisionTrace:decisionTrace(turn, limited) };
  } finally { clearTimeout(timer); }
}

const stopCodes = new Set(['task-state-limit','task-timeout','read-budget','step-budget','model-budget','tool-limit',
  'task-cancelled','checkout-reselection-required','output-limit','invalid-request','composite-pending','unsupported-composite']);

function decisionTrace({ domain, goal, reason, lifecycle, budget }, reply) {
  const blocked = ['rejected','blocked'].includes(reply.status);
  const approvedStep = reply.reviewHandoff || ['model','gpu-read'].includes(reply.followUp?.wait);
  const checked = reply.status === 'completed' || reply.result?.obligations?.some(item => ['completed','partial'].includes(item.status));
  return { goal, domain, routingReason:reason, lifecycle,
    scopeStatus:blocked ? 'blocked' : reply.reviewHandoff ? 'url-validated' : reply.status === 'clarify' ? 'needs-scope'
      : budget?.reads ? 'selected' : 'unresolved',
    readStatus:blocked ? 'blocked' : !budget?.reads ? reply.status === 'clarify' ? 'not-checked' : 'not-run'
      : checked ? 'checked' : 'attempted',
    approvalStatus:approvedStep ? 'user-action-required' : 'none',
    readerCount:budget?.reads ?? 0, modelCalls:budget?.models ?? 0,
    stopReason:stopCodes.has(reply.code) ? reply.code : stopCodes.has(budget?.reason) ? budget.reason
      : blocked ? 'blocked' : reply.status === 'clarify' ? approvedStep ? 'user-action-required' : 'scope-required'
      : ['failed','unavailable','cancelled'].includes(reply.status) ? reply.status : null };
}

function describeDecision(turn, decision) {
  const { intent, reason, route, plan, obligations } = decision;
  const domain = route?.goal || route?.followUp?.wait === 'repository' || intent === 'repository-review' || reason === 'project-error-evidence'
    ? 'repository' : plan?.personalTask ? 'personal-tasks' : plan?.resume || plan?.followUp?.wait === 'previous'
    ? 'memory' : intent === 'log' || intent === 'knowledge' ? 'knowledge'
    : intent === 'composite' ? 'composite' : obligations?.length || reason?.includes('measurement') || reason?.startsWith('pc-')
      ? 'pc' : 'unknown';
  Object.assign(turn, { domain, goal:route?.goal ?? intent, reason:reason ?? 'deterministic' });
}

async function checkoutIdentity(directory, signal) {
  const { createRepositoryScope, readRepositoryCommit, repositoryIdentity } = await import('../tools/github-agent.mjs');
  try {
    if (process.platform === 'win32' && (await readWindowsDriveType(directory.slice(0, 2).toUpperCase(), { signal })).status !== 'ok') return;
    const [root, git] = await Promise.all([createRepositoryScope(directory), createRepositoryScope(path.join(directory, '.git'))]);
    const [checkout, refStore, commit] = await Promise.all([repositoryIdentity(root, signal),
      repositoryIdentity(git, signal), readRepositoryCommit(directory, signal)]);
    if (commit) return { commit, identity:createHash('sha256').update(JSON.stringify([checkout, refStore, commit])).digest('hex') };
  } catch { signal.throwIfAborted(); }
}

async function runConversation({ question, localModel, followUp, context, session }, adapters, deadline, expires, turn) {
  const now = adapters.now ?? Date.now;
  const signal = adapters.signal ? AbortSignal.any([deadline, adapters.signal]) : deadline;
  const sessionActive = session && validSession(session) && session.expiresAt > now() && session.expiresAt <= now() + sessionMs;
  let task = sessionActive && session.task ? recoverSessionTask(session, now()) : null;
  const priorTaskId = task?.id;
  const change = contextChange(question);
  const edit = ['drive','narrow-files'].includes(change?.kind)
    || change?.kind === 'threshold' && Number.isSafeInteger(change.thresholdBytes);
  if ((edit || desktopTaskEnabled || adapters.structured) && (context || session?.context) && !task
    || edit && session?.task && !task)
    return withDisplay(response('rejected','invalid-session-context'), 'Hãy nêu lại phạm vi đo. Phiên thiếu chữ ký hợp lệ hoặc đã hết hạn.');
  const invalidTask = session?.task && !task;
  const verifiedSession = sessionActive && !invalidTask ? session : undefined;
  let notice = session && session.phase !== 'cancelled' && (!sessionActive || invalidTask)
    ? 'Ngữ cảnh đã hết hạn hoặc thiếu bằng chứng phiên. Hãy xác nhận lại phạm vi.' : '';
  if (session) {
    context = sessionActive && !invalidTask ? session.context : undefined;
    followUp = sessionActive && !invalidTask ? session.followUp : undefined;
  }
  const normalized = normalizePcQuestion(question);
  if (/^(?:thoi|huy nhiem vu|bo nhiem vu|cancel task)$/u.test(normalized)) {
    Object.assign(turn, { reason:'user-cancel', lifecycle:'cancel' });
    return withDisplay(response('cancelled'), 'Đã bỏ nhiệm vụ trong phiên.');
  }
  if (/^(?:bat dau|mo) nhiem vu moi$/u.test(normalized)) {
    Object.assign(turn, { reason:'user-reset', lifecycle:'reset' });
    return withDisplay(response('clarify'), 'Đã bắt đầu nhiệm vụ mới. Hãy nhập mục tiêu và phạm vi.');
  }
  if (sessionActive && session.phase === 'task-limit') return {
    ...response('clarify', 'task-state-limit'), session,
    display:'Phiên trước đã dừng vì giới hạn dữ kiện. Hãy dùng “Bắt đầu nhiệm vụ mới” để xác nhận phạm vi mới.'
  };

  if (task?.goal === compositeGoal && (ambiguousConfirmation.test(normalized)
    || /^(?:lam lai|tiep tuc|so do nay|mau vua roi|du lieu vua do)(?: di| nhe)?$/u.test(normalized))) return withDisplay(
    { ...response('clarify','composite-follow-up'), session },
    'Bạn muốn thực hiện lại phần nào? Hãy nêu phép đo, tên ghi chú hoặc phạm vi Công việc.');
  const composite = resolveCompositeRequest(question);
  if (composite && (!composite.plan && (followUp || verifiedSession?.phase === 'waiting' || task?.mode === 'project')
    || session && !verifiedSession)) {
    Object.assign(turn, { domain:'composite', goal:'composite', reason:'composite-pending' });
    return withDisplay({ ...response('clarify','composite-pending'), ...(verifiedSession && { session:verifiedSession }) },
      'Hãy xác định mục tiêu mới trước. Bạn có thể nhập “Bắt đầu nhiệm vụ mới” rồi gửi lại yêu cầu chỉ đọc.');
  }
  if (composite && !composite.plan) {
    Object.assign(turn, { domain:'composite', goal:'composite', reason:composite.code ?? 'composite-scope' });
    return withDisplay({ ...response(composite.status,composite.code), ...(verifiedSession && { session:verifiedSession }),
      ...(composite.unresolved && { result:{ unresolved:composite.unresolved } }) },composite.display);
  }
  if (!composite && /[\r\n\t]/u.test(question)) {
    const carried = verifiedSession && { session:verifiedSession };
    if (sensitiveKnowledge(question)) return withDisplay({ ...response('rejected','sensitive-request'),...carried },
      'Hãy bỏ thông tin nhạy cảm khỏi yêu cầu rồi gửi lại.');
    if (!isDesktopLog(question)) return response('rejected','invalid-request');
  }

  const github = composite ? null : routeGithubReview(question) ?? missingGithubProject(question) ?? null;
  const personal = composite || github ? null : planPersonalRequest(question) ?? null;
  const parsedProject = composite || github ? {} : projectInput(question);
  const named = parsedProject.target;
  const unsafeProject = !composite && (sensitiveKnowledge(question) || desktopInstructionRisk(normalizePcQuestion(
    (parsedProject.prose ?? '').replace(/"[^"\r\n]*"/gu, ' '))));
  const scopeQuestion = !unsafeProject && parsedProject.scopeQuestion;
  const projectTurn = !composite && !github && !personal && !unsafeProject && !scopeQuestion
    && (parsedProject.goal || parsedProject.starts || task?.mode === 'project' && parsedProject.follow);
  const authorizedRoot = projectTurn && parsedProject.checkout && localPath(named);
  if (projectTurn && task?.mode === 'project' && named && named !== task.scope) {
    task = null;
    notice = 'Đã bắt đầu nhiệm vụ cho dự án mới.';
  }
  if (projectTurn && task?.mode !== 'project') {
    if (task) notice = 'Đã chuyển phạm vi từ phép đo Windows sang chẩn đoán dự án.';
    task = newTask('project', named || 'Chưa rõ dự án');
  }
  if (authorizedRoot && task?.mode === 'project' && task.scope === named) task.repository ??= unboundRepository;
  if (projectTurn) context = followUp = undefined;
  if (composite?.plan) {
    if (task && task.mode !== 'pc') task = null;
    task ??= newTask('pc','Phép đọc cục bộ');
    task.goal = compositeGoal;
    context = followUp = undefined;
  }
  if (task) task.turn++;
  const budget = turnBudget(task, signal, () => expires - performance.now());
  turn.budget = budget;
  const admitState = operation => {
    if (edit && context && !activeDesktopContext(context, now())) return false;
    if (!task) return true;
    const snapshot = compactTask(task, now());
    return !!snapshot && (!operation?.parameters.event || snapshot.events.some(event => event.id === operation.parameters.event));
  };
  const admitModelState = operation => (!sessionActive || now() < session.expiresAt) && admitState(operation);
  const propose = !composite && localModel && !invalidTask && (!task || task.mode === 'pc') ? async (text, choices) => {
    if (budget.remaining() < intentMinimumMs) throw Object.assign(new Error('ollama-deadline'), { code:'ollama-deadline' });
    if (!admitModelState() || !budget.canDispatchModel('model', intentMinimumMs)) return { intent:'clarify' };
    const { createPcIntentOllama } = await import('../models/pc-intent-ollama.mjs');
    return createPcIntentOllama({ ...adapters.modelOptions, choices, signal, remaining:budget.remaining,
      onResourceBlock:budget.blockModel, onDispatch:() => progress('step:Chờ Ollama phân tích yêu cầu'),
      admit:() => admitModelState() && budget.dispatchModel('model', intentMinimumMs) })(text);
  } : undefined;
  let reply, nextContext, continuationClarification, measurementAttempted;
  try {
    if (composite) {
      describeDecision(turn, composite);
      turn.lifecycle = task?.id === priorTaskId ? 'continue' : 'start';
      reply = await executeDecision(composite, question, false,
        { readers:adapters.readers, signal, deadline, expires, budget, admitState, now });
      if (budget.reason === 'read-budget') {
        reply.code = budget.reason;
        reply.display += '\nĐã tới giới hạn phép đọc trong nhiệm vụ hiện tại. Chọn “Bắt đầu nhiệm vụ mới” để xác nhận phạm vi mới.';
      }
    } else if (scopeQuestion && !personal) {
      Object.assign(turn, { domain:'repository', goal:'diagnose-project', reason:'project-scope' });
      reply = withDisplay(response('clarify'), 'Bạn muốn chẩn đoán dự án nào? Hãy xác nhận tên dự án của lần chạy cần kiểm tra hoặc cho biết đây là so sánh.',
        followUp);
      nextContext = context;
    } else if (projectTurn) {
      Object.assign(turn, { domain:'repository', goal:'diagnose-project', reason:'project-diagnosis',
        lifecycle:task.id === priorTaskId ? 'continue' : 'start' });
      reply = diagnoseProject(task, parsedProject, now());
      const steps = [];
      if (reply.status === 'partial' && diagnosticQuestion(question) && reply.result.events.length && !signal.aborted && admitState()) {
        const evidence = await executeKnowledge(question, undefined, { signal, budget, read: adapters.knowledge });
        if (evidence.result?.calls) Object.assign(reply.result, evidence.result);
        steps.push({ id: 'knowledge', status: evidence.status === 'clarify' ? 'not-run' : evidence.status,
          source: 'local-documents' });
      }
      if (reply.status === 'partial' && task.repository) {
        await addProjectEvidence(task, reply, parsedProject.verification, {
          signal, deadline, expires, budget, progress, now, admitState, readers:adapters.readers
        });
      }
      if (reply.status === 'clarify' && !task.events.length) {
        reply.followUp = { wait: 'repository' };
        delete reply.result;
      }
      const enabled = localModel && !invalidTask && admitModelState() && (adapters.reasoner || process.env.PA_V360_DIAGNOSTIC_MODEL === '1');
      const input = enabled && reply.status === 'partial' && reply.result && !reply.result.unrecorded?.length
        && diagnosticReasoningInput(task, reply.result);
      const model = input && budget.canDispatchModel('reasoning', reasoningMinimumMs) && await import('../models/knowledge-ollama.mjs');
      if (input && !signal.aborted && budget.remaining() < reasoningMinimumMs) {
        reply.result.model = { status:'not-run', source:'model', code:'ollama-deadline' };
        reply.display += '\n' + modelNotice('ollama-deadline');
      } else if (model && model.diagnosticModelInput(input) && budget.canDispatchModel('reasoning', reasoningMinimumMs)) {
        const timeoutMs = Math.min(adapters.reasoningTimeoutMs ?? reasoningTimeoutMs, reasoningTimeoutMs);
        const timeout = adapters.reasoner && AbortSignal.timeout(timeoutMs);
        const modelSignal = timeout ? AbortSignal.any([signal, timeout]) : signal;
        let dispatched = false, suggestion, usage, modelStatus = 'failed';
        let modelCode = 'diagnostic-invalid-answer';
        const onDispatch = () => progress('step:Chờ Ollama đề xuất phép kiểm tra');
        const admit = () => {
          if (dispatched || modelSignal.aborted || !admitModelState() || !budget.dispatchModel('reasoning', reasoningMinimumMs)) return false;
          dispatched = true;
          return true;
        };
        const started = performance.now();
        try {
          const options = { ...adapters.modelOptions, signal:modelSignal, timeoutMs, admit,
            remaining:budget.remaining, onResourceBlock:budget.blockModel, onDispatch };
          const result = adapters.reasoner ? await interruptible(() => {
            if (!admit()) return;
            onDispatch();
            modelSignal.throwIfAborted();
            return adapters.reasoner(input, options);
          }, modelSignal) : await model.chooseDiagnosticCheck(input, options);
          modelSignal.throwIfAborted();
          suggestion = checkedDiagnosticProposal(result?.proposal ?? result, input);
          if (!adapters.reasoner) usage = result?.usage;
          if (suggestion) modelStatus = 'completed';
        } catch (error) {
          modelCode = adapters.signal?.aborted ? 'ollama-cancelled' : deadline.aborted ? 'ollama-deadline'
            : timeout?.aborted ? 'ollama-timeout' : error.code ?? (error instanceof SyntaxError
              || error.message === 'diagnostic-invalid-answer' ? 'diagnostic-invalid-answer' : 'diagnostic-model-error');
          modelStatus = modelCode === 'ollama-cancelled' ? 'cancelled'
            : ['ollama-timeout','ollama-deadline','ollama-ram','ollama-model-unavailable'].includes(modelCode) ? 'unavailable' : 'failed';
        }
        if (dispatched) {
          steps.push({ id: 'reasoner', status: modelStatus, source: 'model' });
          if (suggestion) steps.push({ id:suggestion.check, status:'proposed', source:'model' });
          const receipt = { elapsedMs:Math.round(performance.now() - started), ...(usage && {usage}) };
          reply.result.model = suggestion ? { ...suggestion, ...receipt, turn:task.turn }
            : { ...receipt, status:'fallback', source:'model', code:modelCode };
        } else {
          reply.result.model = { status:'not-run', source:'model', code:modelCode };
        }
        reply.display += suggestion ? '\nĐề xuất Ollama · Chưa xác minh. ' + suggestion.guidance
          : '\n' + (modelCode === 'diagnostic-invalid-answer' ? 'Ollama chưa đưa ra đề xuất dùng được.' : modelNotice(modelCode));
      }
      if (steps.length && reply.result)
        reply.result.steps = [...(reply.result.steps ?? []), ...steps];
      if (reply.result?.steps?.length)
        task.steps = reply.result.steps.slice(0,6).map(step => [step.id,step.status]);
    } else if (task?.mode === 'pc' && /^(?:so do nay|mau vua roi|du lieu vua do)\b/u.test(normalized)) {
      const samples = task.facts.filter(fact => fact[1] === 'tool');
      reply = samples.length ? withDisplay(response('partial'), samples
        .map(([id, , turn, value]) => 'Mẫu Windows ở lượt ' + turn + ' · ' + value
          + ' Thời điểm quan sát · ' + new Date(task.toolAt[id]).toISOString() + '.').join('\n')
        + '\n' + task.hypotheses.map(([code]) => windowsAssessment[code]).filter(Boolean).join('\n')
        + '\nĐây là mẫu đã thu trong phiên. Muốn biết trạng thái hiện tại sau khi tải thay đổi, hãy yêu cầu đo lại.')
        : withDisplay(response('clarify'), 'Phiên không còn mẫu mới để giải thích. Hãy chọn phép đo cần xác minh lại.');
      nextContext = context;
    } else if (task?.mode === 'project' && followUp && ambiguousConfirmation.test(normalized)) {
      reply = withDisplay(response('clarify'), 'Bạn muốn xác nhận thao tác nào và trong phạm vi nào? Hãy nêu rõ đối tượng và mục đích.', followUp);
    } else {
      const repeat = change?.kind === 'repeat';
      const triage = repeat && !change.metrics && !context && !followUp && task?.mode === 'pc' && task.goal === triageGoal;
      const decision = triage ? {intent:'multi-system',plan:windowsTriagePlan()}
        : await interruptible(() => resolveDesktopIntent(question,
          { followUp, context, localPath:adapters.localPath ?? localPath, propose, now:now(), personal, github, composite:null,
            reviewCheckout:task?.mode === 'review' && task.review?.at > now() - sessionMs ? task.scope : undefined }), signal);
      if (decision.editedContext) {
        const edited = decision.editedContext;
        const signed = task && taskEnvelope(task, task.at, edited, followUp);
        if (!signed || !validSession({...session, context:edited, task:signed})
          || !activeDesktopContext(edited, now()) || !recoverTask(signed, now(), edited, followUp))
          return withDisplay(response('rejected','invalid-session-context'), 'Phạm vi đã sửa không còn hợp lệ.');
      }
      describeDecision(turn, decision);
      continuationClarification = decision.reason === 'continuation-scope';
      if (continuationClarification && /\b(?:du an|repo(?:sitory)?|project)\b/u.test(normalized)) turn.domain = 'repository';
      const needsReselection = continuationClarification && task?.mode === 'review' && checkoutContinuation(normalized);
      const adaptive = decision.plan?.adaptive;
      const measurement = !['knowledge','repository-review'].includes(decision.intent) && !decision.plan?.resume && !decision.plan?.log && !decision.plan?.personalTask
        && (decision.plan?.obligations || decision.obligations?.some(item => item.source !== 'local-documents'));
      measurementAttempted = !!measurement;
      const freshTask = (mode, scope) => {
        task = newTask(mode, scope);
        task.turn++;
        budget.attach(task);
      };
      if (decision.route?.goal) {
        task = null;
        context = followUp = undefined;
        budget.attach(null);
        turn.lifecycle = 'start';
      }
      if (decision.plan?.personalTask && !decision.plan.status && !decision.plan.newTaskDraft && !decision.plan.resume
        && task?.mode !== 'personal-tasks' && (desktopTaskEnabled || adapters.structured || task || followUp?.wait === 'repository')) {
        freshTask('personal-tasks', 'Công việc cá nhân');
        task.goal = 'Đọc công việc cá nhân';
        context = followUp = undefined;
      }
      const historicalMeasurement = decision.plan?.resume && !decision.plan.memory
        && desktopMetric(decision.plan.query.replace(/^ve /u, ''));
      if (decision.plan?.resume && !decision.plan.draft && !historicalMeasurement && task && task.mode !== 'memory') {
        freshTask('memory', 'Bộ nhớ cá nhân');
        task.goal = 'Đọc ghi chú cá nhân';
        context = followUp = undefined;
      }
      const previousScope = measurement && activeDesktopContext(context, now());
      const previousTools = previousScope?.targets ?? previousScope?.obligations?.map(item => item.tool);
      const newMeasurement = !change && previousTools?.length && decision.targets?.length
        && ![...previousTools, ...decision.targets].includes('health')
        && !decision.targets.some(tool => previousTools.includes(tool));
      if (measurement && (task?.mode !== 'pc' || newMeasurement)
        && (task || adaptive || decision.reason === 'slow-pc-limited' || desktopTaskEnabled || adapters.structured)) {
        if (task?.mode === 'project') notice = 'Đã chuyển phạm vi từ chẩn đoán dự án sang phép đo Windows.';
        freshTask('pc', 'Máy Windows hiện tại');
      }
      const review = decision.route?.intent === 'repository-review' && !adapters.runCore;
      const continuationReview = decision.reason === 'checkout-continuation';
      const reviewExpired = () => continuationReview && (!task?.review || now() >= task.review.at + sessionMs || now() >= session.expiresAt);
      let beforeReview;
      if (review && localPath(decision.route.path)) {
        const selected = path.normalize(decision.route.path);
        const compare = value => process.platform === 'win32' ? path.normalize(value).toLowerCase() : path.normalize(value);
        if (task && (task.mode !== 'review' || compare(selected) !== compare(task.scope))) {
          task = null;
          budget.attach(null);
        }
        if (!reviewExpired() && budget.canSpend()) beforeReview = await interruptible(() => checkoutIdentity(selected, signal), signal);
        if (!continuationReview && beforeReview && task?.mode !== 'review' && Buffer.byteLength(selected) <= 512) {
          freshTask('review', selected);
          task.goal = 'Đọc checkout';
        }
        context = followUp = undefined;
        turn.lifecycle = task?.id === priorTaskId && task ? 'continue' : 'start';
      }
      if (task && decision.intent !== 'clarification' && decision.intent !== 'blocked')
        turn.lifecycle = task.id !== priorTaskId ? 'start' : change && change.kind !== 'repeat' ? 'rescope' : 'continue';
      const reselectReview = () => {
        delete task.review;
        return withDisplay(response('clarify', 'checkout-reselection-required'),
          'Bằng chứng checkout đã hết hạn hoặc checkout, commit đã thay đổi. Hãy chọn lại checkout và gửi yêu cầu phân tích.', { wait:'repository' });
      };
      if (needsReselection) {
        Object.assign(turn, { goal:'repository-review', reason:'checkout-continuation' });
        context = undefined;
        reply = reselectReview();
      } else if (review && task?.mode === 'review' && task.review && (reviewExpired() || task.reads < 12
        && (!beforeReview || beforeReview.identity !== task.review.identity))) reply = reselectReview();
      // A broad follow-up with no new details need not replay an inconclusive
      // comparison. The signed step receipts stay available for the next turn.
      const previousTriage = adaptive && task?.goal === triageGoal;
      const alreadyCompared = previousTriage && !repeat && task.toolAt.ram && task.toolAt.cpu
        && task.steps.some(([id, status]) => verificationSteps.includes(id) && ['completed','unavailable','failed'].includes(status));
      const probeModerateCpu = !repeat || previousTriage && task.steps.some(([id, status]) =>
        id === processStep && status !== 'not-run');
      reply ??= alreadyCompared
        ? { ...response('partial'),
          display:'Lần đối chiếu trước trong phiên chưa xác minh được nguyên nhân máy chậm. Hãy cho biết thao tác hoặc thời điểm máy chậm, hoặc nhập “Đo lại” để lấy mẫu mới.',
          result:{ completion:{evidence:'incomplete',cause:'unverified',stop:'missing-evidence'} } }
        : await executeDecision(decision, question, localModel && !invalidTask,
          { ...adapters, signal, deadline, expires, budget,
            admitState:continuationReview ? operation => !reviewExpired() && admitState(operation) : admitState,
            admitModelState, now, probeModerateCpu });
      if (continuationReview && reply.code === 'task-state-limit' && reviewExpired()) reply = reselectReview();
      if (review && task?.mode === 'review' && beforeReview && ['completed','partial'].includes(reply.status) && !signal.aborted) {
        const afterReview = reply.result?.project?.commit === beforeReview.commit
          && await interruptible(() => checkoutIdentity(decision.route.path, signal), signal);
        if (afterReview?.identity === beforeReview.identity) task.review = { identity:beforeReview.identity, at:now() };
        else reply = reselectReview();
      }
      if (task?.mode === 'pc' && decision.plan?.resume && task.facts.some(item => item[1] === 'tool'))
        reply.display = (reply.display ?? '') + '\nGhi chú là kinh nghiệm và nguồn tham khảo. Dùng mẫu Windows trong phiên để mô tả lần đo gần nhất.';
      if (budget.reason === 'read-budget') {
        reply.status = 'partial';
        reply.code = 'read-budget';
        reply.display = (reply.display ?? '') + '\nĐã tới giới hạn phép đọc. Nếu nhiệm vụ đã dùng 12 lần, nhập “Bắt đầu nhiệm vụ mới” để xác nhận.';
      }
      if (reply.status === 'clarify' && (decision.choices || decision.unresolved)) {
        reply.code = decision.reason;
        reply.result = { choices: decision.choices ?? [], unresolved: decision.unresolved ?? [],
          obligations: (decision.pendingObligations ?? []).map(o => ({ ...o, status:'not-run', code:decision.reason })) };
      }
      if (!adaptive) nextContext = continuationClarification || decision.plan?.personalTask
        || task?.mode === 'pc' && reply.status !== 'completed' ? context : contextForDecision(decision, reply.status, now());
      if (decision.reason === 'session-cancel') task = null;
      if (task?.mode === 'pc' && !continuationClarification && !decision.plan?.personalTask) {
        task.goal = adaptive ? decision.plan.goal : 'Chẩn đoán Windows';
        if (measurement && !alreadyCompared) {
          if (repeat) explainRepeat(reply, task);
          recordMeasurements(task, reply, now());
        }
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
    reply = response('partial', 'task-timeout');
  }
  const budgetTask = task;
  const cancelled = adapters.signal?.aborted;
  if (cancelled) {
    reply.status = 'cancelled';
    reply.code = 'task-cancelled';
    if (!reply.display?.includes('Đã hủy')) reply.display = [reply.display, 'Đã hủy nhiệm vụ.'].filter(Boolean).join('\n');
    delete reply.followUp;
    delete reply.reviewHandoff;
    if (reply.result) for (const key of ['memoryDraft','experience','taskDraft']) delete reply.result[key];
    if (!(priorTaskId && task?.id === priorTaskId) && !task?.facts.length && !task?.events.length
      && !reply.result?.obligations?.some(item => ['completed','partial'].includes(item.status))) {
      task = null;
      nextContext = undefined;
    }
  }
  if (!cancelled && (deadline.aborted || budget.reason === 'time-budget')) {
    reply.status = 'partial';
    reply.code = 'task-timeout';
    reply.display = (reply.display ?? '') + '\nHết thời gian chung. Chỉ giữ kết quả đã nhận trước hạn. Hãy chọn phần cần kiểm tra tiếp.';
    delete reply.followUp;
    delete reply.reviewHandoff;
    if (reply.result) for (const key of ['memoryDraft','experience','taskDraft']) delete reply.result[key];
  }
  if (!cancelled && (budget.reason === 'step-budget' || budget.reason === 'read-budget' && projectTurn)) {
    reply.status = 'partial';
    reply.code = budget.reason;
    reply.display = (reply.display ?? '') + '\nĐã đạt giới hạn điều phối hoặc phép đọc. Hãy chọn phần ưu tiên.';
  }
  if (notice) reply.display = [notice, reply.display].filter(Boolean).join('\n\n');
  if (task && cancelled) task.status = 'partial';
  if (task && !continuationClarification && (projectTurn || task.mode !== 'project') && ['completed','partial','unavailable','failed','clarify'].includes(reply.status))
    task.status = reply.status;
  if (task && reply.status === 'rejected') nextContext ??= context;
  if (budget.models || (cancelled || deadline.aborted) && budget.steps) reply.result ??= {};
  if (reply.result && (budgetTask || budget.steps)) reply.result.budget = { steps:budget.steps, reads:budget.reads, modelCalls:budget.models,
    ...(budgetTask && {taskReads:budgetTask.reads,taskReasoning:budgetTask.models}) };
  if (!nextContext && !reply.followUp && !task) return reply;
  // Re-sign charged attempts with the previous timestamps when the measurement failed.
  const preserveExpiry = task?.mode === 'pc' && task.id === priorTaskId && session?.context && reply.status !== 'completed'
    && (edit || measurementAttempted || reply.status === 'rejected');
  const at = preserveExpiry ? session.task.data.at : now();
  if (preserveExpiry) nextContext = session.context;
  const status = (reply.status === 'rejected' || cancelled) && task ? task.status : reply.status;
  const makeSession = () => {
    const envelope = task && taskEnvelope(task, at, nextContext, reply.followUp);
    if (task && !envelope) return null;
    return { phase: reply.followUp || status === 'clarify' ? 'waiting' : status, source:'host', expiresAt:at + sessionMs,
      ...(nextContext && {context:nextContext}), ...(reply.followUp && {followUp:reply.followUp}),
      ...(envelope && {task:envelope}) };
  };
  let state = makeSession();
  if (state && task && !validSession(state) && nextContext) {
    nextContext = undefined;
    state = makeSession();
    reply.display = (reply.display ?? '') + '\nPhạm vi phép đo gần nhất vượt giới hạn phiên. Hãy nêu lại phạm vi nếu cần đo tiếp.';
  }
  if (task && (!state || !validSession(state))) {
    if (task.id === priorTaskId && session.expiresAt > at && !budget.steps && !budget.reads && !budget.models) {
      const unrecorded = task.mode === 'project'
        ? [...unrecordedProjectUpdates(session.task.data, task, reply.result?.unrecorded)] : [];
      const result = { budget: { steps:0, reads:0, modelCalls:0, taskReads:task.reads, taskReasoning:task.models },
        ...(unrecorded.length && { unrecorded }) };
      const display = unrecorded.length ? unrecorded.join(', ') : 'Cập nhật của lượt này';
      return withDisplay({ ...response('clarify', 'task-state-limit'), session, result },
        display + ' chưa được lưu vì giới hạn dữ kiện. Phiên giữ dữ kiện và ngân sách của lượt trước.');
    }
    if (reply.result?.completion) reply.result.completion.stop = 'state-limit';
    return withDisplay({ ...response('partial', 'task-state-limit'),
      session:{ phase:'task-limit', source:'host', expiresAt:at + sessionMs },
      ...(reply.result && { result:reply.result }) }, [reply.display,
      'Không thể lưu trạng thái tiếp tục trong giới hạn dữ kiện. Phiên hiện tại đã dừng.'].filter(Boolean).join('\n'));
  }
  const next = { ...reply, ...(nextContext && {context:nextContext}), ...(state && validSession(state) && {session:state}) };
  if (Buffer.byteLength(JSON.stringify(next)) <= 60 * 1024) return next;
  if (!next.session) return reply;
  return { ...response('partial', 'output-limit'), session:next.session,
    display:'Chi tiết vượt giới hạn đầu ra. Phiên giữ phạm vi, dữ kiện đã lưu và ngân sách đã sử dụng.' };
}

async function addProjectEvidence(task, reply, verification, options) {
  const skipped = new Set(reply.result.unrecorded?.map(item => item.split(' / ')[0]));
  const candidates = task.events.filter(event => (['open','unclear'].includes(event.status)
    || event.status === 'reported-resolved' && verification?.includes(event.code)) && !skipped.has(event.code)
    && (verification ? !verification.length || verification.includes(event.code)
      : event.turn === task.turn || event.facts.some(([key,turn]) => turn === task.turn
        && (key === 'workspace' || event.code === 'EBADENGINE' && ['node','runtime'].includes(key)
          || /MODULE_NOT_FOUND$/u.test(event.code) && key === 'module' || event.code === 'ENOENT' && key === 'path'))));
  if (!candidates.length) return;
  const { boundedRepositoryPath } = await import('./repository-tools.mjs');
  const { runDesktopTask } = await import('./desktop-task.mjs');
  const { projectEvidenceFinding } = await import('./task-findings.mjs');
  const operations = [];
  const bindings = {};
  let missing = false;
  for (const event of candidates) {
    const fact = key => event.facts.find(row => row[0] === key)?.[2];
    const module = fact('module');
    const supplied = fact('path');
    const analyze = event.code === 'EBADENGINE'
      || /^(?:ERR_)?MODULE_NOT_FOUND$/u.test(event.code) && module && /^(?:@[\w.-]+\/)?[\w-][\w.-]*$/u.test(module);
    const map = event.code === 'ENOENT' && supplied;
    const label = event.code + ' (' + event.id + ') · ';
    if (event.status === 'reported-resolved') {
      reply.display += '\n' + label + 'Bạn đã báo lỗi được xử lý. Để xác minh lần chạy mới, dùng Dự án tin cậy và duyệt từng bước cần chạy.';
    }
    if (!analyze && !map) {
      missing ||= !!verification;
      continue;
    }
    if (fact('workspace')) {
      missing = true;
      reply.display += '\n' + label + 'Workspace bạn nêu cần manifest của chính workspace. Phạm vi phân tích hiện tại chỉ có khai báo root.';
      continue;
    }
    const relative = map && boundedRepositoryPath(task.scope, supplied);
    if (map && !relative) {
      missing = true;
      reply.display += '\n' + label + 'Đường dẫn cần đối chiếu nằm ngoài phạm vi map được phép hoặc không thể xác định tương đối với root đã chọn.';
      continue;
    }
    operations.push(obligation(analyze ? 'analyze' : 'map', {event:event.id}));
    bindings[event.id] = map ? {path:relative} : module ? {module} : {};
  }
  if (!operations.length) {
    if (missing) reply.result.completion = {evidence:'incomplete',cause:'unverified',stop:'missing-evidence'};
    return;
  }
  const report = await runDesktopTask({ goal:'Đối chiếu bằng chứng repository', obligations:operations,
    project:{ root:task.scope, identity:task.repository === unboundRepository ? null : task.repository,
      events:bindings, bindIdentity:value => { task.repository = value; } } }, options);
  const { calls = [], steps = [], obligations = [], completion } = report.result ?? {};
  if (report.code === 'task-state-limit') reply.code = report.code;
  if (completion) reply.result.completion = missing && completion.evidence === 'complete'
    ? {...completion,evidence:'incomplete',stop:'missing-evidence'} : completion;
  reply.result.calls = [...(reply.result.calls ?? []), ...calls];
  reply.result.obligations = [...(reply.result.obligations ?? []), ...obligations];
  reply.result.steps = [...(reply.result.steps ?? []), ...steps.map(step => ({ ...step,
    basis:[operations.find(operation => operation.id === step.id).parameters.event] }))];
  for (const event of candidates.filter(event => Object.hasOwn(bindings,event.id))) {
    const call = calls.find(call => call.operation.parameters.event === event.id);
    const reasoning = projectEvidenceFinding(event,call);
    (reply.result.repositoryFindings ??= []).push({ event:event.id, ...reasoning });
    if (!reply.result.reasoning || event.id === task.active) reply.result.reasoning = reasoning;
    reply.display += '\n' + event.code + ' (' + event.id + ') · '
      + [reasoning.observed, 'Nguyên nhân của lần chạy chưa được xác minh.', reasoning.recommendation].join('\n');
  }
}

function explainRepeat(reply, task) {
  const obligations = reply.result?.obligations ?? [];
  if (obligations.length && obligations.every(item => item.status === 'completed')) return;
  const missing = new Set(obligations.filter(item => item.status !== 'completed')
    .flatMap(item => item.tool === 'health' ? ['ram','cpu'] : [item.tool]));
  const previous = task.facts.filter(([id]) => missing.has(id)).map(([id, , , value]) =>
    'Dữ liệu cũ (' + new Date(task.toolAt[id]).toISOString() + ') · ' + value);
  reply.display = [reply.display,'Phép đo lại chưa thu đủ dữ liệu mới.',...previous].filter(Boolean).join('\n');
}

function recordMeasurements(task, reply, observedAt) {
  const result = reply.result;
  task.steps = (result?.steps ?? []).filter(step => Buffer.byteLength(step.id) <= 64).slice(0, 6)
    .map(step => [step.id, step.status]);
  for (const item of result?.obligations ?? []) {
    if (!['completed', 'partial'].includes(item.status)) continue;
    const call = result.calls?.find(call => call.operation.id === item.id && call.source === 'host-tool');
    if (!call) continue;
    const at = call.observedAt ?? observedAt;
    if (item.tool === 'health') {
      const system = (call.observation ?? result).measurements?.system;
      recordSample(task, 'ram', system?.memory, at);
      recordSample(task, 'cpu', system?.cpu, at);
    } else if (['ram', 'cpu'].includes(item.tool)) {
      recordSample(task, item.tool, call.observation ?? result[item.tool === 'ram' ? 'memory' : 'cpu'], at);
    }
  }
  task.next = reply.status === 'completed' ? 'none' : 'more';
}

function recordSample(task, tool, sample, at) {
  if (!measured(obligation(tool), sample)) return;
  const ram = tool === 'ram';
  const value = ram ? 'RAM khả dụng ' + formatFileSize(sample.availableBytes) + ' trên ' + formatFileSize(sample.totalBytes) + '.'
    : 'CPU bận ' + sample.utilizationPercent.toFixed(1) + '% trong mẫu.';
  const assessment = ram ? (sample.availableBytes / sample.totalBytes <= 0.1 ? 'ram-low' : 'ram-available')
    : (sample.utilizationPercent >= 85 ? 'cpu-busy' : 'cpu-sampled');
  taskFact(task, tool, 'tool', value);
  task.toolAt[tool] = at;
  task.hypotheses = [...task.hypotheses.filter(entry => entry[1] !== tool), [assessment, tool]];
}

export async function executeKnowledge(question, required, { synthesize, read, signal, modelOptions, budget, admitState } = {}) {
  const { queryKnowledge, knowledgeText, knowledgeStatus, knowledgeObligations,
    knowledgeModelSources, wantsKnowledgeAnswer } = await import('./knowledge/answer.mjs');
  const timedOut = () => signal?.reason?.name === 'TimeoutError';
  const cancelled = () => timedOut() ? withDisplay(response('partial','task-timeout'), 'Đã hết thời gian tra cứu.')
    : withDisplay(response('cancelled'), 'Đã hủy tra cứu.');
  if (signal?.aborted) return cancelled();
  const expected = knowledgeObligations(question);
  if (!expected.length) return withDisplay(response('rejected'), 'Hãy nhập câu hỏi ngắn và bỏ dữ liệu nhạy cảm.');
  const model = synthesize && expected.length === 1 && !fixedDefinition(question) && wantsKnowledgeAnswer(question)
    ? obligation('model', { query: question }) : null;
  if (expected.length > 6 || expected.filter(item => technicalError(item.parameters.query)).length > 1 && !technicalError(question))
    return withDisplay(response('clarify'), 'Hãy chọn từng nội dung cần tra cứu trước.');
  required ??= expected;
  if (!validObligations(required) || !isDeepStrictEqual(required, expected)) return response('failed', 'scope-mismatch');
  let index, interpreted = false, modelReferences;
  const calls = [], displays = [];
  for (const operation of required) {
    const { query } = operation.parameters;
    const definition = fixedDefinition(query);
    const guidance = !definition && diagnosticQuestion(query);
    if (budget && (!budget.canSpend('step') || !definition && !guidance && !budget.canSpend())) break;
    budget?.spend('step');
    const call = { operation, source: 'local-documents' };
    calls.push(call);
    let display;
    try {
      if (definition || guidance) {
        call.status = definition ? 'completed' : 'partial';
        call.report = { status: 'ok', query, matches: 0, outcome: definition ? 'definition' : 'guidance',
          code: (definition ?? guidance).code,
          ...(guidance?.nodeVersions && { nodeVersions: { ...guidance.nodeVersions, source: 'user-supplied' } }) };
        display = technicalEvidence(definition ?? guidance, false);
      } else {
        if (budget && !budget.spend()) throw Error('read-budget');
        if (!read) index ??= (await import('./knowledge/documents.mjs')).indexDocuments({ signal });
        const result = await interruptible(() => (read ?? queryKnowledge)(query, { index, signal }), signal ?? new AbortController().signal);
        if (signal?.aborted) return cancelled();
        call.status = knowledgeStatus(result, query);
        if (result.query === query && result.lookupQuery === documentLookupQuery(query)) {
          call.report = { status: 'ok', query: result.query, lookupQuery: result.lookupQuery, matches: result.matches.length,
            outcome: result.status === 'conflict' ? 'conflict' : result.matches.length ? 'retrieved' : 'not-found',
            excerpts:result.matches };
          if (model && result.status === 'references') modelReferences = result;
          display = knowledgeText(result);
        }
        if (call.status === 'partial') display += '\nChưa xác minh được câu trả lời đầy đủ cho nội dung này.';
        display ||= 'Chưa đủ bằng chứng đúng truy vấn.';
      }
    } catch {
      if (signal?.aborted) return cancelled();
      call.status = 'failed';
      display = 'Lỗi khi tra cứu tài liệu cục bộ.';
    }
    displays.push(required.length > 1 ? query + '\n' + display : display);
  }
  const sources = modelReferences && knowledgeModelSources(question, modelReferences.matches);
  const canSynthesize = sources?.some(match => match.verification !== 'unverified');
  let modelResult;
  if (canSynthesize && !signal?.aborted && (!admitState || admitState())
    && (!budget || budget.canDispatchModel('model', knowledgeMinimumMs))) {
    const call = { operation: model, source: 'model-interpretation' };
    const admit = () => {
      if (signal?.aborted || admitState && !admitState() || budget && !budget.dispatchModel('model', knowledgeMinimumMs))
        return false;
      calls.push(call);
      return true;
    };
    try {
      const result = await queryKnowledge(question, { references:modelReferences, synthesize:true,
        modelOptions:{ ...modelOptions, remaining:budget?.remaining, onResourceBlock:budget?.blockModel }, signal, admit });
      interpreted = result.status === 'selection';
      call.status = interpreted ? 'partial' : result.status === 'model-unavailable' ? 'failed' : 'unavailable';
      if (result.code) call.code = result.code;
      modelResult = { status:interpreted ? 'selection' : calls.includes(call) ? 'fallback' : 'not-run',
        ...(result.code && { code:result.code }) };
      if (interpreted) call.report = { status:'ok', query:result.query, matches:result.selection.references.length, ...result.selection };
      displays.push(knowledgeText({ ...result, matches: [], limited: false, withheld: 0, withheldInstructions: 0 }));
    } catch (error) {
      if (!signal?.aborted) throw error;
      call.status = timedOut() ? 'unavailable' : 'cancelled';
      modelResult = timedOut() ? { status:'fallback', code:'ollama-deadline' } : { status:'cancelled', code:'ollama-cancelled' };
      displays.push(timedOut() ? 'Đã hết thời gian chọn đoạn trích bằng Ollama.' : 'Đã hủy chọn đoạn trích bằng Ollama.');
    }
  } else if (canSynthesize) {
    const code = signal?.aborted && !timedOut() ? 'ollama-cancelled' : timedOut() || budget?.remaining() < knowledgeMinimumMs
      ? 'ollama-deadline' : 'ollama-admission';
    modelResult = { status:signal?.aborted ? 'cancelled' : 'not-run', code };
    displays.push(modelNotice(code));
  } else if (model && modelReferences?.matches.length) {
    displays.push('Chưa đủ bằng chứng phù hợp để đề xuất đoạn trích.');
  }
  const checked = coverage(calls.some(call => call.operation === model) ? [...required, model] : required, calls);
  return withDisplay({ ...response(signal?.aborted ? timedOut() ? 'partial' : 'cancelled' : checked.status,
    timedOut() ? 'task-timeout' : undefined),
    source: 'local-documents',
    result: { obligations: checked.obligations, calls: calls.map(({ report, ...call }) => ({ ...call, observation: report ?? null })),
      ...(modelResult && { model:modelResult }) }
  }, displays.join('\n\n'));
}

export async function executeDecision({ intent, route, plan, obligations }, question, localModel, adapters = {}) {
  const { signal, budget, admitState, admitModelState = admitState } = adapters;
  if (intent === 'knowledge') return executeKnowledge(question, obligations,
    { read: adapters.knowledge, synthesize: localModel === true, signal, modelOptions: adapters.modelOptions, budget, admitState:admitModelState });
  if (plan?.status) return withDisplay(response(plan.status, plan.code), plan.display, plan.followUp);
  if (plan?.personalTask && plan.newTaskDraft) {
    return validTaskDraftRecord(plan.newTaskDraft) && !signal?.aborted
      ? { ...response('completed'), display:taskDraftDisplay(plan.newTaskDraft), result:{ taskDraft:{ record:plan.newTaskDraft } } }
      : withDisplay(response('clarify','personal-task-input'),'Hãy kiểm tra tên và hạn của công việc mới.');
  }
  if (plan) {
    const { runDesktopTask } = await import('./desktop-task.mjs');
    const options = { localModel, progress, readers:adapters.readers, required:obligations, signal, budget, modelOptions:adapters.modelOptions,
      now:adapters.now, deadline:adapters.deadline, expires:adapters.expires, admitState, admitModelState, probeModerateCpu:adapters.probeModerateCpu };
    if (plan.composite || plan.resume || plan.log || plan.adaptive)
      return runDesktopTask(plan, options);
    if (!obligations.length || !plan.topics.every(t => obligations.some(o => o.tool === t)))
      return withDisplay(response('clarify','missing-obligation'), 'Hãy nêu rõ từng phép đo và phạm vi.');
    return runDesktopTask(plan.obligations ? plan : { ...plan, obligations }, options);
  }
  if (route.status !== 'ready') {
    return withDisplay({ ...response(route.status, route.code), ...(route.reviewHandoff && { reviewHandoff: route.reviewHandoff }) },
      route.display ?? pcMessage(route.code), route.followUp);
  }
  if (route.path && !(adapters.localPath ?? localPath)(route.path)) {
    return withDisplay(response('clarify', 'invalid-local-directory'), pcMessage('invalid-local-directory'));
  }
  const tools = {storage:['volume'], 'folder-usage':['folder'], 'large-files':['large-files'], 'process-memory':['process-memory'],
    'cpu-ram':['cpu','ram'], checkup:['health'], processes:['processes'], apps:['apps'], startup:['startup']};
  const parameters = route.drive ? {drive: route.drive} : route.path ? {folder: route.path,
    ...(route.alternate && {alternate:route.alternate}), ...(route.thresholdBytes !== undefined && {thresholdBytes:route.thresholdBytes})}
    : route.name ? {name:route.name} : {};
  const operations = (tools[route.intent] ?? []).map(tool => obligation(tool, parameters));
  if (!isDeepStrictEqual(operations, obligations)) return response('failed', 'scope-mismatch');
  const perform = action => {
    if (admitState && !admitState()) return response('unavailable','task-state-limit');
    const dispatch = () => budget && (!budget.canSpend() || !budget.spend('step') || !budget.spend())
      ? response('unavailable','tool-limit') : action();
    return signal ? interruptible(dispatch, signal) : dispatch();
  };
  if (route.intent === 'process-memory') {
    const reply = await perform(() => processMemory(route.name, signal));
    return validatedReply(reply, obligations, [reply.result]);
  }
  const command = route.intent === 'storage' ? ['pc', 'ask', 'Kiểm tra dung lượng ổ ' + route.drive]
    : pcCommands[route.intent];
  const invokeCore = adapters.runCore ?? runCore;
  let selectedFolder = route.path;
  let reply;
  if (route.intent === 'checkup' && !adapters.runCore && budget) {
    if (admitState && !admitState()) return response('unavailable','task-state-limit');
    if (!budget.spend('step')) return response('unavailable', 'tool-limit');
    const { checkupPc } = await import('./pc-checkup.mjs');
    const result = await checkupPc({}, { signal, readers:adapters.readers?.checkup, admit:() => budget.spend() });
    reply = { ...response(result.status), result };
  } else {
    reply = await perform(() => invokeCore(route.intent, command, selectedFolder, signal));
  }
  const missingDirectory = code => code === 'directory-unavailable' || code === 'directory-not-found';
  if (missingDirectory(reply.code) && route.alternate && (adapters.localPath ?? localPath)(route.alternate)) {
    selectedFolder = route.alternate;
    reply = await perform(() => invokeCore(route.intent, command, selectedFolder, signal));
  }
  if (!reply.result) {
    const checked = operations.length ? validatedReply(reply, operations, [], selectedFolder) : reply;
    return checked.code === 'insufficient-evidence'
      ? withDisplay(checked, 'Thiếu bằng chứng đúng phạm vi cho phép đo đã chọn.') : checked;
  }
  let report = reply.result;
  const directory = ['large-files', 'folder-usage'].includes(route.intent);
  if (route.intent === 'large-files') {
    report = applyFileThreshold(report, route.thresholdBytes);
    reply = { ...reply, result: report };
  }
  if (directory && ['ok', 'completed', 'partial'].includes(report.status) && !directoryEvidence(operations[0], report, selectedFolder)) {
    const invalid = validatedReply(response('unavailable', 'insufficient-evidence'), operations, [], selectedFolder);
    return withDisplay(invalid, 'Thiếu bằng chứng đúng phạm vi cho phép đo đã chọn.');
  }
  if (operations.length) {
    const reports = route.intent === 'cpu-ram' ? [report.cpu, report.memory] : route.intent === 'storage'
      ? [{ drive: report.drive, ...report.volume }] : [report];
    reply = validatedReply(reply, operations, reports, selectedFolder);
    const at = (adapters.now ?? Date.now)();
    for (const [index, call] of reply.result.calls.entries()) {
      if (['ram','cpu'].includes(call.operation.tool)
        && reply.result.obligations[index].status === 'completed') {
        call.observedAt = at;
        call.status = 'completed';
      }
    }
    if (reply.status === 'unavailable' && reply.code === 'insufficient-evidence')
      return withDisplay(reply, 'Thiếu bằng chứng đúng phạm vi cho phép đo đã chọn.');
  }
  let display;
  let next;
  if (route.intent === 'storage' && report.volume) {
    display = storageDisplay(report, route.goalBytes);
    if (route.goalBytes) {
      next = { wait: 'folder', goalBytes: route.goalBytes };
      if (report.volume.status !== 'ok') display += '\nBạn có thể gửi đường dẫn thư mục cục bộ cần xem.';
    }
  } else if (route.intent === 'cpu-ram' && report.cpu) {
    display = formatDiagnostics(report);
  } else if (route.intent === 'repository-review') {
    const { formatRepositoryReview } = await import('./repository-review-cli.mjs');
    display = report.message ?? formatRepositoryReview(report);
  } else {
    display = formatDailyReport(report);
  }
  if (route.intent === 'folder-usage' && missingDirectory(reply.code)) {
    next = { wait: 'folder', ...(route.goalBytes && { goalBytes: route.goalBytes }) };
    display += '\nNhập đường dẫn thư mục khác để thử lại.';
  }
  if (route.goalBytes && route.intent === 'folder-usage' && Number.isSafeInteger(report.observedBytes)) {
    display += '\nMục tiêu của bạn là ' + route.goalBytes.toLocaleString('vi-VN') + ' byte. '
      + (report.observedBytes < route.goalBytes
        ? 'Tổng kích thước tệp đã quan sát thấp hơn mục tiêu.'
        : 'Tổng kích thước đã quan sát đạt mức mục tiêu. Dung lượng thực sự có thể thu hồi còn tùy các tệp bạn quyết định xử lý.');
  }
  if (route.source === 'ollama' && display) {
    display = 'Ollama đề xuất phạm vi và bạn đã xác nhận. Phần dưới là kết quả từ công cụ.\n\n' + display;
  }
  return withDisplay(reply, display, next);
}

function validatedReply(reply, required, reports, selectedFolder) {
  const calls = required.map((operation, i) => ({ operation, source: 'host-tool', report: reports[i], selectedFolder,
    status: ['ok', 'completed'].includes(reports[i]?.status) ? 'completed' : reports[i]?.status ?? reply.status }));
  const checked = coverage(required, calls);
  const status = ['completed','partial'].includes(reply.status) ? checked.status : reply.status;
  const report = reply.status === 'partial' && status === 'unavailable' ? undefined : reply.result;
  return { ...reply, status, ...(status !== reply.status && { code: 'insufficient-evidence' }),
    result: { ...report, obligations: checked.obligations, calls: calls.map(({operation, source, report}, index) => ({operation, source,
      ...(selectedFolder && { selectedFolder, status: checked.obligations[index].status,
        observation: ['completed','partial'].includes(checked.obligations[index].status) && report
          ? {directory:report.directory,drive:report.drive,interpretation:report.interpretation,thresholdBytes:report.thresholdBytes} : null }) })) } };
}

const scanCoverageKeys = ['visitedEntries', 'eligibleFiles', 'skippedSensitive', 'skippedLinks',
  'skippedNames', 'skippedOtherVolume', 'unreadable'];
const scanCount = value => Number.isSafeInteger(value) && value >= 0;
const scanRow = row => typeof row?.path === 'string' && !/[:\p{Cc}\p{Cf}]/u.test(row.path)
  && row.path.split(/[\\/]/u).every(part => part && part !== '.' && part !== '..') && scanCount(row.bytes);

function directScanResult(operation, report, selectedPath, thresholdBytes) {
  const isFileScan = operation === 'large-files';
  if (report.schemaVersion !== 1 || !Array.isArray(report.files) || report.files.length > 20
    || report.limits?.results !== 20 || !scanCoverageKeys.every(key => scanCount(report.coverage?.[key]))
    || report.coverage.visitedEntries < report.coverage.eligibleFiles
    || report.files.length > report.coverage.eligibleFiles || !report.files.every(scanRow)) return null;
  if (!isFileScan && (!Array.isArray(report.directories) || report.directories.length > 12
    || !report.directories.every(scanRow))) return null;
  const checked = isFileScan ? applyFileThreshold(report, thresholdBytes) : report;
  const item = { tool: isFileScan ? 'large-files' : 'folder', parameters: { folder: selectedPath, thresholdBytes } };
  if (!directoryEvidence(item, checked, selectedPath)) return null;
  return { ...checked, displayedRows: checked.files.length, observedFiles: report.coverage.eligibleFiles,
    ...(isFileScan && { verifiedAboveThreshold: checked.files.length }) };
}

async function dispatch(request, started, frameBytes) {
  if (Number(process.versions.node.split('.')[0]) < 22) return response('failed', 'unsupported-runtime');
  if (isRecord(request) && request.operation === 'optimizer-read') {
    return (await import('./pc-optimizer-read.mjs')).readOptimizer(request);
  }
  if (isRecord(request) && request.operation === 'routine-run') {
    return (await import('./desktop-routine.mjs')).runRoutine(request);
  }
  if (isRecord(request) && taskOperations.has(request.operation)) {
    return (await import('./personal-task-desktop.mjs')).desktopTasks(request, { frameBytes, signal:AbortSignal.timeout(15000) });
  }
  if (isRecord(request) && memoryOperations.has(request.operation)) {
    return (await import('./knowledge/desktop-memory.mjs')).desktopMemory(request);
  }
  if (isRecord(request) && request.operation === 'knowledge') {
    const fields = ['version', 'operation', 'question'];
    if (Object.hasOwn(request, 'localModel')) fields.push('localModel');
    if (request.version !== 1 || !exactKeys(request, fields) || (fields.length === 4 && request.localModel !== true)) {
      return response('rejected', 'invalid-request');
    }
    const remaining = () => started + askDeadlineMs - performance.now();
    const signal = AbortSignal.timeout(Math.max(0, Math.floor(remaining())));
    const budget = turnBudget(undefined, signal, remaining);
    return executeKnowledge(request.question, undefined, { synthesize:request.localModel === true, signal, budget });
  }
  if (!validRequest(request)) return response('rejected', 'invalid-request');
  const { operation } = request;
  if (operation === 'ask') return askInputRejection(request)
    ?? conversation(request, { structured:true, deadlineMs: Math.max(0, askDeadlineMs - Math.ceil(performance.now() - started)) });
  if (operation === 'status') {
    return { ...response('completed'), result: { agentVersion: await readAgentVersion(root), node: process.versions.node,
      ollama: await probeOllama(), routing: 'rules', execution: 'closed' } };
  }
  if (operation === 'volume') {
    const result = await readWindowsVolume(request.drive);
    if (result.status !== 'ok' || result.driveType !== 'fixed') return response('unavailable', result.code ?? 'volume-unverified');
    const measuredAt = new Date().toISOString();
    const { status: readerStatus, childProcessesStarted, ...volume } = result;
    return { ...response('completed'), result: { schemaVersion: 1, kind: 'pc-volume', status: 'completed',
      drive: request.drive, measuredAt, ...volume, diagnostics: { childProcessesStarted } } };
  }
  const [, command] = operations.get(operation);
  const reply = await runCore(operation, command, request.path);
  if (['large-files', 'folder-usage'].includes(operation) && ['completed', 'partial'].includes(reply.status)) {
    const checked = directScanResult(operation, reply.result, request.path, request.thresholdBytes);
    if (!checked) return response('failed', 'scope-mismatch');
    if (operation === 'large-files') return { ...reply, result: checked };
    return withDisplay({ ...reply, result: checked }, formatDailyReport(checked));
  }
  return ['checkup', 'folder-usage', 'startup'].includes(operation) && reply.result
    ? withDisplay(reply, formatDailyReport(reply.result)) : reply;
}

async function readRequest() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 4096) throw new Error('input-limit');
    chunks.push(chunk);
  }
  return { request:JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))), bytes };
}

export async function main() {
  let request, bytes;
  try {
    ({ request, bytes } = await readRequest());
  } catch (error) {
    console.log(JSON.stringify(response('rejected', error.message === 'input-limit' ? 'frame-input-limit' : 'invalid-request')));
    return;
  }
  let output;
  try {
    output = JSON.stringify(await dispatch(request, performance.now(), bytes));
  } catch {
    const preview = ['repository-plan', 'file-backup'].includes(request?.operation);
    output = JSON.stringify(response(preview ? 'blocked' : 'failed', 'core-unavailable'));
  }
  console.log(Buffer.byteLength(output) <= 60 * 1024 ? output
    : JSON.stringify(response(['repository-plan', 'file-backup'].includes(request?.operation) ? 'blocked' : 'failed', 'output-limit')));
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
