import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { isDeepStrictEqual } from 'node:util';
import { lstat, mkdir, mkdtemp, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exactKeys, isRecord } from './tool-contract.mjs';
import { githubUrl } from './github-url.mjs';
import { readWindowsDriveType } from './windows-volume.mjs';
import { readBoundedFile, readRepositoryCommit } from '../tools/github-agent.mjs';
import { reviewRepository, unsupportedNpmWorkflowMarkers } from '../tools/repository-review.mjs';
import { directoryIdentity, snapshotProject } from './trusted-snapshot.mjs';
import { fingerprintRuntime, listProjectRuntimes, readProjectRuntime, runtimeReport, validRuntimeId } from './trusted-runtime.mjs';
import { explainProjectFailure, filterProjectOutput, privateKeyBoundary } from './trusted-diagnostics.mjs';
import { sensitiveKnowledge } from './knowledge/sensitive.mjs';

const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const projects = path.join(root, 'projects');
const workRoot = path.join(projects, '.trusted-work');
const windows = process.env.SystemRoot;
const nodeDir = path.dirname(process.execPath);
const git = path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'cmd', 'git.exe');
const system32 = windows && path.join(windows, 'System32');
const maxOutput = 20 * 1024;
// At most six JSON bytes per input byte, leaving room for the rest of the 60 KiB frame.
const logBytes = 8 * 1024;
const npmOutputLimit = 64 * 1024 * 1024;
const approvalMs = 120_000;
const commands = ['install', 'start', 'build', 'test'];
const groups = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const checkoutId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const commitId = /^[a-f0-9]{40}$/u;
const digestId = /^[a-f0-9]{64}$/u;
const validContinuation = value => exactKeys(value, ['snapshot', 'runtimeDigest'])
  && typeof value.snapshot === 'string' && digestId.test(value.snapshot)
  && typeof value.runtimeDigest === 'string' && digestId.test(value.runtimeDigest);
const reply = (status, code, result) => ({ version: 1, status, code, result });
const skipped = (status, code, result) => reply(status, code, { ...result, execution: 'not-spawned' });

export { githubUrl };

function captureLog() {
  const head = Buffer.alloc(logBytes / 2);
  const tail = Buffer.alloc(logBytes / 2);
  let headBytes = 0;
  let tailBytes = 0;
  let cursor = 0;
  let privateKey = false, boundary = '';
  const detector = new StringDecoder('utf8');
  return {
    append(chunk) {
      if (!privateKey) {
        const text = boundary + detector.write(chunk);
        privateKey = privateKeyBoundary.test(text);
        boundary = text.slice(-128);
      }
      const prefix = Math.min(chunk.length, head.length - headBytes);
      chunk.copy(head, headBytes, 0, prefix);
      headBytes += prefix;
      const rest = chunk.subarray(Math.max(prefix, chunk.length - tail.length));
      const first = Math.min(rest.length, tail.length - cursor);
      rest.copy(tail, cursor, 0, first);
      rest.copy(tail, 0, first);
      cursor = (cursor + rest.length) % tail.length;
      tailBytes = Math.min(tail.length, tailBytes + rest.length);
    },
    result(outputBytes) {
      const first = head.subarray(0, headBytes);
      const last = tailBytes < tail.length ? tail.subarray(0, tailBytes)
        : Buffer.concat([tail.subarray(cursor), tail.subarray(0, cursor)]);
      const outputTruncated = outputBytes > logBytes;
      let output;
      if (outputTruncated) {
        // Drop an incomplete UTF-8 character on either side of the omitted bytes.
        let start = 0;
        while (start < Math.min(last.length, 3) && (last[start] & 0xc0) === 0x80) start++;
        const front = new StringDecoder('utf8').write(first);
        const back = last.subarray(start).toString('utf8');
        const boundary = back.search(/[\n\u0000]/u);
        output = front.slice(0, Math.max(0, front.lastIndexOf('\n') + 1)) + '\n\n[… đã lược phần giữa nhật ký …]\n\n'
          + (boundary < 0 ? '' : back.slice(boundary + 1));
      } else {
        output = Buffer.concat([first, last]).toString('utf8');
      }
      return { output: filterProjectOutput(output, privateKey), outputBytes, retainedOutputBytes: headBytes + tailBytes, outputTruncated };
    }
  };
}

