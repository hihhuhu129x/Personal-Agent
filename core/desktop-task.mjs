import * as util from 'node:util';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { checkupPc } from './pc-checkup.mjs';
import { diagnosePc } from './pc-diagnostics.mjs';
import { interruptible } from './agent.mjs';
import { reportStartup } from './windows-startup.mjs';
import { readWindowsVolume } from './windows-volume.mjs';
import { reportFolderUsage, reportLargeFiles } from './pc-large-files.mjs';
import { measureWindowsProcesses, reportProcesses } from './windows-processes.mjs';
import { applyFileThreshold, coverage, documentLookupQuery, evidenceSource, logTools, measured, obligation, partialEvidence,
  compositeGoal, memoryReceipt, retrievalObligation, validCompositeObligations, validMeasurementObligations, validObligations } from './desktop-obligations.mjs';
import { isDeepStrictEqual } from 'node:util';
import { exactKeys, isRecord } from './tool-contract.mjs';
import { reportApps, readWindowsApps } from './windows-apps.mjs';
import { readProjectRuntime } from './trusted-runtime.mjs';
import { probeOllama } from './doctor.mjs';
import { formatDailyReport, formatFileSize, pcMessage } from './pc-cli.mjs';
import { searchKnowledge, clip } from './knowledge/search.mjs';
import { sensitiveRecord, withheldNotice } from './knowledge/sensitive.mjs';
import { memoryFact, memoryInstruction, memorySubject, validChatMatch, validMemoryDraftRecord } from './knowledge/personal-memory.mjs';
import { terminalGuide } from './desktop-plan.mjs';
import { queryKnowledge, knowledgeText } from './knowledge/answer.mjs';
import { explicitWindowsPath } from './desktop-path.mjs';
import { askDeadlineMs, stepLimit, turnBudget } from './desktop-task-state.mjs';
import { windowsTriage } from './task-findings.mjs';
import { knowledgeMinimumMs, modelNotice } from '../models/local-model-profile.mjs';
import { taskFromGoal, taskLookup } from './personal-task-intent.mjs';

const titles = {
  health: 'CPU, RAM và tiến trình', cpu: 'CPU', ram: 'RAM vật lý', processes: 'Tiến trình',
  startup: 'Ứng dụng khởi động', apps: 'Phần mềm đã cài', volume: 'Dung lượng ổ', folder: 'Dung lượng thư mục',
  environment: 'Môi trường phát triển', runtime: 'Runtime của Agent', log: 'Dấu hiệu trong nhật ký',
  memory: 'Ghi chú đã lưu', documents: 'Tài liệu cục bộ', model: 'Chọn đoạn trích bằng Ollama',
  'process-memory': 'RAM tiến trình', 'large-files': 'Tệp lớn',
  analyze: 'Đối chiếu manifest root', map: 'Đối chiếu đường dẫn với map', 'personal-tasks':'Công việc cá nhân'
};
const outcomes = { completed: 'hoàn thành', partial: 'một phần', unavailable: 'thiếu dữ liệu',
  failed: 'lỗi', cancelled: 'đã hủy', 'not-run': 'chưa thực hiện', rejected: 'bị từ chối', blocked: 'bị chặn' };
const good = evidence => ({ status: 'completed', evidence });
const unavailable = evidence => ({ status: 'unavailable', evidence });
const daily = report => ({ status: report.status, evidence: formatDailyReport(report), code: report.code });

async function runtimeText(named = ['node', 'npm'], observed = [], admit = () => true) {
  const parts = [];
  if (named.includes('node')) {
    observed.push('node');
    parts.push('Node.js ' + process.versions.node + ' · ' + process.arch);
  }
  if (named.includes('npm') && admit()) {
    const pair = await readProjectRuntime('.', 'agent');
    if (pair?.npm) observed.push('npm');
    parts.push('npm ' + (pair?.npm ?? 'chưa xác minh') + ' (manifest cạnh runtime Agent)');
  }
  return 'Máy hiện tại · ' + parts.join(' · ') + '.';
}

function taskStatus(steps) {
  if (steps.every(step => step.status === 'completed')) return 'completed';
  if (steps.some(step => ['completed', 'partial'].includes(step.status))) return 'partial';
  return steps.some(step => step.status === 'failed') ? 'failed' : 'unavailable';
}

const parallelLimit = 2;
const taskMs = askDeadlineMs;
const dependencies = { runtime: ['log'], documents: ['log'], model: ['documents'] };
const criteria = { memory: 'Tìm trong đúng phạm vi và báo có hay không có kết quả.', log: 'Nhận diện dấu hiệu có trong đầu vào.',
  documents: 'Có đoạn trích liên quan.', model: 'Có tổng hợp với nguồn xác minh.', volume: 'Có số đo ổ đã chọn.',
  folder: 'Có số đo quan sát cho thư mục đã chọn.',
  analyze:'Có khai báo root và giới hạn coverage để đối chiếu với sự kiện.',
  map:'Có kết quả đối chiếu đường dẫn trong map và giới hạn coverage.',
  'personal-tasks':'Đọc trong đúng bộ lọc hoặc tên công việc đã chỉ định.' };
const windowsChecks = ['ram','cpu'];
const windowsConditional = ['processes','ram-verification','cpu-verification'];
const stopConditions = ['evidence-collected','missing-evidence','budget','deadline','cancelled','state-limit'];

function compiledRead({ id, tool, parameters }, condition = 'scoped-read', basis = []) {
  const title = [titles[tool], parameters.drive ?? parameters.folder ?? parameters.name].filter(Boolean).join(' · ');
  return { id, tool, parameters:{ ...parameters }, title:title + (parameters.sample ? ' · mẫu xác minh' : ''),
    requires:[], condition, criterion:criteria[tool] ?? 'Có số đo đúng đối tượng và tham số.',
    required:true, status:'pending', basis };
}

