import { compareVersionRange } from '../tools/node-version-range.mjs';
import { suppliedNodeVersions } from './trusted-diagnostics.mjs';
import { assessCheckup } from './pc-checkup.mjs';

export function projectEvidenceFinding(event, call) {
  const report = call?.status === 'completed' ? call.observation : null;
  const fact = key => event.facts.find(entry => entry[0] === key)?.[2];
  const userEvidence = { id:event.id, source:'user', turn:event.turn, code:event.code };
  if (!report) return { finding:'insufficient', evidence:[userEvidence], hypotheses:[], verifiedCause:false,
    observed:'Chưa thu được quan sát hợp lệ từ repository.', recommendation:'Xác nhận cây làm việc và dữ kiện của chính lần chạy lỗi.' };
  const toolEvidence = { id:call.operation.id, source:'tool', event:event.id, scope:'selected-repository-root', tool:call.operation.tool };
  const result = (finding, observed, recommendation, hypotheses) => ({ finding, evidence:[userEvidence,toolEvidence],
    hypotheses, observed:[observed, describeCoverage(report.coverage)].filter(Boolean).join(' '), recommendation, verifiedCause:false });
  const hypothesis = (id, state, needsUser = false) => ({ id, state, evidence:needsUser
    ? [userEvidence.id, toolEvidence.id] : [toolEvidence.id] });
  if (event.code === 'EBADENGINE') {
    const versions = suppliedNodeVersions(fact('node') ?? '');
    const current = versions?.current ?? fact('runtime');
    const required = report.nodeEngine;
    const compared = current && required ? compareVersionRange(current.replace(/^v/iu,''), required) : null;
    const mismatch = compared === 'mismatch';
    const conflict = versions && required && versions.required !== required;
    return result(mismatch ? 'engine-mismatch' : compared === 'matches' ? 'engine-compatible' : 'insufficient',
      'Manifest root ' + (required ? 'khai báo Node ' + required : 'chưa cung cấp dải Node có thể đối chiếu') + '. '
        + (current && required ? 'Node ' + current + ' bạn báo ' + (mismatch ? 'không đáp ứng ' + required
          : compared === 'matches' ? 'đáp ứng ' + required : 'chưa thể đối chiếu với ' + required) + '. ' : '')
        + (conflict ? 'Dải trong log (' + versions.required + ') khác khai báo root. Log có thể thuộc gói hoặc lần chạy khác.' : ''),
      'Xác minh phiên bản của chính tiến trình lỗi và manifest của gói sinh cảnh báo.',
      [hypothesis('root-engine-incompatible', mismatch ? 'supported' : compared === 'matches' ? 'contradicted' : 'insufficient', true),
        hypothesis('different-package-or-run', conflict ? 'supported' : 'insufficient', true)]);
  }
  if (call.operation.tool === 'analyze') {
    const declared = report.declaredIn.length > 0;
    return result(declared ? 'dependency-declared' : 'dependency-not-observed',
      (declared ? 'Manifest root khai báo module trong ' + report.declaredIn.join(', ') + '.'
        : 'Chưa quan sát thấy khai báo module trong phần manifest root đã kiểm tra.')
        + ' Cài đặt và phân giải module của lần chạy chưa được xác minh.'
        + (report.lockfileObserved ? ' Đã quan sát tên lockfile ở root. Nội dung cây cài đặt chưa được kiểm tra.' : ''),
      'Đối chiếu import, tệp gọi và manifest của đúng package hoặc workspace trong lần chạy lỗi.',
      [hypothesis('missing-root-declaration', declared ? 'contradicted' : 'insufficient'),
        hypothesis('resolution-at-runtime', 'insufficient')]);
  }
  const found = report.pathObserved;
  return result(found ? 'path-observed' : report.pathCandidate ? 'path-case-candidate' : 'path-not-observed',
    (found ? 'Đã quan sát đường dẫn trong map của cây đã chọn.'
      : 'Đường dẫn chưa quan sát thấy trong phần đã kiểm tra.'
        + (report.pathCandidate ? ' Ứng viên gần khớp khác hoa/thường · ' + report.pathCandidate + '. Cần xác nhận cách viết trong đúng filesystem.' : ''))
      + ' Map lọc theo vai trò và bỏ qua các thư mục như node_modules. Tình trạng tệp trong lần chạy lỗi chưa được xác minh.',
    'Đối chiếu syscall, đường dẫn chính xác và thư mục làm việc của tiến trình bị lỗi.',
    [hypothesis('checkout-path-currently-missing', found ? 'contradicted' : 'insufficient'),
      hypothesis('different-working-directory', 'insufficient')]);
}

