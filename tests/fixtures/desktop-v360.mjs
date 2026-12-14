import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export const project = name => 'Chẩn đoán dự án "' + name + '" bị lỗi.';
export const follow = {
  direct: ['npm error code ENOENT', 'npm ERR! code ENOENT\nnpm ERR! path config/local.json',
    "Error: ENOENT: no such file or directory, open 'config/local.json'"],
  paths: [['npm error code ENOENT; lỗi ở file cấu hình', null],
    ['npm error code ENOENT; file cấu hình "config/client.json"', 'config/client.json'],
    ['ENOENT khi mở đường dẫn "cấu hình/local.json"', 'cấu hình/local.json'],
    ['npm error code ENOENT; path config.json', 'config.json']],
  correction: ['Đính chính lỗi EACCES ban đầu: mã đúng là ENOENT, không phải EACCES. Trước đây từng gặp EBADENGINE. Sau khi thử lại, npm báo MODULE_NOT_FOUND cho sharp.',
    'The actual code was ENOENT, not EACCES. We previously saw EBADENGINE. The next run reports MODULE_NOT_FOUND for sharp.'],
  capacity: ['ENOENT','EPERM','EAI_AGAIN','EACCES','EBADENGINE']
};

export const situations = Object.freeze({
  E01: { question: 'Máy chạy chậm.', variants: ['ram-low','normal'],
    action: [['ram','processes'],['ram','cpu']], conclusion: ['memory-pressure','insufficient'] },
  E02: { question: 'Máy chạy chậm.', variants: ['cpu-high','normal'],
    action: [['ram','cpu','processes'],['ram','cpu']], conclusion: ['cpu-load','insufficient'] },
  E03: { question: 'Máy chạy chậm. Chỉ đo RAM.', variants: ['cpu-high'],
    action: [['ram']], conclusion: ['measurement'] },
  E04: { log: 'npm warn EBADENGINE, required Node >=18, current Node v18.8.0',
    action: [['analyze']], conclusion: ['engine-mismatch'], range: '>=22' },
  E05: { log: 'Error: Cannot find module "sharp"', variants: ['declared','undeclared'],
    action: [['analyze'],['analyze']], conclusion: ['dependency-declared','dependency-not-observed'] },
  E06: { log: 'npm error code ENOENT; path config/not-in-review.json',
    action: [['map']], conclusion: ['path-not-observed'] },
  E07: { log: 'npm error code EACCES; workspace apps/web', next: follow.correction[0],
    action: [[]], conclusion: ['corrected','open','open'] },
  E08: { log: 'npm error connect ECONNREFUSED localhost:4317',
    action: [[]], conclusion: ['insufficient'] }
});

const gib = 1024 ** 3;
export function windows(variant, calls) {
  const availableBytes = (variant === 'ram-low' ? 1 : 8) * gib;
  const memory = { status:'ok', availableBytes, totalBytes:16 * gib, usedBytes:16 * gib - availableBytes };
  const cpu = { status:'ok', utilizationPercent:variant === 'cpu-high' ? 94 : 36, sampleMs:125 };
  const processes = { status:'completed', logicalProcessors:8, topCpu:[], topMemory:[] };
  return { structured:true, readers:{
    diagnose: async options => {
      const ramRead = options.includeMemory !== false;
      const cpuRead = options.includeCpu !== false;
      if (ramRead) calls.push('ram');
      if (cpuRead) calls.push('cpu');
      return { ...(ramRead && {memory}), ...(cpuRead && {cpu}) };
    },
    processes: async () => { calls.push('processes'); return processes; },
    checkup: {
      system: async () => { calls.push('system'); return { status:'completed', memory, cpu }; },
      processes: async () => { calls.push('processes'); return processes; }
    }
  }, runCore: async intent => {
    calls.push(intent);
    return { status:'completed', result:{ status:'completed', kind:'pc-checkup',
      measurements:{ system:{status:'completed', memory, cpu}, processes },
      findings:[], observations:[], nextSteps:[], incomplete:[] } };
  } };
}

async function writeProject(folder, dependencies) {
  await mkdir(folder);
  await writeFile(join(folder, 'package.json'), JSON.stringify({
    name:'pa-fixture', version:'0.0.0', engines:{node:'>=22'}, dependencies,
    scripts:{test:'node must-not-run.mjs'}
  }));
  await writeFile(join(folder,'index.js'), 'throw Error("Fixture source must never execute");\n');
}

export async function projects(work) {
  const parent = await realpath(process.cwd());
  const temp = await mkdtemp(join(parent, 'pa-v360-fixture-'));
  try {
    const root = await realpath(temp);
    const declared = join(root, 'declared');
    const undeclared = join(root, 'undeclared');
    const limited = join(root, 'limited');
    await writeProject(declared, { sharp:'^0.33.0' });
    await writeProject(undeclared, { prettier:'^3.0.0' });
    await writeProject(limited, {});
    await mkdir(join(limited, 'node_modules'));
    await writeFile(join(limited, 'node_modules', 'irrelevant.js'), '// fixture\n');
    await mkdir(join(limited, 'config'));
    await Promise.all(Array.from({length:560}, (_, index) =>
      writeFile(join(limited, 'config', 'entry-' + index + '.json'), '{}')));
    return await work({ declared, undeclared, limited });
  } finally {
    const target = await realpath(temp);
    if (dirname(target) === parent && basename(target).startsWith('pa-v360-fixture-')) await rm(target, { recursive:true, force:true });
  }
}

export async function observe(conversation, id, roots, variant = 0) {
  const fixture = situations[id];
  const calls = [];
  const ask = (question, previous, adapters) => conversation({ question, session:previous?.session }, adapters);
  let prior;
  let reply;
  if (id <= 'E03') {
    reply = await ask(fixture.question, null, windows(fixture.variants[variant], calls));
  } else {
    const root = id === 'E06' ? roots.limited : id === 'E05' && variant === 1 ? roots.undeclared : roots.declared;
    if (id <= 'E06') prior = await ask(project(root));
    if (id === 'E07') prior = await ask(project('ScopeFixture'));
    reply = await ask(fixture.log, prior);
    if (id === 'E07') {
      prior = reply;
      reply = await ask(fixture.next, reply);
    }
    calls.push(...(reply.result?.calls ?? []).filter(call => call.source === 'host-tool').map(call => call.operation.tool));
    if (root && (await readdir(root)).includes('must-not-run.txt')) throw Error('Unexpected repository execution');
  }
  const state = reply.session?.task?.data;
  return { calls, status:reply.status, display:reply.display, result:reply.result, state, previous:prior?.session?.task?.data };
}