function validProjectPlan(items, project) {
  if (!validObligations(items) || typeof project.root !== 'string'
    || !(process.platform === 'win32' ? explicitWindowsPath(project.root) : isAbsolute(project.root))
    || /[\p{Cc}\p{Cf}]/u.test(project.root) || project.root.split(/[\\/]/u).some(part => ['.','..'].includes(part))
    || typeof project.bindIdentity !== 'function'
    || project.identity !== null && (typeof project.identity !== 'string'
      || !/^[a-f\d]{24}$/u.test(project.identity) || /^0+$/u.test(project.identity))
    || !exactKeys(project.events, [...new Set(items.map(item => item.parameters.event))])) return false;
  return items.every(({tool,parameters:{event}}) => {
    const binding = project.events[event];
    return tool === 'analyze' ? isRecord(binding) && exactKeys(binding, 'module' in binding ? ['module'] : [])
      && (!('module' in binding) || typeof binding.module === 'string' && /^(?:@[\w.-]+\/)?[\w-][\w.-]*$/u.test(binding.module))
      : tool === 'map' && exactKeys(binding, ['path']) && typeof binding.path === 'string' && !!binding.path;
  });
}

export function compileDesktopPlan(plan, localModel = false) {
  const limits = { steps: stepLimit, parallel: parallelLimit, deadlineMs: taskMs };
  if (Object.hasOwn(plan,'composite')) {
    const focus = Object.hasOwn(plan,'ramView');
    if (!exactKeys(plan,['composite','goal','obligations',...(focus ? ['ramView'] : [])])
      || plan.composite !== true || plan.goal !== compositeGoal || !validCompositeObligations(plan.obligations)
      || focus && (!['available','used'].includes(plan.ramView) || !plan.obligations.some(item => item.tool === 'ram')))
      return { error:'Phạm vi tổng hợp chỉ chấp nhận CPU, RAM, Bộ nhớ cá nhân và Công việc theo yêu cầu.' };
    return { goal:plan.goal, limits, steps:plan.obligations.map(item => compiledRead(item)),
      criterion:'Có kết quả đúng phạm vi cho từng phép đọc.', stop:stopConditions };
  }
  if ((plan.project || plan.adaptive === 'windows-triage') && !plan.obligations)
    return { error:'Kế hoạch thiếu phép kiểm tra cho phạm vi đã chọn.' };
  if (plan.obligations) {
    const adaptive = plan.adaptive === 'windows-triage';
    const valid = plan.personalTask ? !plan.project && !plan.resume && !plan.log && !adaptive
      && validObligations(plan.obligations) && plan.obligations.length === 1 && plan.obligations[0].tool === 'personal-tasks'
      : plan.project ? !adaptive && validProjectPlan(plan.obligations, plan.project)
      : validMeasurementObligations(plan.obligations)
        && (!adaptive || isDeepStrictEqual(plan.obligations, windowsChecks.map(tool => obligation(tool))));
    if (!valid) return { error: 'Hãy chọn tối đa sáu phép kiểm tra có phạm vi hợp lệ.' };
    const steps = plan.obligations.map(item => compiledRead(item));
    const criterion = adaptive ? 'Có mẫu RAM và CPU, cùng bằng chứng bổ sung khi có dấu hiệu cần đối chiếu.'
      : plan.project ? 'Có quan sát hợp lệ cho từng sự kiện đã chọn trong cùng checkout.'
        : 'Có kết quả cho từng phép đo đã chọn.';
    return { goal: plan.goal, limits, steps, criterion, stop:stopConditions,
      scope: plan.project ? { root:plan.project.root, identity:plan.project.identity, events:plan.project.events }
        : plan.obligations, conditional: adaptive ? windowsConditional : [] };
  }
  const proposed = plan.resume ? ['memory'] : plan.log
    ? logTools(plan.log)
    : (plan.topics ?? []).flatMap(topic => topic === 'storage' ? ['volume', 'folder'] : [topic]);
  const ids = [...new Set(proposed)].filter(id => id === 'health' || !proposed.includes('health')
    || !['cpu', 'ram', 'processes'].includes(id));
  if (ids.length > stepLimit) return { error: 'Yêu cầu cần hơn sáu bước. Bạn muốn ưu tiên phần nào?' };
  if (!ids.length || ids.some(id => !Object.hasOwn(titles, id) || !plan.log && ['log', 'runtime', 'documents', 'model'].includes(id))
    || ids.includes('volume') && !/^[A-Z]:$/u.test(plan.drive)
    || ids.includes('folder') && (!explicitWindowsPath(plan.folder ?? '') || /[\p{Cc}\p{Cf}]/u.test(plan.folder))
    || plan.alternate && (plan.folder?.replace(/[.!?]$/u, '') !== plan.alternate || !explicitWindowsPath(plan.alternate))
    || ids.includes('memory') && (!plan.resume || !retrievalObligation('memory', plan)
      || plan.memory?.mode === 'draft' && (!validMemoryDraftRecord(plan.draft) || plan.draft.text !== plan.query
        || plan.draft.category !== plan.memory.category)
      || plan.guide && (plan.memory?.mode !== 'context' || plan.memory.attribute !== 'terminal'
        || !['open-terminal','node-version'].includes(plan.guide)))) {
    return { error: 'Chưa đủ thông tin đã xác thực để chạy kế hoạch. Hãy nêu lại đối tượng và phạm vi.' };
  }
  if (localModel && ids.includes('documents') && ['TypeScript', 'optional dependency'].includes(plan.log.title) && !plan.log.native)
    ids.push('model');
  const steps = ids.map(id => ({
    id, title: id === 'memory' && plan.memory?.mode === 'draft' ? 'Chuẩn bị ghi nhớ' : titles[id],
    requires: dependencies[id] ?? [],
    condition: id === 'model' ? 'verified-reference' : 'scoped-read',
    criterion: criteria[id] ?? 'Có kết quả kiểm tra cho phạm vi đã chọn.',
    parameters: id === 'volume' ? { drive: plan.drive } : id === 'folder'
      ? { folder: plan.folder, ...(plan.alternate && { alternate: plan.alternate }) }
      : id === 'environment' ? { names: plan.named ?? [] }
      : plan.resume || plan.log ? retrievalObligation(id, plan)?.parameters : {},
    status: 'pending'
  }));
  return { goal: plan.goal, limits, steps };
}