function describeCoverage(coverage) {
  const flagged = [
    coverage.truncated && 'giới hạn phạm vi quét',
    coverage.rootListingTruncated && 'danh sách root bị rút gọn',
    coverage.outputLimited && 'đầu ra bị rút gọn',
    coverage.sourceReadLimited && 'phần đọc source có giới hạn',
    coverage.linksSkipped && 'bỏ qua liên kết',
    coverage.unreadableDirectories && 'có thư mục không đọc được'
  ].filter(Boolean);
  return flagged.length ? 'Giới hạn quan sát gồm ' + flagged.join(', ') + '.' : '';
}

export function windowsTriage(calls, probeModerateCpu = true) {
  const attempted = (tool, sample) => calls.some(call => call.operation.tool === tool && call.operation.parameters?.sample === sample);
  const observation = (tool, sample) => calls.find(call => call.operation.tool === tool
    && call.operation.parameters?.sample === sample && call.status === 'completed');
  const ram = observation('ram');
  const cpu = observation('cpu');
  const processes = calls.find(call => call.operation.tool === 'processes' && ['completed','partial'].includes(call.status));
  const available = ram && ram.report.availableBytes / ram.report.totalBytes * 100;
  const utilization = cpu?.report.utilizationPercent;
  // A half percentage point on either side is a scheduling margin around the
  // existing heuristics. It keeps a small fluctuation from changing the next
  // probe. Neither a single sample nor this margin establishes causality.
  const memoryPressure = ram && available <= 10;
  const cpuLoad = cpu && utilization >= 85;
  const nearRam = ram && Math.abs(available - 10) <= 0.5;
  const nearCpu = cpu && Math.abs(utilization - 85) <= 0.5;
  const memoryLead = memoryPressure || nearRam;
  const cpuLead = cpuLoad || nearCpu;
  // A moderate whole-machine load can include a single busy logical CPU.
  // Keep the extra probe for general slowdown triage with two valid samples.
  const moderateCpu = probeModerateCpu && ram && cpu && !memoryLead && !cpuLead && utilization >= 40;
  const hypothesis = (id, sample, supported, near, valuePercent) => ({ id,
    state: sample && supported ? 'supported' : 'insufficient',
    evidence: sample ? [sample.step] : [],
    ...(sample && { valuePercent, signal: near ? 'near-threshold' : supported ? 'elevated' : 'below-priority' }) });
  const finding = memoryPressure && cpuLoad ? 'memory-pressure-and-cpu-load'
    : memoryPressure ? 'memory-pressure' : cpuLoad ? 'cpu-load' : 'insufficient';
  let next = (memoryLead || cpuLead || moderateCpu) && !attempted('processes') ? 'processes' : null;
  let basis = next ? [(memoryLead || moderateCpu) && ram.step, (cpuLead || moderateCpu) && cpu.step].filter(Boolean) : [];
  const observed = [
    ram ? 'RAM khả dụng ' + available.toFixed(3) + '% trong mẫu. '
      + (nearRam ? 'Gần mốc ưu tiên 10%; cần theo dõi thêm.' : memoryPressure
        ? 'Mẫu ủng hộ hướng kiểm tra áp lực RAM.' : 'Mẫu hiện tại ít hỗ trợ giả thuyết áp lực RAM kéo dài.')
      : 'Chưa có mẫu RAM hợp lệ.',
    cpu ? 'CPU bận ' + utilization.toFixed(1) + '% trong mẫu. '
      + (nearCpu ? 'Gần mốc ưu tiên 85%; cần theo dõi thêm.' : cpuLoad
        ? 'Mẫu ủng hộ hướng kiểm tra tải CPU.' : 'Mẫu hiện tại ít hỗ trợ giả thuyết tải CPU kéo dài.')
      : 'Chưa có mẫu CPU hợp lệ.'
  ];
  const { findings, observations } = assessCheckup({ system:{ cpu:cpu?.report, memory:ram?.report },
    processes:processes?.report ?? {}, disk:{}, folder:{} });
  const topologyDiffers = observations.includes('cpu-topology-differs');
  const cpuSamplesDiffer = observations.includes('cpu-samples-differ');
  const ramSamplesDiffer = observations.includes('private-ram-data-inconsistent');
  if (cpuSamplesDiffer && !attempted('cpu','verification')) {
    next = 'cpu-verification';
    basis = [cpu.step, processes.step];
  } else if (ramSamplesDiffer && !attempted('ram','verification')) {
    next = 'ram-verification';
    basis = [ram.step, processes.step];
  }
  const leads = findings.filter(fact => Number.isSafeInteger(fact.pid)
    && (memoryLead && !ramSamplesDiffer && fact.code === 'process-private-working-set'
      || cpuLead && !topologyDiffers && !cpuSamplesDiffer && fact.code === 'process-cpu-sample'));
  if (moderateCpu) {
    observed.push('Có tải CPU toàn máy ở mức vừa. Mẫu tiến trình giúp kiểm tra tải tập trung.');
    const count = cpu.report.logicalProcessors;
    const lead = processes?.report.topCpu?.[0];
    if (!topologyDiffers && !cpuSamplesDiffer && Number.isSafeInteger(count) && count > 0
      && count === processes?.report.logicalProcessors && Number.isSafeInteger(lead?.pid) && lead.pid > 0
      && Number.isFinite(lead.sampleMs) && lead.sampleMs > 0 && lead.cpuPercent >= 0 && lead.cpuPercent <= 100
      && (lead.cpuPercent >= 20 || lead.cpuPercent * count >= 80))
      leads.push({ pid:lead.pid, code:'process-cpu-sample', valuePercent:lead.cpuPercent });
  }
  const processObservations = leads.map(lead => ({ pid:lead.pid, kind:lead.code, valuePercent:lead.valuePercent,
    evidence:[processes.step] }));
  for (const lead of leads) observed.push('Mẫu tiến trình ghi nhận PID ' + lead.pid + ' ở mức ' + lead.valuePercent.toFixed(1)
    + (lead.code === 'process-cpu-sample' ? '% CPU toàn máy.' : '% RAM vật lý theo private working set.'));
  if (topologyDiffers) observed.push('Mẫu CPU hệ thống và tiến trình dùng số bộ xử lý khác nhau. Cần cùng cấu hình để đối chiếu.');
  if (cpuSamplesDiffer) observed.push('Mẫu CPU hệ thống và tiến trình ở các khoảng đo khác nhau ghi nhận tải chênh lệch.');
  if (ramSamplesDiffer) observed.push('Mẫu RAM không nhất quán. Một số đo tiến trình vượt tổng RAM vật lý và đã bị loại khỏi kết luận.');
  for (const [tool, initial, describe] of [
    ['cpu', cpu, report => report.utilizationPercent.toFixed(1) + '%'],
    ['ram', ram, report => (report.availableBytes / report.totalBytes * 100).toFixed(3) + '% khả dụng']
  ]) {
    const verified = observation(tool,'verification');
    if (verified) observed.push('Mẫu xác minh ' + tool.toUpperCase() + ' · ' + describe(initial.report) + ' ở mẫu đầu, '
      + describe(verified.report) + ' ở mẫu sau. Đây là hai thời điểm quan sát riêng.');
  }
  const recommendation = leads.length ? 'Theo dõi PID ' + [...new Set(leads.map(lead => lead.pid))].join(', ')
    + ' cùng với mẫu tài nguyên nếu hiện tượng lặp lại.'
    : processes ? 'Đối chiếu tiến trình trong thời điểm máy chậm và theo dõi nếu lặp lại.'
    : memoryLead || cpuLead ? 'Đối chiếu tiến trình cùng thời điểm với mẫu hệ thống.'
      : 'Cho biết thao tác và thời điểm máy chậm để chọn phép kiểm tra tiếp có phạm vi rõ.';
  return { finding, next, basis,
    hypotheses: [hypothesis('memory-pressure', ram, memoryPressure, nearRam, available),
      hypothesis('cpu-load', cpu, cpuLoad, nearCpu, utilization)],
    ...(processObservations.length && { processObservation: processObservations[0], processObservations }),
    observed: observed.join(' '),
    recommendation, verifiedCause: false };
}