function command(executable, args, cwd, env, timeout, limit = maxOutput, log = null) {
  return new Promise(resolve => {
    const child = spawn(executable, args, { cwd, env, windowsHide: true, shell: false,
      stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let bytes = 0;
    let reason, spawned = false;
    child.once('spawn', () => { spawned = true; });
    const output = () => log ? log.result(bytes) : { output: Buffer.concat(chunks).toString('utf8') };
    const stop = code => {
      if (reason) return;
      reason = code;
      // The GUI owns a kill-on-close Windows Job for this bridge and all descendants.
      child.kill();
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      clearTimeout(timer);
      resolve({ code: reason, spawned, ...output() });
    };
    const collect = chunk => {
      if (reason) return;
      if (log) log.append(chunk);
      else if (bytes < limit) chunks.push(chunk.subarray(0, limit - bytes));
      bytes += chunk.length;
      if (bytes > limit) stop(log ? 'output-spam-limit' : 'output-limit');
    };
    const timer = setTimeout(() => stop('command-timeout'), timeout);
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', () => { reason ??= 'command-unavailable'; });
    child.on('close', exit => {
      clearTimeout(timer);
      resolve({ exit, code: reason ?? (exit === 0 ? undefined : 'command-failed'), spawned, ...output() });
    });
  });
}

function hostEnvironment(directory, selectedNodeDir = nodeDir) {
  return { SystemRoot: windows, WINDIR: windows, ComSpec: path.join(system32, 'cmd.exe'),
    PATH: [selectedNodeDir, system32, windows, path.dirname(git)].join(';'),
    PATHEXT: '.COM;.EXE;.BAT;.CMD', TEMP: directory, TMP: directory,
    USERPROFILE: directory, HOME: directory, APPDATA: directory, LOCALAPPDATA: directory };
}

async function projectRoot() {
  if (path.parse(root).root.toLowerCase() !== 'd:\\') throw new Error('projects-drive-required');
  if ((await readWindowsDriveType('D:')).status !== 'ok') throw new Error('projects-drive-required');
  await directoryIdentity(root);
  await mkdir(projects, { recursive: true });
  await directoryIdentity(projects);
}

async function withWork(action) {
  await mkdir(workRoot, { recursive: true });
  const parentIdentity = await directoryIdentity(workRoot);
  const directory = await mkdtemp(path.join(workRoot, 'attempt-'));
  const identity = await directoryIdentity(directory);
  const stable = async () => await directoryIdentity(workRoot) === parentIdentity && await directoryIdentity(directory) === identity;
  try {
    if (!await stable()) throw new Error('work-area-changed');
    const cache = path.join(directory, 'cache');
    await mkdir(cache);
    const cacheIdentity = await directoryIdentity(cache);
    const configs = ['user.npmrc', 'global.npmrc'].map(name => path.join(directory, name));
    const identities = [];
    for (const file of configs) {
      await writeFile(file, '', { flag: 'wx' });
      const stat = await lstat(file, { bigint: true });
      identities.push(stat.dev + ':' + stat.ino);
    }
    const check = async () => {
      if (!await stable() || await directoryIdentity(cache) !== cacheIdentity) throw new Error('work-area-changed');
      for (let i = 0; i < configs.length; i++) {
        const file = configs[i];
        const stat = await lstat(file, { bigint: true });
        const config = await readBoundedFile(file, 1);
        if (!stat.isFile() || stat.nlink !== 1n || stat.dev + ':' + stat.ino !== identities[i]
          || config.status !== 'ok' || config.buffer.length !== 0) throw new Error('work-area-changed');
      }
    };
    return await action({ directory, check, args: ['--cache=' + cache, '--userconfig=' + configs[0], '--globalconfig=' + configs[1]] });
  } finally {
    // Remove only the fresh directory we created under the checked parent.
    if (path.dirname(directory) === workRoot && await stable().catch(() => false))
      await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

async function readText(directory, name, limit) {
  const result = await readBoundedFile(path.join(directory, name), limit);
  return result.status === 'ok' ? result.buffer.toString('utf8') : null;
}

function parseProjectJson(text, code) {
  try { return JSON.parse(text); }
  catch { throw new Error(code); }
}

async function projectReport(directory) {
  const raw = await readText(directory, 'package.json', 32 * 1024);
  const manifest = raw == null ? null : parseProjectJson(raw, 'invalid-manifest');
  if (manifest !== null && !isRecord(manifest)) throw new Error('invalid-manifest');
  const readmeText = await readText(directory, 'README.md', 16 * 1024)
    ?? await readText(directory, 'readme.md', 16 * 1024);
  const readme = sensitiveKnowledge(readmeText ?? '') ? 'Đã ẩn README có dấu hiệu chứa dữ liệu nhạy cảm.' : readmeText?.slice(0, 3500);
  const lock = await lstat(path.join(directory, 'package-lock.json')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  const shrinkwrap = await lstat(path.join(directory, 'npm-shrinkwrap.json')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  const npmrcFile = await readBoundedFile(path.join(directory, '.npmrc'), 1024);
  const npmrc = npmrcFile.status === 'ok' ? npmrcFile.buffer.toString('utf8').split(/\r?\n/u)
    .map(line => line.trim()).filter(Boolean) : [];
  const npmrcSupported = npmrcFile.status === 'missing' || (npmrcFile.status === 'ok'
    && npmrc.every(line => /^(?:package-lock|engine-strict)\s*=\s*(?:true|false)$/iu.test(line)));
  const markers = manifest && await Promise.all(unsupportedNpmWorkflowMarkers.map(name => lstat(path.join(directory, name)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  })));
  const supported = !!manifest && npmrcSupported && !Object.hasOwn(manifest, 'workspaces') && !markers.some(Boolean)
    && (!manifest.packageManager || /^npm@/u.test(manifest.packageManager))
    && (!lock || (lock.isFile() && lock.nlink === 1 && !lock.isSymbolicLink()));
  const fixedNpm = ['--ignore-scripts', '--no-audit', '--no-fund',
    '--registry=https://registry.npmjs.org/', '--workspaces=false'];
  const installAllowed = supported && !shrinkwrap && !manifest.overrides && groups.every(key => !manifest[key]
    || (isRecord(manifest[key]) && Object.values(manifest[key]).every(spec => typeof spec === 'string'
      && /^(?:[a-z][a-z\d._-]*|[\d*~^<>=][a-z\d.*~^<>= +|\-]*)$/iu.test(spec))));
  const lockText = installAllowed && lock ? await readText(directory, 'package-lock.json', 2 * 1024 * 1024) : null;
  const lockfile = lockText ? parseProjectJson(lockText, 'invalid-lockfile') : null;
  const registryLock = !lock || (isRecord(lockfile?.packages) && Object.values(lockfile.packages).every(entry =>
    isRecord(entry) && !entry.link && (entry.resolved === undefined
      || (typeof entry.resolved === 'string' && entry.resolved.startsWith('https://registry.npmjs.org/')))));
  const steps = installAllowed && registryLock ? {
    install: { args: [...fixedNpm, ...(lock ? ['ci'] : ['install', '--no-package-lock'])] }
  } : {};
  for (const name of commands.slice(1)) {
    const script = manifest?.scripts?.[name];
    if (supported && typeof script === 'string' && script.trim() && script.length <= 512
      && !/[\p{Cc}\p{Cf}]/u.test(script) && !sensitiveKnowledge(script)
      && !(name === 'test' && /no test specified/iu.test(script))) steps[name] = { args: [...fixedNpm, 'run', name], script };
  }
  const dependencies = group => Object.entries(isRecord(group) ? group : {}).filter(([name, version]) =>
    !sensitiveKnowledge(name + '=' + String(version))).slice(0, 24)
    .map(([name, version]) => [name.slice(0, 160), String(version).slice(0, 160)]);
  const engineRequirements = Object.fromEntries(['node', 'npm'].filter(key => isRecord(manifest?.engines)
    && Object.hasOwn(manifest.engines, key)).map(key => [key, manifest.engines[key]]));
  const missingScripts = manifest ? commands.slice(1).filter(name => !Object.hasOwn(manifest.scripts ?? {}, name)) : [];
  const packageName = typeof manifest?.name === 'string' && manifest.name.length <= 160
    && !sensitiveKnowledge(manifest.name) ? manifest.name : null;
  return { readme, packageName, engines: dependencies(manifest?.engines), engineRequirements,
    packageManager: String(manifest?.packageManager ?? '').slice(0, 120),
    dependencies: dependencies(manifest?.dependencies), devDependencies: dependencies(manifest?.devDependencies),
    optionalDependencies: dependencies(manifest?.optionalDependencies), peerDependencies: dependencies(manifest?.peerDependencies),
    npmSettings: npmrcSupported ? npmrc : ['Cấu hình npm của dự án nằm ngoài phạm vi hỗ trợ.'],
    ...(steps.install && !lock && { reproducibility: 'Thiếu package-lock.json. Phiên bản dependency được phân giải có thể khác giữa các lần cài.' }),
    ...(supported && !steps.install && { installNotice: 'Bước cài chỉ hỗ trợ dependencies npm registry đơn giản.' }),
    ...(!supported && { installNotice: 'Checkout chỉ có báo cáo. Luồng chạy hỗ trợ dự án Node.js/npm đơn trong cấu hình cho phép.' }),
    missingScripts, recommended: ['install', 'build', 'test', 'start'].filter(action => steps[action]), steps };
}

async function savedInstall(id) {
  const text = await readText(projects, id + '.install', 256);
  let record;
  try { record = JSON.parse(text); } catch { return null; }
  const legacy = exactKeys(record, ['digest', 'hasModules']);
  const newRecord = exactKeys(record, ['version', 'digest', 'hasModules', 'runtimeDigest']) && record.version === 2;
  return (legacy || ((newRecord || exactKeys(record, ['digest', 'hasModules', 'runtimeDigest']))
    && typeof record.runtimeDigest === 'string' && /^[a-f0-9]{64}$/u.test(record.runtimeDigest)))
    && typeof record.digest === 'string' && /^[a-f0-9]{64}$/u.test(record.digest) && typeof record.hasModules === 'boolean'
    ? record : null;
}

async function saveInstall(id, { installDigest: digest, hasModules }, runtimeDigest) {
  const temp = path.join(projects, id + '.' + randomUUID() + '.tmp');
  try {
    await writeFile(temp, JSON.stringify({ version: 2, digest, hasModules, runtimeDigest }), { flag: 'wx' });
    await rename(temp, path.join(projects, id + '.install'));
  } finally {
    await unlink(temp).catch(() => {});
  }
}

async function installState(id, directory) {
  const record = await savedInstall(id);
  const modules = await lstat(path.join(directory, 'node_modules')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (record) return record.hasModules && !modules?.isDirectory() ? 'missing' : 'recorded';
  return modules?.isDirectory() ? 'present' : 'not-recorded';
}

async function checkoutReport(id, directory) {
  const { engineRequirements, ...report } = await projectReport(directory);
  const review = await reviewRepository(directory).catch(() => null);
  return { ...report, runtimeOptions: await listProjectRuntimes(root, engineRequirements),
    installState: await installState(id, directory),
    reviewStatus: review?.status ?? 'unavailable',
    scope: 'Đã đọc checkout cục bộ trong projects. Kiểm tra tĩnh chưa xác định mức an toàn hoặc khả năng chạy.',
    risks: review?.risks.slice(0, 12).map(({ code, source }) => code + ' [' + source.path + ']') ?? [],
    reviewLimits: review ? [...review.limitations, 'Kết quả chạy, dependency lúc cài và rủi ro ngoài phần đã đọc chưa được xác minh.']
      : ['Không hoàn tất đánh giá tĩnh. Các rủi ro còn chưa xác định.'] };
}

async function verifyVersions(runtime, work, env) {
  const npmArgs = [runtime.npmCli, '--offline', '--no-update-notifier', ...work.args, '--version'];
  const node = await command(runtime.executable, ['--version'], runtime.directory, env, 3000, 1024);
  if (node.code || node.output.trim() !== 'v' + runtime.node) return false;
  const npm = await command(runtime.executable, npmArgs, runtime.directory, env, 4000, 2048);
  // npm can print engine notices before its own version.
  return !npm.code && npm.output.trim().split(/\r?\n/u).at(-1) === runtime.npm;
}

async function readReceipt(name) {
  const receipt = JSON.parse(await readText(projects, name, 1024));
  const accepted = exactKeys(receipt, ['version', 'url', 'commit', 'identity', 'snapshot'])
    && receipt.version === 2 && typeof receipt.snapshot === 'string' && digestId.test(receipt.snapshot);
  return (accepted || exactKeys(receipt, ['url', 'commit', 'identity']))
    && githubUrl(receipt.url) === receipt.url && typeof receipt.commit === 'string' && commitId.test(receipt.commit)
    && typeof receipt.identity === 'string' ? receipt : null;
}

async function saveReceipt(name, previous, snapshot) {
  const temp = path.join(projects, randomUUID() + '.tmp');
  try {
    await writeFile(temp, JSON.stringify({ ...previous, version: 2, snapshot }), { flag: 'wx' });
    if (!isDeepStrictEqual(await readReceipt(name), previous)) throw new Error('checkout-mismatch');
    await rename(temp, path.join(projects, name));
  } finally { await unlink(temp).catch(() => {}); }
}

async function sameCheckout(directory, receipt) {
  try { return receipt.identity === await directoryIdentity(directory) && receipt.commit === await readRepositoryCommit(directory); }
  catch { return false; }
}

async function reviewCheckout(id, directory, receipt, progress) {
  progress('inspect');
  const before = await snapshotProject(directory, counters => progress('snapshot', counters));
  const report = await checkoutReport(id, directory);
  const after = await snapshotProject(directory, counters => progress('recheck', counters));
  if (before.digest !== after.digest || !await sameCheckout(directory, receipt)) throw new Error('project-changed');
  return reply('completed', undefined, { url: receipt.url, id, directory, commit: receipt.commit, ...report,
    reviewSnapshot: after.digest, checkoutAccepted: receipt.snapshot === after.digest });
}

async function dispatch(input, next, emit) {
  const cloning = input?.operation === 'trusted-clone';
  const opening = input?.operation === 'trusted-open';
  const accepting = input?.operation === 'trusted-accept';
  const running = input?.operation === 'trusted-run';
  const hasRuntime = running && Object.hasOwn(input, 'runtimeId');
  const hasContinuation = running && Object.hasOwn(input, 'continuation');
  const hasVerification = running && Object.hasOwn(input, 'verifyResult');
  const runKeys = ['version', 'operation', 'url', 'id', 'commit', 'action'];
  if (hasRuntime) runKeys.push('runtimeId');
  if (hasContinuation) runKeys.push('continuation');
  if (hasVerification) runKeys.push('verifyResult');
  const url = githubUrl(input?.url);
  if (!isRecord(input) || input.version !== 1 ||
    !(cloning ? url && exactKeys(input, ['version', 'operation', 'url'])
      : typeof input.id === 'string' && input.id.length === 36 && checkoutId.test(input.id)
      && (opening ? exactKeys(input, ['version', 'operation', 'id'])
      : accepting ? exactKeys(input, ['version', 'operation', 'id', 'snapshot'])
        && typeof input.snapshot === 'string' && digestId.test(input.snapshot)
      : running && url && exactKeys(input, runKeys) && (!hasRuntime || validRuntimeId(input.runtimeId))
        && (!hasContinuation || validContinuation(input.continuation)) && (!hasVerification || input.verifyResult === true)
        && typeof input.commit === 'string' && input.commit.length === 40 && commitId.test(input.commit)
        && commands.includes(input.action)))) {
    return reply('rejected', 'invalid-request');
  }
  if (process.platform !== 'win32' || !system32) return reply('blocked', 'windows-required');
  if (Number(process.versions.node.split('.')[0]) < 22) return reply('blocked', 'unsupported-runtime');
  const identity = await command(path.join(system32, 'whoami.exe'), ['/groups', '/fo', 'csv', '/nh'],
    root, hostEnvironment(root), 3000, 4096);
  if (!identity.output.split(/\r?\n/u).some(line => line.includes('"S-1-16-8192"')) || identity.code) {
    return reply('blocked', 'standard-user-required');
  }
  await projectRoot();
  const progress = (phase, counters) => emit(reply('progress', undefined, { phase, ...counters }));
  const id = cloning ? randomUUID() : input.id;
  const directory = path.join(projects, id);
  const receiptName = id + '.json';
  if (cloning) return withWork(async work => {
    progress('clone');
    await mkdir(directory);
    const env = { ...hostEnvironment(work.directory), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL',
      GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'https', GIT_CEILING_DIRECTORIES: root };
    const fixed = ['-c', 'credential.helper=', '-c', 'core.hooksPath=NUL', '-c', 'http.followRedirects=false'];
    const result = await command(git, [...fixed, 'clone', '--template=', '--no-recurse-submodules', '--depth=1', '--',
      url, directory], projects, env, 120_000);
    if (result.code) return reply('failed', result.code, { directory, output: filterProjectOutput(result.output) });
    const revision = await command(git, [...fixed, 'rev-parse', '--verify', 'HEAD'], directory, env, 5000, 4096);
    const commit = revision.output.trim();
    if (revision.code || !commitId.test(commit)) return reply('failed', 'revision-unavailable');
    const identity = await directoryIdentity(directory);
    const receipt = { url, commit, identity };
    const report = await reviewCheckout(id, directory, receipt, progress);
    await writeFile(path.join(projects, receiptName), JSON.stringify(receipt), { flag: 'wx' });
    return report;
  });

  const receipt = await readReceipt(receiptName);
  if (!receipt || !await sameCheckout(directory, receipt)) return skipped('rejected', 'checkout-mismatch');
  if (opening) return reviewCheckout(id, directory, receipt, progress);
  if (accepting) {
    const reviewed = await reviewCheckout(id, directory, receipt, progress);
    if (reviewed.result.reviewSnapshot !== input.snapshot) return skipped('rejected', 'project-changed');
    await saveReceipt(receiptName, receipt, input.snapshot);
    return reply('completed', undefined, { ...reviewed.result, checkoutAccepted: true });
  }
  if (receipt.url !== url || receipt.commit !== input.commit) return skipped('rejected', 'checkout-mismatch');
  if (!receipt.snapshot) return skipped('blocked', 'checkout-review-required');
  const before = await snapshotProject(directory, counters => progress('snapshot', counters));
  if (before.digest !== receipt.snapshot) return skipped('rejected', 'checkout-review-required');
  const report = await projectReport(directory);
  const plan = report.steps[input.action];
  if (!plan) return reply('blocked', 'step-unavailable', { action: input.action,
    observation: report.missingScripts.includes(input.action) ? 'package.json chưa khai báo script ' + input.action + '.'
      : 'Manifest hoặc cấu hình checkout không cung cấp bước npm được hỗ trợ.',
    suggestion: 'Đối chiếu mục scripts và tên bước trong package.json. Nếu dự án dùng hệ khác, tiếp tục bằng báo cáo chỉ đọc.' });
  const selected = await readProjectRuntime(root, input.runtimeId ?? 'agent');
  if (!selected) return reply('blocked', 'runtime-unavailable');
  const runtime = runtimeReport(selected, report.engineRequirements);
  if (runtime.checks.some(check => check.status === 'mismatch' || check.status === 'unknown')) {
    const mismatch = runtime.checks.some(check => check.status === 'mismatch');
    return reply('blocked', mismatch ? 'runtime-mismatch' : 'runtime-compatibility-unverified', { action: input.action, runtime,
      observation: mismatch ? 'Runtime đã chọn không đáp ứng engines trong package.json.' : 'Dải engines chưa đối chiếu được với runtime đã chọn.',
      suggestion: 'So giá trị khai báo và phiên bản trong báo cáo. Chọn runtime phù hợp đã có, rồi mở phê duyệt mới.' });
  }
  progress('runtime');
  const runtimeDigest = await fingerprintRuntime(selected);
  const continuation = snapshot => ({ snapshot: snapshot.digest, runtimeDigest });
  if (input.continuation && (input.continuation.snapshot !== before.digest || input.continuation.runtimeDigest !== runtimeDigest))
    return skipped('rejected', 'workflow-changed');
  const installed = input.action === 'install' ? await savedInstall(id) : null;
  if (installed?.version === 2 && installed.digest === before.installDigest && installed.runtimeDigest === runtimeDigest
    && (await snapshotProject(directory)).digest === before.digest
    && await sameCheckout(directory, receipt) && isDeepStrictEqual(await readReceipt(receiptName), receipt)) {
    return skipped('completed', undefined, { action: input.action, installState: 'current', runtime,
      ...(input.verifyResult && { continuation: continuation(before) }) });
  }
  return withWork(async work => {
    const nonce = randomUUID();
    const installing = input.action === 'install';
    const argv = [selected.npmCli, ...work.args, ...plan.args];
    const timeoutMs = installing ? 300_000 : 120_000;
    const deadline = performance.now() + approvalMs;
    const expired = () => performance.now() >= deadline;
    emit(reply('approval', undefined, { nonce, action: input.action, url, commit: input.commit, directory, snapshot: before.digest,
      executable: selected.executable, argv, script: plan.script, timeoutMs, runtime, runtimeDigest }));
    let timer;
    const approval = await Promise.race([next(), new Promise(resolve => {
      timer = setTimeout(resolve, approvalMs);
      timer.unref();
    })]).finally(() => clearTimeout(timer));
    if (approval === undefined || expired()) return skipped('rejected', 'approval-expired');
    if (!exactKeys(approval, ['version', 'nonce', 'allow']) || approval.version !== 1 || approval.nonce !== nonce
      || approval.allow !== true) return skipped('rejected', 'approval-required');
    const verifyCheckout = async () => await sameCheckout(directory, receipt)
      && isDeepStrictEqual(await readReceipt(receiptName), receipt)
      && isDeepStrictEqual((await projectReport(directory)).steps[input.action], plan)
      && (await snapshotProject(directory, counters => progress('recheck', counters))).digest === before.digest;
    const verifyRuntime = async () => {
      const reviewed = await readProjectRuntime(root, selected.id);
      return !!reviewed && isDeepStrictEqual(reviewed, selected) && await fingerprintRuntime(reviewed) === runtimeDigest;
    };
    if (!await verifyCheckout()) return skipped('rejected', 'project-changed');
    progress('runtime');
    if (!await verifyRuntime()) return skipped('rejected', 'runtime-changed');
    if (expired()) return skipped('rejected', 'approval-expired-recheck');
    await work.check();
    const env = hostEnvironment(work.directory, selected.directory);
    progress('verify-runtime');
    if (!await verifyVersions(selected, work, env)) return skipped('rejected',
      expired() ? 'approval-expired-recheck' : 'runtime-version-unverified', { runtime });

    if (expired()) return skipped('rejected', 'approval-expired-recheck');
    const [checkoutMatches, runtimeMatches] = await Promise.all([verifyCheckout(), verifyRuntime()]);
    if (expired()) return skipped('rejected', 'approval-expired-recheck');
    if (!checkoutMatches) return skipped('rejected', 'project-changed');
    if (!runtimeMatches) return skipped('rejected', 'runtime-changed');
    await work.check();
    if (!await sameCheckout(directory, receipt) || !isDeepStrictEqual(await readReceipt(receiptName), receipt))
      return skipped('rejected', 'project-changed');
    progress(installing ? 'install' : 'run');
    if (expired()) return skipped('rejected', 'approval-expired-recheck');
    const { spawned, ...result } = await command(selected.executable, argv, directory, env, timeoutMs,
      npmOutputLimit, captureLog());
    const observed = { action: input.action, ...result, runtime, execution: spawned ? 'spawned' : 'not-spawned',
      ...(spawned && { approvalNonce: nonce }) };
    if (result.code) return reply('failed', result.code, { ...observed, ...(installing && { installState: 'failed' }),
      ...explainProjectFailure(result.code, result.output, runtime) });
    if (!await sameCheckout(directory, receipt)) return reply('partial', 'checkout-postcheck-failed', observed);
    if (!installing && !input.verifyResult) return reply('completed', undefined, observed);
    try {
      const after = await snapshotProject(directory, counters => progress(installing ? 'postinstall' : 'verify-result', counters));
      if (!await sameCheckout(directory, receipt)) return reply('partial', 'checkout-postcheck-failed', observed);
      if (installing) await saveInstall(id, after, runtimeDigest);
      await saveReceipt(receiptName, receipt, after.digest);
      return reply('completed', undefined, { ...observed,
        ...(installing && { installState: 'installed' }), ...(input.verifyResult && { continuation: continuation(after) }) });
    } catch (error) {
      return reply('partial', snapshotErrors.has(error.message) ? error.message : installing
        ? 'install-record-unavailable' : 'workflow-evidence-unavailable',
      { ...observed, ...(installing && { installState: 'unverified' }) });
    }
  });
}

const snapshotErrors = new Set(['project-scope', 'project-changed', 'snapshot-invalid-name', 'snapshot-file-type',
  'reserved-project-area', 'work-area-changed',
  'snapshot-time-limit', 'snapshot-depth-limit', 'snapshot-source-entries', 'snapshot-source-bytes',
  'snapshot-dependencies-entries', 'snapshot-dependencies-bytes']);

async function* frames(input) {
  let pending = Buffer.alloc(0);
  for await (const chunk of input) {
    pending = Buffer.concat([pending, chunk]);
    let newline;
    while ((newline = pending.indexOf(10)) !== -1) {
      if (newline > 4096) throw new Error('invalid-request');
      yield JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(pending.subarray(0, newline)));
      pending = pending.subarray(newline + 1);
    }
    if (pending.length > 4096) throw new Error('invalid-request');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const iterator = frames(process.stdin);
  const next = async () => (await iterator.next()).value;
  const emit = message => {
    const text = JSON.stringify(message);
    console.log(Buffer.byteLength(text) <= 60 * 1024 ? text : JSON.stringify(reply('failed', 'output-limit')));
  };
  try { emit(await dispatch(await next(), next, emit)); }
  catch (error) {
    const known = [...snapshotErrors, 'projects-drive-required',
      'invalid-manifest', 'invalid-lockfile', 'invalid-request', 'runtime-unavailable'];
    emit(reply('rejected', known.includes(error.message) ? error.message : 'project-unavailable'));
  } finally { process.stdin.destroy(); }
}