export async function runDesktopTask(plan, { localModel, progress = () => {}, signal: callerSignal,
  deadlineMs = taskMs, expires: turnExpires, deadline: turnDeadline, handlers = {}, readers = {},
  required = plan.obligations, budget, now = Date.now, admitState = () => true, admitModelState = admitState,
  probeModerateCpu = true, modelOptions } = {}) {
  const compiled = compileDesktopPlan(plan, localModel);
  if (compiled.error) return { version: 1, status: 'clarify', display: compiled.error };
  const composite = plan.composite === true;
  const auxiliary = plan.resume || plan.log;
  const expected = auxiliary ? compiled.steps.filter(step => step.id !== 'model')
    .map(step => retrievalObligation(step.id, plan)) : plan.obligations;
  required ??= expected;
  if (required && (!validObligations(required) || !isDeepStrictEqual(required, expected)))
    return { version: 1, status: 'failed', code: 'scope-mismatch', display: 'Kế hoạch khác phạm vi đã chọn.' };
  const optional = compiled.steps.some(step => step.id === 'model') ? retrievalObligation('model', plan) : null;
  const adaptive = plan.adaptive === 'windows-triage';
  if (adaptive) required = [...required];
  const budgetMs = Math.min(deadlineMs, taskMs);
  const expiresAt = turnExpires ?? performance.now() + budgetMs;
  const deadline = turnDeadline ?? AbortSignal.timeout(budgetMs);
  const signal = composite && turnDeadline && callerSignal ? callerSignal
    : callerSignal && callerSignal !== deadline ? AbortSignal.any([deadline, callerSignal]) : deadline;
  if (composite) budget ??= turnBudget(null,signal,() => expiresAt - performance.now());
  const steps = compiled.steps;
  let repositoryIdentity = plan.project?.identity;
  let stateLimited = false;
  let references, followUp, observation, folderReport, appsReport, memoryDraft;
  let taskDraft, taskResults, taskClarify;
  const admit = () => !signal.aborted && (!budget || budget.spend());
  const inventory = () => appsReport ??= (admit() ? reportApps(undefined, () => readWindowsApps({ signal })) : Promise.resolve(null));
  const calls = [];
  const repositoryRead = async (parameters, tool) => {
    const operation = obligation(tool, parameters);
    const scope = compiled.scope;
    if (!plan.project || !Object.hasOwn(scope.events, parameters.event))
      return { ...unavailable('Phạm vi repository chưa được ràng buộc.'), code:'scope-mismatch' };
    const project = { root:scope.root, identity:repositoryIdentity, event:parameters.event, ...scope.events[parameters.event] };
    try {
      const read = readers.repository ?? (await import('./repository-tools.mjs')).inspectDiagnosticRepository;
      signal.throwIfAborted();
      const report = await read(project, operation, signal);
      return { ...good('Đã đối chiếu dữ kiện trong cây đã chọn.'), report };
    } catch (error) {
      signal.throwIfAborted();
      return { status:'failed', code:['evidence-conflict','scope-mismatch'].includes(error.code) ? error.code : 'repository-unavailable',
        evidence:'Không thu được bằng chứng ổn định trong phạm vi repository đã chọn.' };
    }
  };
  const run = {
    analyze: parameters => repositoryRead(parameters, 'analyze'),
    map: parameters => repositoryRead(parameters, 'map'),
    health: async () => {
      const report = await checkupPc({}, { signal, readers: readers.checkup, admit });
      const sample = report.measurements.system;
      if (sample.cpu?.status === 'ok' && sample.memory?.status === 'ok') observation = 'CPU ' + sample.cpu.utilizationPercent.toFixed(1)
        + '%, RAM khả dụng ' + formatFileSize(sample.memory.availableBytes) + '.';
      return { ...daily(report), report };
    },
    cpu: async () => {
      const { cpu } = await (readers.diagnose ?? diagnosePc)({ signal, includeOperatingSystem: false, includeMemory: false,
        wait: ms => delay(ms, undefined, { signal }) });
      return cpu?.status === 'ok' && measured(obligation('cpu'),cpu)
        ? { ...good(cpu.utilizationPercent.toFixed(1) + '% bận trong mẫu ' + Math.round(cpu.sampleMs) + ' ms (Windows).'), report:cpu }
        : composite ? unavailable('Không có mẫu CPU hợp lệ từ Windows.') : { ...unavailable(pcMessage(cpu?.code)), code:cpu?.code };
    },
    ram: async () => {
      const { memory } = await (readers.diagnose ?? diagnosePc)({ signal, includeOperatingSystem: false, includeCpu: false });
      if (memory?.status !== 'ok' || !measured(obligation('ram'),memory)) return composite
        ? unavailable('Không có mẫu RAM hợp lệ từ Windows.') : { ...unavailable(pcMessage(memory?.code)), code:memory?.code };
      const used = formatFileSize(memory.usedBytes), available = formatFileSize(memory.availableBytes);
      const amount = plan.ramView === 'available' ? 'Còn khả dụng ' + available
        : plan.ramView === 'used' ? 'Đang dùng ' + used : 'Đang dùng ' + used + ', còn khả dụng ' + available;
      const usage = plan.memoryAssessment === 'usage'
        ? ' RAM khả dụng còn ' + (100 * memory.availableBytes / memory.totalBytes).toFixed(1) + '% trong mẫu. '
          + 'Ứng dụng nền, bộ nhớ đệm và Windows đều có thể dùng RAM. Đóng góp của từng nguồn chưa được xác minh.' : '';
      return { ...good(amount + ' trên tổng ' + formatFileSize(memory.totalBytes) + ' (Windows).' + usage), report:memory };
    },
    processes: async () => {
      const report = await reportProcesses(() => (readers.processes ?? measureWindowsProcesses)({ signal }));
      const result = daily(report);
      const top = report.topMemory?.[0];
      if (plan.memoryAssessment === 'ranking' && ['completed','partial'].includes(report.status) && top?.name
        && Number.isSafeInteger(top.workingSetBytes) && top.workingSetBytes >= 0) {
        result.evidence += '\nTrong các tiến trình đã đo, ' + top.name + ' (PID ' + top.pid + ') có working set lớn nhất, '
          + formatFileSize(top.workingSetBytes) + '. Nếu đây là ứng dụng bạn nhận biết và đang để không, hãy lưu công việc rồi đóng qua cửa sổ ứng dụng. '
          + 'Mẫu này chưa xác minh ứng dụng gây chậm máy.';
      }
      return { ...result, report };
    },
    startup: async () => {
      const report = await (readers.startup ?? reportStartup)({ signal });
      return { ...daily(report), report };
    },
    apps: async () => {
      const report = await inventory();
      return report ? { ...daily(report), report } : unavailable('Không còn ngân sách đọc danh sách phần mềm.');
    },
    'process-memory': async ({ name }) => {
      const report = await (readers.processes ?? measureWindowsProcesses)({ processName: name, signal });
      return { status: report.status, report, evidence: report.code ? pcMessage(report.code)
        : name + ' · ' + report.matched + ' tiến trình, RAM resident riêng ' + formatFileSize(report.privateBytes)
          + ', working set ' + formatFileSize(report.workingSetBytes) + '.' };
    },
    volume: async ({ drive }) => {
      const volume = await (readers.volume ?? readWindowsVolume)(drive, { signal });
      return { report: { drive, ...volume }, ...(volume.status === 'ok' ? good('Ổ ' + drive + ' còn trống ' + formatFileSize(volume.freeBytes)
        + ' trên ' + formatFileSize(volume.totalBytes) + ' (Windows).')
        : { ...unavailable('Ổ ' + drive + ' · ' + pcMessage(volume.code)), code: volume.code }) };
    },
    folder: async ({ folder, alternate }) => {
      const read = readers.folder ?? reportFolderUsage;
      let selectedFolder = folder;
      let report = await read(selectedFolder, { signal });
      if (['directory-unavailable', 'directory-not-found'].includes(report.code) && alternate) {
        signal.throwIfAborted();
        if (budget && !budget.spend()) return { ...daily(report), report, selectedFolder };
        selectedFolder = alternate;
        report = await read(selectedFolder, { signal });
      }
      folderReport = report;
      const result = { ...daily(report), report, selectedFolder };
      if (result.code) result.evidence += '\nMã lỗi · ' + result.code;
      if (plan.goalBytes && Number.isSafeInteger(folderReport.observedBytes)) {
        result.evidence += '\nMục tiêu của bạn là ' + formatFileSize(plan.goalBytes)
          + '. Phần đã đo ' + (folderReport.observedBytes < plan.goalBytes ? 'thấp hơn' : 'đạt')
          + ' mức này. Dung lượng có thể thu hồi cần xác minh riêng.';
      }
      return result;
    },
    'large-files': async ({ folder, alternate, thresholdBytes }) => {
      const read = readers.largeFiles ?? reportLargeFiles;
      let selectedFolder = folder;
      let report = await read(selectedFolder, { signal });
      if (['directory-unavailable','directory-not-found'].includes(report.code) && alternate) {
        signal.throwIfAborted();
        if (budget && !budget.spend()) return { ...daily(report), report: applyFileThreshold(report, thresholdBytes), selectedFolder };
        selectedFolder = alternate;
        report = await read(selectedFolder, { signal });
      }
      report = applyFileThreshold(report, thresholdBytes);
      return { ...daily(report), report, selectedFolder };
    },
    runtime: async () => {
      let evidence = await runtimeText(undefined, undefined, admit);
      if (plan.log.native) evidence += '\nABI module của runtime Agent · ' + process.versions.modules + '. So với ABI của binary và log trước khi kết luận.';
      if (plan.log.title === 'util.isDate') evidence += '\nKiểm tra trực tiếp trong Agent · typeof util.isDate = ' + typeof util.isDate + '.';
      if (plan.log.runtime) evidence += '\nĐối chiếu · log ghi Node ' + plan.log.runtime + ', máy đang chạy Agent bằng Node '
        + process.versions.node + '. Phiên bản của tiến trình lỗi cần lấy từ chính lần chạy đó.';
      return { ...good(evidence), report: { status: 'ok', scope: 'agent', node: process.versions.node } };
    },
    environment: async ({names}) => {
      const named = names?.length ? names : ['node', 'npm', 'python', 'git', 'ollama'];
      const lines = [];
      const observed = [];
      if (named.some(name => ['node', 'npm'].includes(name))) {
        const runtime = await runtimeText(named, observed, admit);
        lines.push(runtime);
      }
      if (named.some(name => ['python', 'git'].includes(name))) {
        signal.throwIfAborted();
        const apps = await inventory();
        for (const tool of (apps?.development.tools ?? []).filter(tool => named.includes(tool.name.toLowerCase()))) {
          if (apps.status === 'completed') observed.push(tool.name.toLowerCase());
          lines.push(tool.name + ' · Registry Windows · '
            + (tool.registered ? tool.evidence.map(entry => entry.version || 'chưa rõ phiên bản').join(', ') : 'chưa thấy bản đăng ký'));
        }
      }
      if (named.includes('ollama') && admit()) {
        signal.throwIfAborted();
        const ollama = await probeOllama(undefined, undefined, signal);
        if (ollama === 'ready') observed.push('ollama');
        lines.push('Ollama cục bộ · ' + ollama);
      }
      const status = named.every(name => observed.includes(name)) ? 'completed' : observed.length ? 'partial' : 'unavailable';
      return { status, report:{status,observed}, evidence: lines.join('\n') };
    },
    log: async () => ({ status: plan.log.unresolved ? 'partial' : 'completed',
      report: { status: 'ok', signature: plan.log.signature, query: plan.log.query, inputDigest: plan.log.inputDigest },
      evidence: plan.log.display + (plan.log.unresolved ? '\nMột phần yêu cầu còn thiếu bằng chứng hoặc cần được gửi riêng.' : '') }),
    'personal-tasks': async (parameters, signal) => {
      const read = readers.personalTasks ?? (await import('./personal-task-store.mjs')).readTasks;
      const result = await taskLookup(parameters,read,{ now,signal,composite });
      if (!result) return unavailable('Kết quả đọc không khớp hợp đồng Công việc.');
      if (composite) return { evidence:result.evidence, status:result.clarify ? 'partial'
        : result.withheld ? 'unavailable' : 'completed',
        report:{ status:'ok', ...parameters,matches:result.taskResults.matches }, details:result.taskResults.tasks };
      ({ taskResults,taskDraft,clarify:taskClarify } = result);
      return { ...good(result.evidence), report:{ status:'ok', ...parameters,matches:taskResults.matches } };
    },
    memory: async (parameters, signal) => {
      const { scope, mode, category, attribute } = parameters;
      const expected = memoryReceipt(parameters);
      const { matches, withheld, limited, retrieval } = await (readers.memory ?? searchKnowledge)({ ...expected, limit:3, signal });
      signal.throwIfAborted();
      const retrievedAt = now();
      if (!isDeepStrictEqual(retrieval, expected) || !Array.isArray(matches) || matches.length > 3
        || composite && (typeof limited !== 'boolean' || withheld !== undefined && (!Number.isSafeInteger(withheld) || withheld < 0))
        || matches.some(match => !match || match.scope !== scope || (mode || composite) && !validChatMatch(match, scope, mode, category, retrievedAt)
          || !mode && sensitiveRecord({ ...match, text:match.excerpt }))
        || composite && new Set(matches.map(match => match.id)).size !== matches.length)
        return unavailable('Kết quả truy xuất không khớp truy vấn hoặc phạm vi Bộ nhớ.');
      const report = { status: 'ok', ...retrieval, matches: matches.length,
        noteIds: matches.map(match => match.id), outcome: matches.length ? 'found' : limited ? 'limited' : 'not-found' };
      if (plan.personalTask && attribute === 'task-goal') {
        const result = taskFromGoal(matches,parameters.query,limited);
        taskDraft = result.taskDraft;
        taskClarify = result.clarify;
        return { ...good(result.evidence), report };
      }
      if (mode === 'draft') {
        const candidates = matches.map(({ id, updatedAt:revision, title, relation }) => ({ id, revision, title, relation }));
        memoryDraft = { record:plan.draft, candidates };
        const related = candidates.map(item => (item.relation === 'duplicate' ? 'Nội dung trùng'
          : item.relation === 'conflict' ? 'Khác giá trị cùng thuộc tính' : 'Có thể liên quan') + ' · ' + item.title);
        return { ...good(['Bản nháp · Chưa lưu', plan.draft.title, plan.draft.text, ...related,
          'Bấm “Xem bản nháp…”, rồi bấm “Lưu ghi nhớ” trong hộp thoại để xác nhận.', limited && 'Danh sách ứng viên đã được giới hạn.',
          withheldNotice(withheld, 'ghi chú trong kho')].filter(Boolean).join('\n')), report };
      }
      if (!matches.length) {
        if (!mode && !composite) followUp = { wait: 'previous' };
        return { status: limited || composite && withheld ? 'unavailable' : 'completed', report,
          evidence: [limited && composite ? 'Giới hạn truy xuất chưa cho phép xác nhận kết quả Bộ nhớ.'
            : 'Chưa thấy ghi chú đủ liên quan trong phần có thể hiển thị. Hãy thử tên hoặc từ khóa khác.',
            withheldNotice(withheld, 'ghi chú trong kho')].filter(Boolean).join('\n') };
      }
      if (!composite && !mode && matches.length === 1 && !memoryInstruction(matches[0].title) && !memoryInstruction(matches[0].excerpt)) {
        const title = matches[0].title.toLowerCase();
        const topic = /cpu|ram|tiến trình/.test(title) ? 'health' : /dung lượng/.test(title) ? 'storage'
          : /môi trường/.test(title) ? 'environment' : /khởi động/.test(title) ? 'startup' : null;
        if (topic) followUp = { wait: 'resume-topic', topic };
      }
      const excerpts = matches.map(match => match.title + ' · ' + match.updatedAt.slice(0, 10) + ' · '
        + (match.verification === 'unverified' ? 'chưa kiểm chứng' : 'đã đối chiếu trước đây')
        + '\n' + match.excerpt + '\nNguồn · ' + match.source);
      const details = composite ? matches.map(match => memoryFact(match.excerpt))
        .filter(fact => fact?.attribute === 'deadline' && (!mode || attribute === 'deadline' && fact.subject === parameters.query)) : undefined;
      if (mode) {
        const facts = matches.map(match => memoryFact(match.excerpt)).filter(fact => fact?.attribute === attribute);
        const conflict = facts.some(fact => fact.value && facts.some(other =>
          fact.subject === other.subject && other.value && fact.value !== other.value));
        const guidance = plan.guide && !limited && matches.length === 1 && facts.length === 1
          ? terminalGuide(facts[0].value, plan.guide) + ' Dựa trên sở thích đã lưu.' : '';
        const choice = conflict ? 'Các ghi chú ghi giá trị khác nhau cho cùng một thuộc tính. Bạn muốn dùng ghi chú nào?'
          : matches.length > 1 || limited ? 'Có nhiều ghi chú phù hợp. Hãy chọn ghi chú cần đối chiếu.' : '';
        const caveat = composite ? '' : attribute === 'deadline' ? 'Đây là hạn đã lưu. Hãy xác nhận hạn đang áp dụng.'
          : attribute === 'environment' ? 'Đây là phiên bản đã lưu. Đo môi trường hiện tại để kiểm tra phiên bản đang dùng.' : '';
        return { status:choice ? 'partial' : 'completed', report, details,
          evidence:[guidance, choice, ...excerpts, caveat, withheldNotice(withheld, 'ghi chú trong kho')].filter(Boolean).join('\n\n') };
      }
      return { status:composite && limited ? 'partial' : 'completed', report, details,
        evidence:[...excerpts, composite && limited && 'Kết quả Bộ nhớ đã được giới hạn.',
          withheldNotice(withheld, 'ghi chú trong kho')].filter(Boolean).join('\n\n') };
    },
    documents: async ({ query }) => {
      const result = await (readers.documents ?? queryKnowledge)(query, { signal });
      if (result.query !== query || result.lookupQuery !== documentLookupQuery(query))
        return unavailable('Kết quả tài liệu không khớp truy vấn.');
      references = result;
      return { status: result.matches.length ? 'completed' : 'unavailable', evidence: knowledgeText(result),
        report: { status: 'ok', query: result.query, matches: result.matches.length } };
    },
    model: async ({ query }, signal, admit) => {
      const result = await queryKnowledge(query, { synthesize:true, references, signal, admit,
        modelOptions:{ ...modelOptions, remaining:() => expiresAt - performance.now(), onResourceBlock:budget?.blockModel },
        synthesisQuestion: 'Theo tài liệu, cần kiểm tra gì cho lỗi ' + query + '?' });
      const evidence = knowledgeText({ ...result, matches: [], limited: false, withheld: 0, withheldInstructions: 0 });
      if (result.status === 'selection') return { status: 'partial', evidence,
        report: { status:'ok', query:result.query, matches:result.selection.references.length, ...result.selection } };
      if (result.status === 'model-unavailable') return { status: 'failed', evidence, code: result.code };
      return unavailable(evidence || 'Chưa đủ bằng chứng để đề xuất đoạn trích.');
    }
  };

  const outline = steps.map(step => step.title).join(' → ');
  if (steps.length > 1) progress('plan:' + outline);
  async function collect(step) {
    const start = performance.now();
    if (signal.aborted || performance.now() >= expiresAt) {
      Object.assign(step, { status:'not-run', code:signal.reason?.name === 'TimeoutError' || performance.now() >= expiresAt
        ? 'task-timeout' : 'task-cancelled', evidence:'Đã hết thời gian hoặc tác vụ đã dừng.' });
      return;
    }
    progress('step:' + step.title);
    let call;
    try {
      const tool = step.tool ?? step.id;
      const handler = composite ? undefined : handlers[tool];
      const operation = obligation(tool, step.parameters);
      if (required && !required.some(item => isDeepStrictEqual(item, operation)) && !isDeepStrictEqual(optional, operation))
        throw Error('scope-mismatch');
      if (stateLimited || !admitState(operation)) {
        stateLimited = true;
        Object.assign(step, {status:'not-run',code:'task-state-limit',evidence:'Phiên không còn đủ chỗ lưu dữ kiện cần thiết.'});
        return;
      }
      const ownsReads = tool === 'log' || !handler && ['health','environment','apps','runtime'].includes(tool);
      const canModel = () => !signal.aborted && expiresAt - performance.now() >= knowledgeMinimumMs
        && (!budget || budget.canDispatchModel('model', knowledgeMinimumMs));
      if (tool === 'model' ? !canModel() : budget && (!budget.canSpend('step') || !ownsReads && !budget.canSpend())) {
        const modelDeadline = tool === 'model' && expiresAt - performance.now() < knowledgeMinimumMs;
        Object.assign(step, { status:'not-run', code:modelDeadline ? 'ollama-deadline' : 'task-budget',
          evidence:modelDeadline ? modelNotice('ollama-deadline') : 'Đã hết ngân sách cho bước này.' });
        return;
      }
      if (tool !== 'model' && budget && (!budget.spend('step') || !ownsReads && !budget.spend())) {
        Object.assign(step, { status: 'not-run', code: 'task-budget', evidence: 'Không còn ngân sách để bắt đầu phép kiểm tra.' });
        return;
      }
      call = { operation, step: step.id, source: evidenceSource(tool) };
      const admitModel = () => {
        if (!canModel() || !admitModelState(operation) || budget && !budget.dispatchModel('model', knowledgeMinimumMs)) return false;
        if (required) calls.push(call);
        return true;
      };
      if (required && tool !== 'model') calls.push(call);
      step.source = call.source;
      const result = await interruptible(() => {
        if (tool === 'model' && handler && !admitModel()) return unavailable(modelNotice('ollama-admission'));
        return (handler ?? run[tool])(step.parameters, signal, admitModel);
      }, signal);
      if (performance.now() >= expiresAt) throw Error('task-timeout');
      const validEvidence = required && (result.status === 'completed' && measured(operation, result.report, result.selectedFolder)
        || result.status === 'partial' && partialEvidence(operation, result.report, result.selectedFolder));
      const hasEvidence = ['completed','partial'].includes(result.status);
      const invalid = !Object.hasOwn(outcomes,result.status) || required && hasEvidence && !validEvidence;
      const identity = validEvidence && plan.project && result.report.identity;
      const conflict = identity && (repositoryIdentity && repositoryIdentity !== identity || /^0+$/u.test(identity));
      const status = call.status = conflict ? 'failed' : invalid ? 'unavailable' : result.status;
      if (validEvidence && !conflict) {
        call.report = result.report;
        if (['health','ram','cpu'].includes(tool)) call.observedAt = now();
        if (composite && result.details) call.details = result.details;
        call.selectedFolder = result.selectedFolder;
        if (identity && !repositoryIdentity) {
          plan.project.bindIdentity(identity);
          repositoryIdentity = identity;
        }
      } else if (invalid && tool === 'folder') folderReport = undefined;
      const code = conflict ? 'evidence-conflict' : invalid ? 'insufficient-evidence' : result.code;
      Object.assign(step, { status, ...(code && {code}), evidence:clip(conflict ? 'Danh tính checkout không khớp phiên.'
        : invalid ? 'Thiếu bằng chứng đúng phạm vi.' : result.evidence ?? 'Chưa có bằng chứng.',3400) });
    } catch {
      step.status = signal.aborted && !deadline.aborted ? 'cancelled' : 'failed';
      if (call) call.status = step.status;
      if (signal.aborted || performance.now() >= expiresAt)
        step.code = signal.reason?.name === 'TimeoutError' || performance.now() >= expiresAt ? 'task-timeout' : 'task-cancelled';
      step.evidence = signal.aborted ? 'Bước đã dừng trước khi có kết quả.'
        : composite ? 'Không thể truy cập nguồn trong lượt này.' : 'Lỗi khi lấy dữ liệu.';
    }
    step.elapsedMs = Math.round(performance.now() - start);
    progress('done:' + step.title + ' · ' + outcomes[step.status]
      + (plan.personalTask || composite ? '' : ' · ' + clip(step.evidence.split('\n')[0], 120)));
  }
  const byId = new Map(steps.map(step => [step.id, step]));
  const active = new Set();
  while (steps.some(step => step.status === 'pending') || active.size) {
    const ready = steps.filter(step => step.status === 'pending'
      && step.requires.every(id => !['pending','running'].includes(byId.get(id)?.status)));
    for (const step of ready) {
      if (step.condition === 'verified-reference' && !references?.matches.some(match => match.verification !== 'unverified')) {
        steps.splice(steps.indexOf(step), 1);
      } else if (!step.requires.every(id => {
        const dependency = byId.get(id);
        return dependency?.status === 'completed' || id === 'log' && dependency?.status === 'partial';
      })) {
        Object.assign(step, { status: 'not-run', code: 'dependency-unavailable', evidence: 'Bước cần dữ liệu từ phép kiểm tra trước.' });
      }
    }
    const parallel = adaptive || plan.project && !repositoryIdentity ? 1 : parallelLimit;
    for (const step of ready.filter(step => steps.includes(step) && step.status === 'pending').slice(0, parallel - active.size)) {
      step.status = 'running';
      const job = collect(step).finally(() => active.delete(job));
      active.add(job);
    }
    if (active.size) await Promise.race(active);
    else if (!ready.length) break;
    if (adaptive && !active.size && !signal.aborted && !stateLimited && steps.length < stepLimit
      && !steps.some(step => ['pending','not-run'].includes(step.status))) {
      const assessment = windowsTriage(calls, probeModerateCpu);
      if (compiled.conditional.includes(assessment.next)) {
        const [tool, sample] = assessment.next.split('-');
        const operation = obligation(tool, sample ? {sample} : {});
        if (!byId.has(operation.id)) {
          const step = compiledRead(operation, sample ? 'verify-conflicting-samples' : 'discriminate-hypotheses', assessment.basis);
          required.push(operation);
          byId.set(step.id, step);
          steps.push(step);
        }
      }
    }
  }

  const folder = steps.find(step => (step.tool ?? step.id) === 'folder' && step.status !== 'completed') ?? steps.find(step => step.id === 'folder');
  const volume = steps.find(step => (step.tool ?? step.id) === 'volume');
  let next;
  if (folder && folder.status !== 'completed' && !Number.isSafeInteger(folderReport?.observedBytes)) {
    followUp = { wait: 'plan-folder', topics: ['folder'], drive: plan.drive ?? '', ...(plan.goalBytes && { goalBytes: plan.goalBytes }) };
    next = 'Nhập đường dẫn thư mục khác để đo lại.';
  } else if (folderReport?.files?.length) {
    next = 'Đối chiếu các tệp lớn với mục đích sử dụng trước khi quyết định xử lý.';
  } else if (plan.offerFolder && volume?.status === 'completed') {
    followUp = { wait: 'plan-folder', topics: ['folder'], drive: plan.drive, ...(plan.goalBytes && { goalBytes: plan.goalBytes }) };
    next = (plan.goalBytes ? 'Mục tiêu bạn nêu là ' + formatFileSize(plan.goalBytes) + '. ' : '')
      + 'Nhập đường dẫn thư mục để tìm tệp lớn.';
  } else if (volume && volume.status !== 'completed') {
    followUp = { wait: 'plan-folder', topics: [plan.offerFolder ? 'space-goal' : 'volume'], drive: '',
      ...(plan.goalBytes && { goalBytes: plan.goalBytes }) };
    next = 'Nhập ký tự ổ cục bộ để đo lại.';
  }
  if (followUp?.wait === 'resume-topic') next = 'Gõ “Đồng ý” nếu bạn muốn đo lại bằng dữ liệu hiện tại.';
  if (plan.log && !plan.log.system) {
    const { signature, runtime, exit, dependency } = plan.log;
    const facts = [signature, runtime && 'Node ' + runtime, exit && 'exit code ' + exit,
      dependency && 'node_modules/' + dependency].filter(Boolean).join(' ').slice(0, 220);
    followUp = { wait: 'log-detail', facts };
    next = 'Bạn có thể bổ sung phiên bản Node, mã thoát hoặc dòng node_modules/ của lần chạy lỗi.';
  }
  const validated = required && coverage(optional && calls.some(call => isDeepStrictEqual(call.operation, optional))
    ? [...required, optional] : required, calls);
  for (const item of validated?.obligations ?? []) {
    const step = byId.get(item.step ?? item.id);
    if (step?.code) item.code = step.code;
  }
  const reasoning = adaptive ? windowsTriage(calls, probeModerateCpu) : null;
  const deadlineConflict = composite && conflictingDueDate(calls);
  const status = callerSignal?.aborted && callerSignal.reason?.name !== 'TimeoutError'
    ? 'cancelled' : (adaptive || deadlineConflict) && validated?.status === 'completed' ? 'partial' : validated?.status ?? taskStatus(steps);
  const criterion = compiled.criterion ?? (plan.log ? 'Có dấu hiệu và căn cứ cho phép kiểm tra tiếp theo.'
    : plan.resume ? criteria.memory : 'Có kết quả cho ' + plan.goal + '.');
  const completion = (adaptive || plan.project) && {
    evidence:validated.status === 'completed' ? 'complete' : 'incomplete', cause:'unverified',
    stop:status === 'cancelled' ? 'cancelled' : deadline.aborted || budget?.reason === 'time-budget' ? 'deadline'
      : stateLimited ? 'state-limit' : ['step-budget','read-budget'].includes(budget?.reason) ? 'budget'
        : validated.status === 'completed' ? 'evidence-collected' : 'missing-evidence'
  };
  const display = [
    ...(status === 'cancelled' ? ['Đã hủy yêu cầu. Phép đọc hệ điều hành đang chờ có thể trả về sau.'] : []),
    ...(steps.length > 1 ? ['Kết quả · ' + outcomes[status]] : []),
    ...(composite ? compositeDisplay(steps,calls) : steps.map(step =>
      step.title + (step.status === 'completed' ? '' : ' · ' + outcomes[step.status]) + '\n' + step.evidence)),
    deadlineConflict && 'Hạn trong Bộ nhớ khác hạn trong Công việc cho cùng một tên. Hãy xác nhận hạn đang áp dụng.',
    next, reasoning && [reasoning.observed, 'Nguyên nhân máy chậm chưa được xác minh.', reasoning.recommendation].join('\n')
  ].filter(Boolean).join('\n\n');
  const useful = steps.find(step => ['volume', 'environment', 'ram', 'cpu'].includes(step.id) && step.status === 'completed');
  const summary = [plan.goal, 'Kết quả · ' + outcomes[status], observation ?? useful?.evidence.split('\n')[0],
    plan.log?.display, next].filter(Boolean).join('\n');
  return { version: 1, status:status === 'completed' && taskClarify ? 'clarify' : status, display,
    ...(followUp && status !== 'cancelled' && { followUp }),
    ...(stateLimited && { code:'task-state-limit' }),
    result: { goal: plan.goal, criterion, limits: compiled.limits, ...(reasoning && { reasoning }), ...(completion && {completion}),
      steps: steps.map(({ id, title, status, source, code, basis, elapsedMs, evidence }) =>
        ({ id, title, status, source, code, ...(basis?.length && {basis}), elapsedMs, evidence:clip(evidence,720) })),
      ...(validated && { obligations: validated.obligations, calls: calls.map(({ operation, source, status, report, selectedFolder, observedAt }) =>
        ({ operation, source, status, ...(selectedFolder && {selectedFolder}), ...(report && observedAt && {observedAt}),
          observation: boundedObservation(operation.tool, report) })) }),
      ...(memoryDraft && !signal.aborted && performance.now() < expiresAt && status === 'completed' && { memoryDraft }),
      ...(taskDraft && !signal.aborted && performance.now() < expiresAt && status === 'completed' && { taskDraft }),
      ...(taskResults && !signal.aborted && performance.now() < expiresAt && status === 'completed' && { taskResults }),
      ...(!composite && !adaptive && !plan.project && !plan.resume && !plan.personalTask && ['completed', 'partial'].includes(status)
        && { experience: { title: clip(plan.goal, 150), text: clip(summary, 1800) } }) } };
}