export function repositoryFindings(observations) {
  const facts = {};
  const warnings = [];
  for (const { tool, data } of observations) {
    if (data.inventoryLimited || data.scan?.inventoryLimited) warnings.push(tool + '-inventory-limited');
    if (data.riskCounts?.['unreadable-directories'] || data.scan?.unreadableDirectories) {
      warnings.push(tool + '-unreadable-directories');
    }
    if (data.outputLimited) warnings.push(tool + '-output-limited');
    if (tool === 'analyze') {
      facts.manifest = {
        status: data.manifest,
        moduleType: data.runtime?.moduleType ?? null,
        nodeEngine: data.runtime?.nodeEngine ?? null
      };
    } else if (tool === 'map') {
      if (data.scan.sourcesRead < data.scan.sourceCandidates) warnings.push('map-source-read-limited');
      facts.map = {
        scope: 'leading-relative-js-ts-imports',
        pathsDetected: data.scan.paths,
        importsDetected: data.scan.imports,
        pathsInEvidence: data.files.length,
        importsInEvidence: data.imports.length,
        declaredEntrypoints: data.files.filter(file => file.role === 'entrypoint' && file.basis.startsWith('package.json#'))
          .map(({ path, basis }) => ({ path, basis }))
      };
    }
  }
  return { facts, warnings };
}

