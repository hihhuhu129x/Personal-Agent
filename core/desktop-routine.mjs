import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { exactKeys } from './tool-contract.mjs';
import { interruptible } from './agent.mjs';
import { measured } from './desktop-obligations.mjs';
import { diagnosePc } from './pc-diagnostics.mjs';
import { localTaskDate, sensitiveTask, taskBucket, validSavedTask } from './personal-task-schema.mjs';

const presets = ['pc-resources', 'task-reminders'];
const reminderBuckets = ['overdue','today','upcoming'];
const maxItems = 8;
const deadlineLimit = 3000;

async function resources(read, signal) {
  // Independent fixed reads preserve RAM if the CPU sampler fails or exceeds the deadline.
  const observe = async (tool, field, options, keys) => {
    try {
      const result = await interruptible(() => read({ ...options, includeOperatingSystem:false, signal,
        wait:milliseconds => delay(milliseconds,undefined,{ signal }) }),signal);
      const report = result?.[field];
      return measured({ tool, parameters:{} },report)
        && (tool !== 'cpu' || report.sampleMs <= deadlineLimit)
        ? Object.fromEntries(keys.map(key => [key,report[key]])) : null;
    } catch { return null; }
  };
  const [cpu,memory] = await Promise.all([
    observe('cpu','cpu',{ includeCpu:true, includeMemory:false },['utilizationPercent','sampleMs']),
    observe('ram','memory',{ includeCpu:false, includeMemory:true },['totalBytes','availableBytes','usedBytes'])
  ]);
  return { cpu,memory };
}

async function reminders(read, signal, now) {
  const response = await interruptible(() => read({ signal }),signal);
  if (!exactKeys(response,['tasks','withheld']) || !Array.isArray(response.tasks) || !Number.isInteger(response.withheld)
    || response.withheld < 0 || response.tasks.length + response.withheld > 128
    || !response.tasks.every(validSavedTask) || new Set(response.tasks.map(task => task.id)).size !== response.tasks.length) return null;
  const today = localTaskDate(now);
  const counts = { overdue:0, today:0, upcoming:0 };
  const matches = [];
  for (const task of response.tasks) {
    if (sensitiveTask(task)) continue;
    const bucket = taskBucket(task,today);
    if (!Object.hasOwn(counts,bucket)) continue;
    counts[bucket]++;
    matches.push({ id:task.id, title:task.title, dueDate:task.dueDate, bucket });
  }
  matches.sort((left,right) => reminderBuckets.indexOf(left.bucket) - reminderBuckets.indexOf(right.bucket)
    || left.dueDate.localeCompare(right.dueDate) || left.id.localeCompare(right.id));
  return { counts, items:matches.slice(0,maxItems).map(({ title,dueDate,bucket }) => ({ title,dueDate,bucket })),
    fingerprint:createHash('sha256').update(JSON.stringify(matches.map(({ id,dueDate,bucket }) => [id,dueDate,bucket]))).digest('hex') };
}

export async function runRoutine(request, { now = Date.now, signal:caller, deadlineMs = deadlineLimit, readers = {} } = {}) {
  if (!exactKeys(request,['version','operation','preset']) || request.version !== 1 || request.operation !== 'routine-run'
    || !presets.includes(request.preset)) return { version:1, status:'rejected', code:'invalid-routine' };
  const { preset } = request;
  const started = now();
  const at = new Date(started).toISOString();
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(),Math.max(0,Math.min(deadlineMs,deadlineLimit)));
  const signal = caller ? AbortSignal.any([caller,deadline.signal]) : deadline.signal;
  const response = (status, data) => ({ version:1, status, result:{ preset,at,...data } });
  try {
    signal.throwIfAborted();
    if (preset === 'pc-resources') {
      const data = await resources(readers.diagnose ?? diagnosePc,signal);
      if (caller?.aborted) return response('cancelled');
      if (!data.cpu && !data.memory) return response('unavailable');
      return response(data.cpu && data.memory ? 'completed' : 'partial',data);
    }
    const read = readers.tasks ?? (await import('./personal-task-store.mjs')).readTasks;
    const data = await reminders(read,signal,started);
    return caller?.aborted ? response('cancelled') : data ? response('completed',data) : response('unavailable');
  } catch { return response(caller?.aborted ? 'cancelled' : 'unavailable'); }
  finally { clearTimeout(timer); }
}
