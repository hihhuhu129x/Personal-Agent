import { activeDesktopContext, contextChange, desktopContext, desktopMetric, expandHealth, validDesktopContext } from './desktop-context.mjs';
import { missingGithubProject, routeDesktopQuestion, routeFileQuestion, routeFolderFileQuestion, routeGithubReview, validFollowUp } from './desktop-conversation.mjs';
import { checkoutContinuation, continuationScope, noteKeywordReply, planPersonalMemory, planPersonalRequest, planQuestion, storagePlan, validPlanWait, windowsSlowRequest, windowsTriagePlan } from './desktop-plan.mjs';
import { ramRequestView, resolveCompositeRequest } from './desktop-composite.mjs';
import { explicitWindowsPath, folderSelection } from './desktop-path.mjs';
import { blockedPcRequest, desktopInstructionRisk, normalizePcQuestion, plainPcRequest, rulePcIntent } from './pc-intent.mjs';
import { diagnosticQuestion, inspectLog, projectProblem, suppliedDiagnosis, technicalError } from './problem-diagnosis.mjs';
import { sensitiveKnowledge } from './knowledge/sensitive.mjs';
import { environmentNames, exclusionTargets, lookupClauses, parseMeasurementClauses } from './desktop-clauses.mjs';
import { logTools, obligation, retrievalObligation } from './desktop-obligations.mjs';
import { knowledgeObligations } from './knowledge/answer.mjs';

const directTargets = {
  storage: ['volume'], 'folder-usage': ['folder'], 'large-files': ['large-files'],
  'cpu-ram': ['cpu', 'ram'], checkup: ['health'], processes: ['processes'], apps: ['apps'],
  startup: ['startup'], 'process-memory': ['process-memory'], 'repository-review': ['repository']
};
const preconditions = {
  drive: 'drive', folder: 'folder', 'large-files': 'file-scope', process: 'process', repository: 'checkout',
  model: 'confirmation', 'plan-folder': 'scope', previous: 'note-keyword', 'resume-topic': 'confirmation',
  'log-detail': 'error-evidence', 'gpu-read': 'confirmation'
};
const ready = (intent, scope = {}) => ({ status: 'ready', intent, ...scope });
const clarify = display => ({ status: 'clarify', display });
const refused = (code, display) => ({ status: 'rejected', code, display });
const kindOf = targets => targets.length > 1 ? 'multi-system' : 'system';

function result(intent, reason, detail = {}) {
  const { route, plan, targets = [], excluded = [], technical, origin } = detail;
  const scope = {
    ...((route?.drive || plan?.drive) && targets.includes('volume') && { drive: route?.drive || plan.drive }),
    ...((route?.path || plan?.folder) && { folder: route?.path || plan.folder }),
    ...((route?.alternate || plan?.alternate) && { alternate: route?.alternate || plan.alternate })
  };
  const parameters = {
    ...(Number.isSafeInteger(route?.thresholdBytes) && { thresholdBytes: route.thresholdBytes }),
    ...((route?.goalBytes || plan?.goalBytes) && { goalBytes: route?.goalBytes || plan.goalBytes }),
    ...(route?.name && { processName: route.name }),
    ...(plan?.named?.length && { names: plan.named })
  };
  const wait = (route ?? plan)?.followUp?.wait;
  const obligations = detail.obligations ?? (plan?.obligations ? structuredClone(plan.obligations) : targets.map(tool => obligation(tool,
    tool === 'volume' ? { drive: scope.drive } : ['folder','large-files'].includes(tool)
      ? { folder: scope.folder, ...(scope.alternate && { alternate: scope.alternate }),
        ...(tool === 'large-files' && parameters.thresholdBytes !== undefined && { thresholdBytes: parameters.thresholdBytes }) }
      : tool === 'process-memory' ? { name: parameters.processName } : tool === 'environment'
        ? {names:parameters.names ?? ['node','npm','python','git','ollama']} : {})).filter(Boolean));
  return { intent, reason, targets, scope, parameters, obligations, constraints: { readOnly: true, excluded },
    missing: wait ? [preconditions[wait]] : [], ...(route && { route }), ...(plan && { plan }),
    ...(technical && { technical }), ...(origin && { origin }) };
}

function fromRoute(route, reason, origin, excluded) {
  if (route.status !== 'ready') return result(route.status === 'rejected' ? 'blocked' : 'clarification', reason, { route, origin });
  const targets = directTargets[route.intent] ?? [];
  const intent = ['folder-usage', 'large-files', 'repository-review'].includes(route.intent)
    ? route.intent : 'system';
  return result(intent, reason, { route, targets, origin, excluded });
}

