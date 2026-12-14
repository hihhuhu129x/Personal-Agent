import { planRepositoryAction } from '../tools/action-plan.mjs';

export async function runActionPlan([repository, ...rest]) {
  if (!repository?.trim() || repository.startsWith('--') || rest.length) {
    console.error('Cú pháp: node core/cli.mjs github plan "<repository>"');
    return 2;
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  try {
    const plan = await planRepositoryAction(repository, { signal: controller.signal });
    const output = JSON.stringify(plan);
    if (Buffer.byteLength(output) + 1 > 32768) throw new RangeError('Plan output limit exceeded.');
    console.log(output);
    return 1;
  } catch (error) {
    const code = controller.signal.aborted ? 'cancelled' : error.name === 'TimeoutError' ? 'plan-timeout'
      : error instanceof RangeError ? 'plan-output-limit' : 'repository-unavailable';
    console.log(JSON.stringify({ kind: 'repository-action-preview', status: 'blocked', execution: 'closed', code }));
    return code === 'cancelled' ? 130 : 1;
  } finally {
    process.off('SIGINT', cancel);
  }
}
