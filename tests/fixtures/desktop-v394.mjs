// Gate U cases and expectations fixed before implementing routine dispatch.
export const rubric = Object.freeze({
  U01:'new windows are off and repeated ticks dispatch nothing', U02:'only affirmative GUI consent arms a named preset',
  U03:'manual run dispatches once and leaves the schedule off', U04:'monotonic 5/15/30/60 minute intervals',
  U05:'a run keeps its slot until the job has exited', U06:'foreground work, editors and confirmations suppress dispatch',
  U07:'pause suppresses ticks and resume starts a fresh interval', U08:'cancellation closes a real worker job before foreground dispatch',
  U09:'closing invalidates in-flight results and prevents later dispatch', U10:'sleep and wall-clock jump never replay missed intervals',
  U11:'exact CPU/RAM inputs and partial preservation of a valid sample', U12:'local due-date groups exclude closed tasks',
  U13:'both snapshot files stay byte-identical', U14:'offline routine dispatch emits no Ollama request',
  U15:'unknown preset, command and extra fields cannot reach a reader', U16:'routine leaves session, draft and trusted state intact',
  U17:'at most 20 RAM-only entries, bounded frames and zero routine dispatch for ordinary Ask',
  U18:'an occupied automation slot is refused in another window and released on close'
});
export const controls = Object.freeze({ 'auto-enable':'U01','ignore-busy-modal':'U06','allow-overlap':'U05',
  'accept-stale-generation':'U09','write-task':'U13','allow-command-preset':'U15','send-routine-to-model':'U14',
  'completed-overdue':'U12' });
export const utcClock = Date.parse('2026-12-05T18:00:00.000Z');
export const tasks = [
  ['today','2026-12-06','pending'], ['overdue','2026-12-05','in-progress'], ['upcoming','2026-12-13','pending'],
  ['closed','2026-12-04','completed'], ['cancelled','2026-12-04','cancelled'], ['later','2026-12-14','pending'],
  ['undated',null,'pending'], ['hidden','2026-12-05','pending']
];
export const cpu = Object.freeze({ status:'ok', utilizationPercent:37.5, sampleMs:502 });
export const memory = Object.freeze({ status:'ok', totalBytes:8192, availableBytes:3072, usedBytes:5120 });