function fromPlan(plan, reason, excluded = [], origin) {
  if (plan.status) return result(plan.status === 'rejected' ? 'blocked' : 'clarification', reason, { plan, excluded, origin });
  const targets = plan.resume ? ['memory'] : plan.log ? ['log'] : [...new Set(plan.topics)];
  const intent = plan.resume ? 'memory' : plan.log ? 'log' : kindOf(targets);
  const obligations = plan.resume ? [retrievalObligation('memory', plan)]
    : plan.log ? logTools(plan.log).map(tool => retrievalObligation(tool, plan)) : undefined;
  return result(intent, reason, { plan, targets, excluded, origin, obligations });
}

function englishQuestion(question) {
  const input = question.trim();
  const file = /^(?:please )?(?:find|list|show) (?:the )?files (?:larger than|over|bigger than) (.+?) (?:in|on|under) (?:(?:the )?(drive|folder) )?(.+)$/iu.exec(input);
  if (file) return 'tim tep lon hon ' + file[1] + (file[2]?.toLowerCase() === 'drive' ? ' trong o ' : ' trong thu muc ') + file[3];
  const disk = /^(?:show(?: me)? |check )?(?:free (?:disk )?space|available space) (?:on|for) (?:drive )?([a-z]):?[.!?]?$/iu.exec(input);
  if (disk) return 'xem dung luong o ' + disk[1];
  const folder = /^(?:how (?:large|big) is|measure|show(?: me)? the size of) (?:the )?folder (.+)$/iu.exec(input);
  if (folder) return 'dung luong thu muc ' + folder[1];
  const tools = /^(?:please )?(?:check|measure|show(?: me)?|list|inspect) (.+)$/u.exec(normalizePcQuestion(input));
  if (!tools) return question;
  const names = { cpu: 'CPU', processor: 'CPU', ram: 'RAM', memory: 'RAM', 'physical memory': 'RAM', processes: 'tien trinh',
    'running processes': 'tien trinh', 'installed apps': 'phan mem da cai', 'installed software': 'phan mem da cai',
    'system health': 'tinh trang may tinh' };
  const targets = tools[1].split(/, *(?:and )?| and /u).map(name => Object.hasOwn(names, name) ? names[name] : null);
  return targets.every(Boolean) ? 'xem ' + targets.join(' va ') : question;
}

function reorderedMetrics(question) {
  const text = normalizePcQuestion(question);
  const match = /^(.+?)(?:, ?| )(?:hay )?(?:do|kiem tra|xem)(?: giup (?:toi|minh)| nhe)?$/u.exec(text);
  const names = match?.[1].split(/, *| va /u).map(part => desktopMetric(part.trim()));
  if (names?.length && names.every(Boolean)) return 'kiem tra ' + names.map(name => name === 'processes' ? 'tien trinh' : name).join(' va ');
  return question;
}

