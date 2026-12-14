import { actionPlanDigest } from './action-plan.mjs';

function matchesPlan(plan) {
  return ['repository-action-preview', 'file-backup-preview'].includes(plan?.preview?.kind) && plan.preview.status === 'blocked'
    && plan.preview.execution === 'closed' && actionPlanDigest(plan.preview) === plan.digest;
}

// One occurrence in one trusted process. No persistent record or callable executor.
export function createApprovalDryRun(plan, { expiresAt, clock = Date.now } = {}) {
  if (!matchesPlan(plan) || !Number.isSafeInteger(expiresAt) || expiresAt < 1 || typeof clock !== 'function') {
    throw new TypeError('Expected a blocked plan and a simulation deadline.');
  }
  const approvedDigest = plan.digest;
  let state = 'pending';
  const result = (decision = 'refused', reason = state) => ({ mode: 'simulation', decision, reason, state, execution: 'closed' });

  return Object.freeze({
    cancel() {
      if (state === 'pending') state = 'cancelled';
      return result('refused');
    },
    consume(current, { simulateLostAcknowledgement = false } = {}) {
      if (state !== 'pending') return result('refused', state === 'consumed' ? 'replay' : state);
      // Reserve the only attempt before comparison. Any uncertainty keeps it reserved.
      state = 'indeterminate';
      try {
        const now = clock();
        if (!Number.isSafeInteger(now) || now < 0) state = 'clock-unavailable';
        else if (now >= expiresAt) state = 'expired';
        else if (!matchesPlan(current) || current.digest !== approvedDigest) state = 'changed';
        else if (simulateLostAcknowledgement === false) {
          state = 'consumed';
          return result('recorded', 'dry-run-only');
        }
      } catch {
        // Keep the record in the terminal indeterminate state.
      }
      return result();
    }
  });
}