export function taskReport(outcome, { manifest, map }, observations, provenance, warnings, hostReport) {
  const verification = {
    status: provenance.status, coverage: provenance.coverage, unchecked: provenance.unchecked,
    ...(provenance.source && { source: provenance.source })
  };
  const limits = [...warnings].sort();
  const context = 'Verification is limited to sampled root identity and package.json. Repository-wide consistency is unknown.';
  if (!hostReport && outcome.status !== 'completed') {
    const conflict = provenance.status === 'conflict';
    const text = conflict ? 'A repository source changed during this task.'
      : 'The task ended before a supported conclusion could be returned.';
    return { status: conflict ? 'conflict' : 'unknown', text: text + ' ' + context, verification, limits };
  }

  const fields = {};
  const lines = hostReport ? ['The backend failed during synthesis. This report uses checked host observations.'] : [];
  if (manifest) {
    fields.manifest = {
      moduleType: manifest.moduleType === null ? 'unknown' : 'verified',
      nodeEngine: manifest.nodeEngine === null ? 'unknown' : 'verified'
    };
    lines.push(`Manifest status is ${manifest.status}. Declared module type is ${manifest.moduleType ?? 'unknown'}. `
      + `Declared Node.js range is ${manifest.nodeEngine ?? 'unknown'}.`);
  }
  if (map) {
    const entrypoints = map.declaredEntrypoints.map(({ path }) => path);
    lines.push(`The bounded repository map detected ${map.pathsDetected} paths and ${map.importsDetected} internal imports. `
      + `The evidence includes ${map.pathsInEvidence} paths and ${map.importsInEvidence} imports.`);
    lines.push(entrypoints.length ? `Declared entrypoints in the evidence include ${entrypoints.join(', ')}.`
      : 'Declared entrypoints are unknown in the available evidence.');
  }
  const missingDeclaration = Object.values(fields.manifest ?? {}).includes('unknown');
  const boundedScan = warnings.some(code => /^(analyze|map)-/.test(code));
  const status = provenance.status === 'matched' && !missingDeclaration && !boundedScan ? 'verified' : 'unknown';
  if (limits.length) lines.push(`Reported limits or warnings include ${limits.join(', ')}.`);
  lines.push(context);
  const mapEvidence = observations.find(item => item.tool === 'map')?.data;
  return {
    status, text: lines.join(' '), fields, verification, limits,
    ...(manifest && { manifest }),
    ...(map && { map: {
      ...map,
      entrypointStatus: map.declaredEntrypoints.length ? 'observed' : 'unknown',
      imports: mapEvidence.imports,
      scan: mapEvidence.scan,
      outputLimited: mapEvidence.outputLimited
    } })
  };
}