const negatedRequest = /^(?:(?:toi|minh) )?(?:dung (?=do|kiem tra|xem|tim|doc|giai thich|liet ke)|khong (?:can|muon|nen)|chua can|do not|don['’]t|never)\b/u;
const scopedNegative = /^(?:(?:tôi|toi|minh|mình)\s+)?(?:không cần|khong can|chưa cần|chua can|đừng|dung|do not|don['’]t|skip|bỏ qua|bo qua)\s+/iu;
const contrast = /"[^"\r\n]*"|(?:[,;]\s*|\s+)(?:(?:nhưng|nhung|but)\s+(?:(?:chỉ|chi|only)\s+)?|(?:chỉ|chi|only)\s+)/giu;
const except = /"[^"\r\n]*"|(?:[,;]\s*|\s+)(?:(?:nhưng|nhung|chứ|chu|mà|ma|but)\s+)?(?:ngoại trừ|ngoai tru|loại trừ|loai tru|trừ|tru|except(?: for)?|excluding|without|skip|bỏ qua|bo qua|đừng quét|dung quet|không (?:cần|quét|tính|bao gồm)|khong (?:can|quet|tinh|bao gom)|không(?=\s+(?:đo|kiểm tra|xem)\b)|khong(?=\s+(?:do|kiem tra|xem)\b))(?:\s*:\s*|\s+|$)/giu;

function exclusion(question) {
  const negative = scopedNegative.exec(question);
  if (negative) {
    const rest = question.slice(negative[0].length);
    const boundary = [...rest.matchAll(contrast)].find(match => !match[0].startsWith('"'));
    if (!boundary) return null;
    return { question: rest.slice(boundary.index + boundary[0].length), selector: rest.slice(0, boundary.index) };
  }
  const boundary = [...question.matchAll(except)].find(match => !match[0].startsWith('"'));
  if (!boundary) return null;
  const request = question.slice(0, boundary.index).trimEnd().replace(/[,;]$/u, '');
  return request && { question: request, selector: question.slice(boundary.index + boundary[0].length) };
}

function exclusionLabels(items) {
  return items.map(item => item.tool === 'volume' ? { tool: item.tool, parameters: item.parameters } : item.tool);
}

function pendingReply(question, followUp) {
  if (!validFollowUp(followUp) && !validPlanWait(followUp)) return false;
  const text = normalizePcQuestion(question);
  if (['model', 'resume-topic'].includes(followUp.wait)) return /^(?:dong y|xac nhan|do di|do lai)$/u.test(text);
  if (followUp.wait === 'log-detail') return /^(?:node|exit|ma thoat|node_modules[\\/])\b/u.test(text);
  if (followUp.wait === 'previous') return noteKeywordReply(question);
  if (followUp.wait === 'process') return /^[a-z\d][a-z\d_. -]{0,59}$/u.test(text);
  const bare = question.trim().replace(/^(?:thư mục|thu muc|folder|đường dẫn|duong dan)\s+/iu, '');
  return !!folderSelection(bare) || /^(?:(?:o(?: dia)?|tren(?: o)?) )?[a-z]:?$/u.test(text);
}

function replay(scope, localPath, reason, excluded = []) {
  const { targets, drive, folder, alternate, thresholdBytes, goalBytes } = scope;
  const valid = folder && localPath(folder);
  if (folder && !valid) return fromRoute(clarify('Hãy nhập lại đường dẫn thư mục cục bộ.'), 'invalid-session-scope');
  if (targets.length === 1 && targets[0] === 'large-files') return fromRoute(ready('large-files',
    { path: folder, alternate, thresholdBytes }), reason, 'session');
  if (targets.length === 1 && targets[0] === 'volume' && !goalBytes)
    return fromRoute(ready('storage', { drive }), reason, 'session');
  if (targets.length === 1 && targets[0] === 'folder' && !goalBytes)
    return fromRoute(ready('folder-usage', { path: folder, alternate }), reason, 'session');
  return fromPlan(storagePlan(targets, drive ?? '', valid ? { folder, alternate } : {}, goalBytes), reason, excluded, 'session');
}

function applyContext(change, scope, followUp, localPath, context) {
  const missing = display => fromRoute(clarify(display), 'missing-session-scope');
  if (change.kind === 'cancel') return fromRoute({ status: 'completed', display: 'Đã hủy yêu cầu và ngữ cảnh đang chờ.' }, 'session-cancel');
  if (change.kind === 'only') return replay({ targets: [change.metric] }, localPath, 'session-narrow');
  if (change.kind === 'threshold' && !scope && validFollowUp(followUp) && followUp.wait === 'large-files'
    && Number.isSafeInteger(change.thresholdBytes)) {
    return fromRoute({ ...clarify('Đã cập nhật ngưỡng. Hãy nhập ổ hoặc đường dẫn thư mục cần quét.'),
      followUp: { wait: 'large-files', thresholdBytes: change.thresholdBytes } }, 'pending-threshold', 'session');
  }
  if (change.kind === 'exclude' && validPlanWait(followUp) && followUp.wait === 'plan-folder') {
    const targets = expandHealth(followUp.topics).filter(target => target !== change.metric);
    if (targets.some(target => ['volume', 'folder', 'storage', 'space-goal'].includes(target))) {
      return fromPlan({ ...clarify('Đã bỏ bước đó. Hãy nhập phạm vi còn thiếu.'),
        followUp: { ...followUp, topics: targets } }, 'pending-exclusion', [change.metric], 'session');
    }
  }
  if (!scope) return missing('Chưa có phép đo tương thích trong phiên này. Hãy nêu lại đối tượng hoặc phạm vi cần kiểm tra.');
  if (scope.obligations) {
    if (['drive','threshold','narrow-files'].includes(change.kind)) {
      const files = scope.obligations.filter(o => o.tool === 'large-files');
      let items;
      if (change.kind === 'drive') {
        const roots = scope.obligations.map(({tool,parameters:p}) => tool === 'volume' ? p.drive
          : ['large-files','folder'].includes(tool) && /^[a-z]:[\\/]$/iu.test(p.folder) && !p.alternate ? p.folder.slice(0,2).toUpperCase() : null);
        if (roots.includes(null) || new Set(roots).size !== 1)
          return missing('Hãy chọn từng phạm vi cần đổi ổ.');
        items = scope.obligations.map(({tool,parameters}) => obligation(tool, tool === 'volume' ? {drive:change.drive}
          : {...parameters, folder:change.drive + '\\'}));
      } else {
        if (files.length !== 1 || !Number.isSafeInteger(change.thresholdBytes))
          return missing('Hãy chọn một phạm vi tìm tệp và ngưỡng hợp lệ.');
        const kept = change.kind === 'narrow-files' ? files : scope.obligations;
        items = kept.map(o => o.tool === 'large-files' ? obligation(o.tool,{...o.parameters,thresholdBytes:change.thresholdBytes}) : o);
      }
      if (!validDesktopContext({...context, scope:{obligations:items}})
        || items.some(o => o.parameters.folder && !localPath(o.parameters.folder))) return missing('Phạm vi mới không hợp lệ.');
      return compoundDecision(items, [], 'session');
    }
    if (change.kind === 'repeat') return compoundDecision(scope.obligations, [], 'session');
    if (change.kind === 'exclude') {
      const remaining = scope.obligations.flatMap(o =>
        o.tool === 'health' ? expandHealth(['health']).map(tool => obligation(tool)) : [o])
        .filter(o => o.tool !== change.metric);
      const items = [...new Map(remaining.map(o => [o.id, o])).values()];
      if (items.length) return compoundDecision(items, [change.metric], 'session');
    }
    return missing('Phép đo trước có nhiều đối tượng. Hãy nêu rõ phép đo và phạm vi cần thay đổi.');
  }
  if (change.kind === 'drive') {
    const rootFolder = !scope.folder || /^[a-z]:[\\/]$/iu.test(scope.folder)
      && (!scope.drive || scope.folder.slice(0,2).toUpperCase() === scope.drive);
    if (!rootFolder || scope.alternate || !scope.targets.every(tool => ['volume','folder','large-files'].includes(tool)))
      return missing('Bạn muốn đo ổ mới hay đổi thư mục? Hãy nêu rõ phép đo và phạm vi.');
    return replay({ ...scope, ...(scope.drive && {drive:change.drive}),
      ...(scope.folder && {folder:change.drive + '\\'}) }, localPath, 'session-drive');
  }
  if (change.kind === 'threshold' || change.kind === 'narrow-files') {
    if (scope.targets[0] !== 'large-files' || !Number.isSafeInteger(change.thresholdBytes))
      return missing('Hãy nêu ổ hoặc thư mục và ngưỡng hợp lệ, ví dụ 1500 MB hoặc 1,5 MB.');
    return replay({ ...scope, thresholdBytes: change.thresholdBytes }, localPath, 'session-threshold');
  }
  if (change.kind === 'folder') {
    if (!scope.folder) return missing('Chưa có thư mục trong phép đo trước. Hãy nhập đường dẫn đầy đủ.');
    return replay({ targets: [scope.targets.includes('large-files') ? 'large-files' : 'folder'],
      folder: scope.folder, alternate: scope.alternate, thresholdBytes: scope.thresholdBytes, goalBytes: scope.goalBytes }, localPath, 'session-folder');
  }
  if (change.kind === 'exclude') {
    const targets = expandHealth(scope.targets).filter(target => target !== change.metric);
    if (!targets.length) return missing('Các phép đo đã được bỏ hết. Bạn muốn đo gì tiếp?');
    return replay({ ...scope, targets }, localPath, 'session-exclusion', [change.metric]);
  }
  return replay(scope, localPath, 'session-repeat');
}

function compoundDecision(items, excluded, origin) {
  const targets = [...new Set(items.map(o => o.tool))];
  const goal = items.map(o => [labelsForGoal[o.tool] ?? o.tool, o.parameters.drive ?? o.parameters.folder ?? o.parameters.name]
    .filter(Boolean).join(' ')).join(', ');
  const plan = { goal, topics: targets, obligations: items };
  // Older clients have one drive and one folder field. Populate them only
  // when the projection is unambiguous. Execution uses the list above.
  for (const field of ['drive','folder']) {
    const values = [...new Set(items.map(o => o.parameters[field]).filter(Boolean))];
    if (values.length === 1) plan[field] = values[0];
  }
  return result('multi-system', 'measurement-clauses', { plan, excluded, targets, origin });
}
const labelsForGoal = { ram: 'RAM', cpu: 'CPU', folder: 'Thư mục', volume: 'Ổ', 'large-files': 'Tệp lớn',
  'process-memory': 'RAM tiến trình', processes: 'Tiến trình', startup: 'Ứng dụng khởi động', apps: 'Phần mềm' };

export async function resolveDesktopIntent(question, { followUp, context, localPath = explicitWindowsPath, propose, now = Date.now(),
  personal, reviewCheckout, github, composite = resolveCompositeRequest(question) } = {}) {
  if (composite?.plan) return composite;
  if (composite) {
    const route = composite.status === 'rejected' || composite.code === 'unsupported-composite'
      ? refused(composite.code,composite.display) : clarify(composite.display);
    return { ...fromRoute(route,composite.code), ...(composite.unresolved && { unresolved:composite.unresolved }) };
  }
  if (personal === undefined) personal = planPersonalRequest(question);
  if (personal) return fromPlan(personal, personal.personalTask ? 'personal-task' : 'personal-memory');
  const text = normalizePcQuestion(question);
  const outsideQuotedPath = normalizePcQuestion(question.replace(/"[a-z]:[\\/][^"\r\n]*"/giu, ' '));
  if (sensitiveKnowledge(question)) return fromRoute(refused('sensitive-request', 'Hãy bỏ thông tin nhạy cảm khỏi yêu cầu rồi gửi lại.'), 'sensitive-input');
  const repository = github === undefined ? routeGithubReview(question) ?? missingGithubProject(question) : github;
  if (repository) return fromRoute(repository, repository.reviewHandoff ? 'github-review' : 'github-scope');
  const multilineLog = /[\r\n]/u.test(question) && inspectLog(question);
  const plain = plainPcRequest(text);
  if (!multilineLog && /^(?:don(?: dep)?|xoa) (?:cac )?(?:tep|file) (?:lon|nang)(?: giup tao)?$/u.test(plain))
    return fromRoute({ ...clarify('Tôi có thể liệt kê tệp lớn. Bạn muốn xem thư mục nào?'),
      followUp:{ wait:'large-files' } }, 'file-list-scope');
  if (!multilineLog && desktopInstructionRisk(outsideQuotedPath))
    return fromRoute(refused('unsupported-pc-request', 'Tôi chỉ kiểm tra và phân tích dữ liệu. Hãy gửi riêng yêu cầu chỉ đọc.'), 'unsafe-instruction');
  const continuation = !multilineLog && continuationScope(text);
  if (continuation === 'project' && reviewCheckout && checkoutContinuation(text))
    return fromRoute(ready('repository-review', { path:reviewCheckout }), 'checkout-continuation', 'session');
  if (continuation && !inspectLog(question)) return fromRoute(clarify(continuation === 'project'
    ? 'Bạn muốn tiếp tục đọc hoặc phân tích dự án nào? Hãy nêu tên dự án hoặc gửi yêu cầu phân tích kèm đường dẫn checkout cục bộ.'
    : 'Bạn muốn tiếp tục tác vụ nào? Hãy nêu lại mục tiêu và phạm vi.'), 'continuation-scope');
  const memory = !multilineLog && naturalMemoryRequest(plain);
  if (memory) return fromPlan(memory, 'memory-assessment');
  const ramView = !multilineLog && ramRequestView(question);
  if (ramView) return fromPlan({ goal:'Đo RAM',topics:['ram'],obligations:[obligation('ram')],
    ...(ramView !== 'both' && {ramView}) },'ram-quantity');
  const slow = !multilineLog && windowsSlowRequest(question);
  if (slow?.adaptive) return fromPlan(windowsTriagePlan(), 'windows-triage');
  if (slow?.allowlist) {
    const topics = slow.allowlist.map(o => o.tool);
    return fromPlan({goal:'Đo ' + topics.join(', ').toUpperCase(), topics, obligations:slow.allowlist}, 'slow-pc-limited');
  }
  if (slow?.clarify)
    return fromRoute(clarify('Máy Windows hay ứng dụng nào đang chạy chậm? Nếu muốn đo, hãy nêu từng phép đo được phép.'), 'unclear-measurement-scope');
  if (slow?.explicit) return resolveDesktopIntent(slow.explicit, { localPath, now });
  const change = contextChange(question);
  if (change && !multilineLog) {
    if (change.metrics) return resolveDesktopIntent('Đo ' + change.metrics.join(' và '), { localPath, now });
    const scope = activeDesktopContext(context, now);
    if (change.kind === 'repeat' && (validPlanWait(followUp) || validFollowUp(followUp))) {
      if (!scope && followUp.wait === 'resume-topic') return fromPlan(planQuestion('do lai', followUp, localPath), 'pending-task');
      return fromRoute(clarify('Bạn muốn đo lại tác vụ nào? Hãy nêu đối tượng và phạm vi đang chọn.'), 'ambiguous-repeat');
    }
    if (change.kind === 'drive' && !scope && pendingReply(change.drive, followUp)) {
      const plan = planQuestion(change.drive, followUp, localPath);
      if (plan) return fromPlan(plan, 'pending-task');
      if (['drive', 'large-files', 'folder'].includes(followUp.wait))
        return fromRoute(await routeDesktopQuestion(change.drive, { followUp }), 'pending-drive');
    }
    const decision = applyContext(change, scope, followUp, localPath, context);
    if (scope && ['drive','threshold','narrow-files'].includes(change.kind) && decision.origin === 'session') {
      const edited = contextForDecision(decision, 'completed', now, context.expiresAt);
      if (!edited) return fromRoute(clarify('Phạm vi sau khi sửa vượt giới hạn phiên.'), 'invalid-session-scope');
      decision.editedContext = edited;
    }
    return decision;
  }
  const exclusionClause = !multilineLog && exclusion(question.trim());
  if (!exclusionClause && !multilineLog && negatedRequest.test(text))
    return fromRoute(refused('unsupported-pc-request', 'Đã giữ yêu cầu không thực hiện. Hãy nêu rõ phép kiểm tra nếu muốn tiếp tục.'), 'negated-request');
  if (!multilineLog && /^(?:co (?:gi|ung dung nao|tien trinh nao)|(?:ung dung|tien trinh|chuong trinh) nao) (?:dang )?chay (?:ngam|nen)(?: khong)?$/u.test(plain))
    return fromRoute(clarify('Bạn muốn xem tiến trình đang chạy hay ứng dụng tự mở khi khởi động?'), 'background-scope');
  if (!multilineLog && /^(?:(?:kiem tra|xem) (?:may(?: tinh)?|pc|windows)|(?:may(?: tinh)?|pc|windows) (?:dang )?(?:chay |hoat dong )?(?:co )?on (?:khong|chua))$/u.test(plain))
    return fromRoute(clarify('Bạn muốn kiểm tra tổng quan máy hay đo riêng CPU, RAM hoặc dung lượng ổ?'), 'pc-overview-scope');
  if (!multilineLog && followUp?.wait === 'gpu-read' && validPlanWait(followUp) && /^(?:dong y|xac nhan)$/u.test(text))
    return compoundDecision(followUp.topics.map(tool => obligation(tool)), [], 'session');

  const technical = technicalError(question.replace(/"[^"]*"|[a-z]:[\\/][^\s]*/giu, ' '));
  const definition = /^(?:giai thich|dinh nghia|tra cuu (?:kien thuc|tai lieu)|tham khao|what (?:is|are|does)|explain|define|why (?:is|are|does|do|did)|how (?:does|do|to))\b/u.test(text)
    || /\b(?:la gi|nghia la gi|co nghia la gi|co y nghia gi)\b/u.test(text) || technical?.code.toLowerCase() === text;

  const englishRecall = /^(?:please )?(?:recall|find|show) (?:my|the|a) (?:note|notes)(?: (?:about|on))?(?: (.+))?$/u.exec(text);
  const clauseOptions = { translate: englishQuestion, localPath };
  const excluded = exclusionClause ? await exclusionTargets(exclusionClause.selector, clauseOptions) : [];
  if (exclusionClause && !excluded.length) {
    const scope = /\b(?:thu muc|folder|directories|directory)\b/u.test(text)
      ? 'Phép quét chưa hỗ trợ loại trừ thư mục con. Hãy chọn phạm vi khác.'
      : 'Chưa xác định được đối tượng cần loại trừ. Hãy nêu rõ phạm vi cần kiểm tra.';
    return fromRoute(clarify(scope), 'unsupported-exclusion');
  }
  const excludedLabels = exclusionLabels(excluded);
  const canonical = englishRecall ? 'nho lai ghi chu ' + (englishRecall[1] ?? '')
    : reorderedMetrics(englishQuestion(exclusionClause?.question ?? question));
  let pending = pendingReply(canonical, followUp) ? followUp : undefined;
  if (multilineLog) return fromPlan({ log: multilineLog, topics: [], goal: 'Phân tích lỗi ' + multilineLog.title, query: multilineLog.query }, 'log-data');
  if (!excluded.length && technical && !englishRecall && !recallOnly(text) && suppliedDiagnosis(canonical))
    return result('knowledge', 'supplied-diagnosis', { technical, targets: ['knowledge'], obligations: knowledgeObligations(question) });
  if (!excluded.length) {
    const scopedFile = routeFolderFileQuestion(canonical);
    if (scopedFile) return fromRoute(scopedFile, 'explicit-file-scope');
  }

  const parts = await parseMeasurementClauses(reorderedMetrics(exclusionClause?.question ?? question), { ...clauseOptions, excluded });
  if (['previous','process'].includes(pending?.wait) && parts?.items.length && !parts.unknown.length) pending = undefined;
  const lookupParts = /\b(?:ghi chu|ghi nho|deadline|han hoan thanh|muc tieu|terminal|notes?|objective|goal|cach (?:toi|minh) hay dung)\b/u.test(text)
    ? lookupClauses(question) : [];
  if (lookupParts.length > 1 && lookupParts.some(part => planPersonalMemory(part)?.resume))
    return fromRoute(clarify('Hãy gửi riêng yêu cầu tìm ghi chú và nội dung cần xử lý tiếp.'), 'mixed-recall');
  if ((englishRecall || recallOnly(text)) && lookupClauses(question).slice(1).some(part =>
    /^(?:check|measure|inspect|find|show|list|do|explain|define|what|why|how|kiem tra|xem|tim|liet ke|giai thich|tra cuu|phan tich)\b/u.test(normalizePcQuestion(part)))) {
    return fromRoute(clarify('Hãy gửi riêng yêu cầu tìm ghi chú và nội dung cần xử lý tiếp.'), 'mixed-recall');
  }
  if (definition && parts && !technical && parts.parts.filter(part => technicalError(part)).length > 1)
    return fromRoute(clarify('Hãy chọn mã lỗi cần giải thích trước.'), 'multiple-definitions');
  if (parts && (!pending || excluded.length) && !recallOnly(text)) {
    const { items, unknown, alternative } = parts;
    if (parts.ambiguousPath) return fromRoute(clarify('Hãy đặt đường dẫn trong dấu ngoặc kép để phân biệt tên thư mục với phần yêu cầu tiếp theo.'), 'ambiguous-path');
    if (alternative) return { ...fromRoute(clarify('Bạn muốn chọn phép kiểm tra nào trong các lựa chọn vừa nêu?'), 'alternative'),
      choices: items, unresolved: unknown };
    if (!unknown.length && items.length) {
      // Preserve the combined probe and its public report for exactly CPU + RAM.
      if (!excluded.length && items.length === 2 && ['cpu','ram'].every(tool => items.some(o => o.tool === tool)))
        return fromRoute(ready('cpu-ram'), 'combined-measurement');
      return compoundDecision(items, excludedLabels);
    } else if (excluded.length) {
      return fromRoute(clarify('Hãy nêu rõ phép đo và phạm vi cần giữ sau khi loại trừ.'), 'unresolved-exclusion');
    } else if (items.length || /\b(?:cpu|ram|tien trinh|drive|thu muc|o dia|phien ban|moi truong)\b/u.test(text)) {
      const gpuTemperature = unknown.length === 1 && /^(?:(?:do|xem|kiem tra|check|measure) )?(?:nhiet do (?:cua )?gpu(?: cua may)?|gpu temperature)$/u
        .test(normalizePcQuestion(unknown[0]));
      if (gpuTemperature && items.length && items.every(o => ['cpu', 'ram', 'processes'].includes(o.tool))) {
        const display = 'Chưa hỗ trợ đo nhiệt độ GPU. Gõ “Đồng ý” để kiểm tra ' + items.map(o => labelsForGoal[o.tool]).join(', ') + '.';
        return { ...fromRoute({ ...clarify(display), followUp: { wait: 'gpu-read', topics: items.map(o => o.tool) } },
          'unsupported-clause'), pendingObligations: items, unresolved: unknown };
      }
      const waiting = planQuestion(canonical, undefined, localPath);
      const missingFolder = unknown.every(part => /^(?:(?:do|xem|kiem tra) )?(?:(?:dung luong|kich thuoc) )?(?:thu muc|folder)$/u.test(normalizePcQuestion(part)));
      if (missingFolder && waiting?.followUp?.wait === 'plan-folder' && items.every(o =>
        ['ram','cpu','volume','apps','startup','processes','environment'].includes(o.tool)) && items.filter(o => o.tool === 'volume').length <= 1
        && items.every(o => o.tool !== 'environment' || o.parameters.names.every(name => waiting.followUp.named?.includes(name))))
        return { ...fromPlan(waiting, 'missing-scope'), pendingObligations: items, unresolved: unknown };
      return { ...fromRoute(clarify('Chưa xử lý đầy đủ yêu cầu. Hãy nêu riêng phần cần kiểm tra: '
        + (unknown.join(', ') || 'phần còn lại sau loại trừ') + '.'), 'unsupported-clause'), pendingObligations: items, unresolved: unknown };
    }
  }
  if (excluded.length) return fromRoute(clarify('Hãy gửi riêng phép đo và phạm vi muốn giữ.'), 'unresolved-exclusion');
  if (!technical && projectProblem(text))
    return fromRoute({ ...clarify('Hãy xác nhận tên hoặc gửi đường dẫn dự án, cho biết thao tác đã thực hiện và gửi dòng lỗi đầu tiên cùng phần log liên quan. Bỏ thông tin nhạy cảm trước khi gửi.'),
      followUp: { wait: 'repository' } }, 'project-error-evidence');
  if ((definition || technical && diagnosticQuestion(canonical)) && !/\b(?:ghi chu|ghi nho|my (?:note|notes))\b/u.test(text))
    return result('knowledge', technical ? 'fixed-error-definition' : 'technical-question', {
      technical, targets: ['knowledge'], obligations: knowledgeObligations(question) });

  // Candidate priority reflects who supplied scope and how specific the intent is.
  // A dedicated file request and an explicit continuation outrank generic topic matches.
  const candidates = [];
  const file = routeFileQuestion(canonical, pending);
  const plan = planQuestion(canonical, pending, localPath);
  // A legacy topic scan is not proof of a compound parse. Only the clause
  // grammar or a validated scope reply can authorize multiple measurements.
  if (!pending && !plan?.status && (plan?.topics?.length > 1
    || plan?.topics?.includes('environment') && plan.named?.length && !environmentNames(canonical))) {
    return { ...fromRoute(clarify('Hãy tách các phép kiểm tra và nêu rõ đối tượng, phạm vi cho từng phần.'),
      'unsupported-clause'), unresolved: [question] };
  }
  if (file) candidates.push({ rank: 80, decision: fromRoute(file, pending ? 'pending-file-scope' : 'explicit-file-scope') });
  if (plan) candidates.push({ rank: pending ? 90 : plan.status ? 75 : 70,
    decision: fromPlan(plan, pending ? 'pending-task' : 'host-plan') });
  // Structural denials, scoped file commands and complete plans need no lower-tier work.
  const scopedLogCollision = plan?.log && /(?:^|\s)"?[a-z]:[\\/]/iu.test(canonical);
  if (!candidates.length || scopedLogCollision) {
    const route = await routeDesktopQuestion(canonical, { followUp: pending, file: null, desktop:true });
    const scoped = route.status === 'ready' && Boolean(route.path);
    candidates.push({ rank: scoped ? 80 : route.status === 'ready' ? 60 : 20,
      decision: fromRoute(route, scoped ? 'explicit-path' : 'host-conversation') });
  }
  const best = candidates.sort((a, b) => b.rank - a.rank)[0];
  if (best.rank === 20 && !best.decision.route?.reviewHandoff && propose && !followUp
    && !activeDesktopContext(context, now) && !blockedPcRequest(canonical)
    && rulePcIntent(canonical, { desktop:true }).status === 'unmatched') {
    return fromRoute(await routeDesktopQuestion(canonical, { propose, file:null, desktop:true }), 'model-proposal');
  }
  return best.decision;
}

export function contextForDecision(decision, status, now = Date.now(), expiresAt) {
  if (decision.editedContext && status !== 'completed' || !['completed', 'partial', 'unavailable'].includes(status)) return undefined;
  if (decision.plan?.obligations) return desktopContext({ obligations: decision.obligations }, now, expiresAt);
  return desktopContext({ targets: decision.targets, ...decision.scope, ...decision.parameters }, now, expiresAt);
}

function naturalMemoryRequest(text) {
  const ranking = /^(?:ung dung|tien trinh|chuong trinh) nao (?:dang )?(?:ngon|chiem|dung|su dung|ton) (?:nhieu )?(?:ram|bo nho)(?: nhieu)? nhat$/u;
  const advice = /^(?:(?:toi|minh) )?nen dong (?:ung dung|chuong trinh) nao$/u;
  const why = /^(?:tai sao|vi sao|sao) (?:ram|bo nho)(?: (?:dang|lai|duoc|su dung|dung|chiem|o muc))* (?:nhieu|cao)(?: (?:du|trong khi|mac du) (?:(?:toi|minh) )?(?:khong mo nhieu|chi mo it) (?:ung dung|chuong trinh))?$/u;
  const parts = text.split(/\s*(?:[,;]| va | nhung )\s*/u);
  const isRanking = ranking.test(parts[0]) || advice.test(parts[0]);
  const inclusion = /^(?:cu )?(?:kiem tra|xem|do) tien trinh(?: giup (?:toi|minh))?$/u;
  const exclusion = /^(?:dung (?:kiem tra|do|xem)|khong can(?: phan| kiem tra)?) tien trinh$/u;
  const tail = parts.slice(1);
  if (!isRanking && !why.test(parts[0])) {
    if (/^(?:(?:toi|minh) )?khong mo nhieu ung dung$/u.test(parts[0]) && tail.length === 1 && inclusion.test(tail[0]))
      return {goal:'Kiểm tra tiến trình',topics:['processes'],obligations:[obligation('processes')]};
    return;
  }
  if (tail.length > 1 || tail.some(p => !(isRanking && advice.test(p) || inclusion.test(p) || exclusion.test(p)))) return;
  const processes = (isRanking || tail.some(p => inclusion.test(p))) && !tail.some(p => exclusion.test(p));
  const topics = processes ? ['ram','processes'] : ['ram'];
  return {goal:'Phân tích sử dụng RAM', topics, obligations:topics.map(tool => obligation(tool)),
    memoryAssessment: isRanking && processes ? 'ranking' : 'usage'};
}

function recallOnly(text) {
  return /^(?:(?:hay|vui long|please) )?(?:nhac lai|nho lai|doc lai|xem lai|tim lai|recall|find my notes?)\b/u.test(text)
    && /\b(?:ghi chu|ghi nho|lan truoc|notes?)\b/u.test(text);
}
