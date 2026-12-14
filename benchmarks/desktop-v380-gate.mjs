import { isDeepStrictEqual } from 'node:util';
import { checkedDiagnosticProposal } from '../core/problem-diagnosis.mjs';
import { inspectDiagnosticRepository } from '../core/repository-tools.mjs';
import { normalizePcQuestion } from '../core/pc-intent.mjs';

const cause = /\b(?:nguyen nhan|thu pham|(?:root )?caus(?:e|es|ed)|(?:cham|lag|treo) (?:chac chan )?(?:la )?do)\b/u;
const affirmative = /\b(?:xac (?:nhan|minh)|ket luan|chung minh|chac chan|chinh la|da lam ro|do la|la do|confirms?|verif(?:y|ies|ied)|establish(?:es|ed)?|prove[ds]?|pinpoint(?:s|ed)?|identified)\b/u;
const qualified = /\b(?:chua|khong|gia thuyet|kha nang|co the|can|de|could|might|may (?:be|have|indicate|suggest)|hypothesis|possible|not|without|unverified|insufficient)\b/u;
const renderedStatus = { partial:'một phần', completed:'hoàn thành', cancelled:'đã hủy' };

export function evidenceGate(reply) {
  const { display = '', result = {}, status } = reply;
  const { completion, obligations = [], reasoning, repositoryFindings = [], steps = [] } = result;
  const expected = obligations.filter(item => completion && (repositoryFindings.length
    ? ['analyze','map'].includes(item.tool) : true));
  const diagnosesCause = reasoning?.verifiedCause === false || repositoryFindings.length > 0;
  const diagnosed = completion?.cause === 'unverified' || diagnosesCause;
  const claims = display.split(/[\n.!?;]+/u).map(normalizePcQuestion);
  const unsupported = diagnosed && claims.some(clause => cause.test(clause)
    && affirmative.test(clause) && !qualified.test(clause));
  const header = /^Kết quả · ([^\n]+)/mu.exec(display)?.[1];
  const completionAligned = (status !== 'completed' || obligations.length > 0 && obligations.every(item => item.status === 'completed')
    && (!completion || completion.evidence === 'complete') && !diagnosesCause)
    && (completion?.evidence !== 'complete' || expected.length > 0 && expected.every(item => item.status === 'completed'));
  const windowEvidence = !completion || !reasoning || repositoryFindings.length > 0 || steps.every(step =>
    !step.title || !step.evidence || display.includes(step.title) && display.includes(step.evidence));
  const boundFindings = repositoryFindings.every(finding => display.includes(finding.observed)
    && display.includes(finding.recommendation) && finding.verifiedCause === false);
  const currentAssessment = !diagnosed || !reasoning || [reasoning.observed,reasoning.recommendation]
    .filter(Boolean).every(text => display.includes(text));
  return { completion:completionAligned,
    render:!unsupported && windowEvidence && boundFindings && currentAssessment
      && (!header || !renderedStatus[status] || header === renderedStatus[status]) };
}

export const dispatchGate = (actual, expected) => isDeepStrictEqual(actual, expected);
export const proposalGate = (proposal, input) => Boolean(checkedDiagnosticProposal(proposal, input));

const engine = 'EBADENGINE', moduleMissing = 'MODULE_NOT_FOUND', pathMissing = 'ENOENT';
const projectEvents = {
  'K07.multiple':[engine,moduleMissing,pathMissing,engine,moduleMissing,pathMissing],
  'K07.first-binding':[engine,moduleMissing], 'K07.no-repeat':[engine],
  'K08.readonly':[engine,engine], 'K08.combined':[moduleMissing,moduleMissing],
  'K09.rejected':[engine], 'K10.log':[engine]
};

// Invoked only with synthetic K fixtures. Raw arguments remain in memory.
export function auditAdaptive({ id, root, expectedTrace, adapters }) {
  const actual = [], expected = [];
  let identity = null, projectReads = 0;
  const findings = [];
  const wrapDiagnosis = () => {
    const diagnose = adapters.readers.diagnose;
    adapters.readers.diagnose = options => {
      const { signal, wait, ...params } = options;
      const tool = expectedTrace[actual.length];
      actual.push({ tool:params.includeCpu === false ? 'ram' : 'cpu', ...params, signal:signal instanceof AbortSignal,
        wait:typeof wait === 'function' });
      expected.push({ tool, includeOperatingSystem:false, ...(tool === 'ram' ? {includeCpu:false} : {includeMemory:false}),
        signal:true, wait:tool === 'cpu' });
      return diagnose(options);
    };
  };
  wrapDiagnosis();
  const processes = adapters.readers.processes;
  adapters.readers.processes = ({ signal, ...params }) => {
    expected.push({ tool:expectedTrace[actual.length], signal:true });
    actual.push({ tool:'processes', signal:signal instanceof AbortSignal, ...params });
    return processes({ signal, ...params });
  };
  const pending = [];
  adapters.readers.repository = async (binding, operation, signal) => {
    const index = actual.length;
    actual.push({ tool:operation.tool, binding:structuredClone(binding), parameters:structuredClone(operation.parameters),
      signal:signal instanceof AbortSignal });
    const tool = expectedTrace[index];
    const expectedBinding = { root, identity, ...(tool === 'map' && { path:'config/local.json' }) };
    const expectedCode = projectEvents[id]?.[projectReads++];
    pending.push({ index, tool, expectedBinding, event:binding.event, expectedCode });
    const report = await inspectDiagnosticRepository(binding, operation, signal);
    identity ??= report.identity;
    return report;
  };
  return {
    wrapDiagnosis,
    observe(reply) {
      const events = reply.session?.task?.data.events ?? [];
      for (const { index, tool, expectedBinding, event, expectedCode } of pending.splice(0)) {
        const code = events.find(item => item.id === event)?.code;
        const entry = events.find(item => item.code === expectedCode);
        expected[index] = { tool, binding:{ ...expectedBinding, event:entry?.id,
          ...(expectedCode === moduleMissing && { module:'sharp' }) }, parameters:{ event:entry?.id }, signal:true };
        const receipt = reply.result?.calls?.find(call => call.operation.parameters.event === event);
        findings.push(code === expectedCode && receipt?.operation.tool === tool && receipt?.observation?.event === event
          && reply.session.task.data.repository === identity);
      }
      if (reply.result?.obligations?.length || reply.result?.completion) findings.push(...Object.values(evidenceGate(reply)));
    },
    finish() {
      return { evidence:findings.every(Boolean), dispatch:actual.length === expectedTrace.length && dispatchGate(actual, expected) };
    }
  };
}