function conflictingDueDate(calls) {
  const saved = calls.find(call => call.operation.tool === 'memory')?.details;
  const tasks = calls.find(call => call.operation.tool === 'personal-tasks')?.details;
  return saved?.some(fact => tasks?.some(task => fact.value !== task.dueDate
    && fact.subject === memorySubject(task.title)));
}

function compositeDisplay(steps, calls) {
  const sections = new Map();
  for (const { id,tool,title,status,evidence } of steps) {
    const heading = tool === 'memory' ? 'Bộ nhớ · Thông tin đã lưu' : tool === 'personal-tasks'
      ? 'Công việc · Trạng thái cục bộ' : 'PC · Số đo Windows hiện tại';
    const measuredAt = calls.find(call => call.step === id)?.observedAt;
    const pc = tool === 'cpu' || tool === 'ram';
    const line = [pc && title, status !== 'completed' && outcomes[status],
      measuredAt && new Date(measuredAt).toISOString()].filter(Boolean).join(' · ');
    sections.set(heading,[...(sections.get(heading) ?? []),[line,evidence].filter(Boolean).join('\n')]);
  }
  return [...sections].map(([heading,items]) => [heading,...items].join('\n'));
}

function boundedObservation(tool, report) {
  if (!report) return null;
  if (['analyze','map'].includes(tool)) {
    const { status, event, coverage, pathObserved, pathCandidate, manifest, nodeEngine, declaredIn,
      dependencyNamesFiltered, lockfileObserved } = report;
    return { status, event, coverage, ...(tool === 'map' ? { pathObserved, pathCandidate }
      : { manifest, nodeEngine, declaredIn, dependencyNamesFiltered, lockfileObserved }) };
  }
  if (tool === 'health') {
    const system = report.measurements?.system;
    return { status: report.status, measurements: { system: {
      cpu: boundedObservation('cpu', system?.cpu), memory: boundedObservation('ram', system?.memory)
    } } };
  }
  const fields = {
    volume: ['drive','freeBytes','totalBytes'], folder: ['directory','drive','interpretation','observedBytes'],
    'process-memory': ['processName','matched','privateBytes','workingSetBytes'],
    cpu: ['sampleMs','utilizationPercent'], ram: ['usedBytes','availableBytes','totalBytes'],
    apps: ['registryRecords'], startup: ['observed'], processes: ['logicalProcessors'], environment: ['observed'],
    'large-files': ['directory','drive','interpretation','thresholdBytes'],
    memory: ['scope','query','recall','mode','category','attribute','matches','noteIds','outcome'], log: ['signature','query','inputDigest'],
    runtime: ['scope','node'], documents: ['query','matches'], model: ['query','matches'], 'personal-tasks':['action','matches']
  };
  return { status: report.status, ...Object.fromEntries((fields[tool] ?? []).filter(k => k in report).map(k => [k,report[k]])),
    ...(tool === 'large-files' && Array.isArray(report.files) && { sizes: report.files.map(f => f.bytes) }) };
}
