import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rm, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { githubUrl } from '../core/trusted-local.mjs';
import { snapshotProject } from '../core/trusted-snapshot.mjs';
import { explainProjectFailure, filterProjectOutput } from '../core/trusted-diagnostics.mjs';
import { fingerprintRuntime, listProjectRuntimes, readProjectRuntime } from '../core/trusted-runtime.mjs';
import { compareVersionRange } from '../tools/node-version-range.mjs';

const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const bridge = path.join(root, 'core', 'trusted-local.mjs');
const url = 'https://github.com/example/fixture.git';

async function ask(input, approve, { onProgress, preload } = {}) {
  const child = spawn(process.execPath, [...(preload ? ['--import', 'data:text/javascript,' + encodeURIComponent(preload)] : []), bridge],
    { cwd: root, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  const results = [];
  const progress = [];
  let errors = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
  const lines = createInterface({ input: child.stdout });
  const timer = setTimeout(() => child.kill(), 35_000);
  child.stdin.write(JSON.stringify(input) + '\n');
  if (!approve) child.stdin.end();
  try {
    for await (const line of lines) {
      assert.ok(Buffer.byteLength(line) <= 60 * 1024, 'Bridge frame exceeds the WinForms limit');
      const data = JSON.parse(line);
      if (data.status === 'progress') {
        progress.push(data.result);
        await onProgress?.(data.result.phase);
        continue;
      }
      results.push(data);
      if (data.status === 'approval' && approve) {
        child.stdin.end(JSON.stringify(await approve(data.result)) + '\n');
      }
    }
    assert.equal(await closed, 0);
    assert.equal(errors, '');
    return Object.assign(results, { progress });
  } finally {
    clearTimeout(timer);
    child.kill();
  }
}

test('strict public GitHub acquisition URL and closed command catalog', async () => {
  assert.equal(githubUrl('https://github.com/example/fixture/'), url);
  assert.equal(githubUrl(url), url);
  const longest = 'https://github.com/example/' + 'x'.repeat(100);
  assert.equal(githubUrl(longest), longest + '.git');
  assert.equal(githubUrl(longest + '.git'), longest + '.git');
  for (const invalid of [null, 'git@github.com:example/fixture', url + '?query=1',
    url.replace('github.com', 'github.com@evil.example'), url + '\n',
    'https://github.com/example/../../fixture', 'https://github.com/example/fixture%2fgit', longest + 'x']) {
    assert.equal(githubUrl(invalid), null);
  }
  for (const request of [
    { version: 1, operation: 'trusted-clone', url, directory: 'D:\\' },
    { version: 1, operation: 'trusted-run', url, id: randomUUID(), commit: 'a'.repeat(40), action: 'cmd' },
    { version: 1, operation: 'trusted-run', url, id: randomUUID(), commit: 'a'.repeat(40), action: 'test',
      runtimeId: '..\\node.exe' },
    { version: 1, operation: 'trusted-run', url, id: '../', commit: 'a'.repeat(40), action: 'test' }
  ]) assert.equal((await ask(request))[0].code, 'invalid-request');
});

test('diagnoses observed runtime and dependency failures while preserving ordinary failures', () => {
  const runtime = { node: '26.13.1' };
  const trace = 'TypeError: util.isDate is not a function\n    at C:\\fixture\\node_modules\\core-assert\\index.js:174\n'
    + '    at C:\\fixture\\node_modules\\eslint-plugin-ava\\rules\\fixture.js:12';
  const compatibility = explainProjectFailure('command-failed', trace, runtime);
  assert.match(compatibility.observation, /core-assert và eslint-plugin-ava.*v23/u);
  assert.match(compatibility.suggestion, /Node\.js 22.*test đầy đủ/u);
  assert.doesNotMatch(explainProjectFailure('command-failed', trace, { node: '22.23.5' }).observation, /đã bỏ/u);
  for (const [log, expected] of [
    ['npm error EBADENGINE', /phiên bản Node\.js hoặc npm/u],
    ['Error [ERR_REQUIRE_ESM]', /CommonJS/u],
    ['npm error ERESOLVE', /cây phiên bản dependency/u],
    ['ERR_DLOPEN_FAILED', /module native/u],
    ['AssertionError: expected 0', /kết thúc với lỗi/u]
  ]) assert.match(explainProjectFailure('command-failed', log, runtime).observation, expected);
});

test('matches common stable engines ranges without claiming unsupported syntax is a mismatch', () => {
  for (const [version, declared, status] of [
    ['26.13.1', '>=12', 'matches'],
    ['11.20.0', '^10.9.0 || 11.x', 'matches'],
    ['26.13.1', '>=22 <23', 'mismatch'],
    ['22.23.5', '>= 22 < 23', 'matches'],
    ['11.20.0', '~11.19', 'mismatch'],
    ['0.0.4', '^0.0.3', 'mismatch'],
    ['22.0.0', '20 - 22', 'unknown'],
    ['22.0.0-rc.1', '>=22', 'unknown']
  ]) assert.equal(compareVersionRange(version, declared), status);
});

test('an explicit portable runtime is discovered from its own Node/npm pair and pins its npm files', async t => {
  if (!['x64', 'arm64'].includes(process.arch)) return;
  const base = await mkdtemp(path.join(await realpath(os.tmpdir()), 'pa-runtime-fixture-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const id = 'node-v22.23.5-win-' + process.arch;
  const selected = path.join(base, 'runtimes', id);
  const npm = path.join(selected, 'node_modules', 'npm');
  await mkdir(path.join(npm, 'bin'), { recursive: true });
  await writeFile(path.join(selected, 'node.exe'), 'synthetic executable metadata');
  const cli = path.join(npm, 'bin', 'npm-cli.js');
  await writeFile(cli, 'fixture');
  const manifest = path.join(npm, 'package.json');
  await writeFile(manifest, '{"name":"npm","version":"10.9.9"}');
  const choices = await listProjectRuntimes(base, { node: '22.x', npm: '^11' });
  const portable = choices.find(runtime => runtime.id === id);
  assert.deepEqual(portable.checks.map(check => check.status), ['matches', 'mismatch']);
  const runtime = await readProjectRuntime(base, id);
  assert.equal(runtime.executable, path.join(selected, 'node.exe'));
  assert.equal(runtime.npmCli, cli);
  const before = await fingerprintRuntime(runtime);
  await writeFile(cli, 'updated');
  assert.notEqual(await fingerprintRuntime(runtime), before);
  await writeFile(manifest, '{"name":"other","version":"10.9.9"}');
  assert.equal(await readProjectRuntime(base, id), null);
  assert.equal(await readProjectRuntime(base, '../' + id), null);
});

test('dependency contents remain bound to approvals within a separate bounded snapshot', async t => {
  const directory = await mkdtemp(path.join(await realpath(os.tmpdir()), 'pa-snapshot-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const deps = path.join(directory, 'node_modules');
  const cache = path.join(directory, '.pa-runtime');
  const entry = path.join(deps, 'sample.js');
  const source = path.join(directory, 'app.js');
  await mkdir(deps);
  await writeFile(entry, 'ab');
  await writeFile(source, 'cd');
  const frames = [];
  const first = await snapshotProject(directory, counts => frames.push(counts));
  assert.deepEqual(frames[0], { entries: 0, bytes: 0 });
  assert.deepEqual(frames.at(-1), { entries: 3, bytes: 4 });
  await mkdir(cache);
  await writeFile(path.join(cache, 'generated'), 'developer fixture');
  await assert.rejects(snapshotProject(directory), { message: 'reserved-project-area' });
  await rm(path.join(cache, 'generated'));
  await rm(cache, { recursive: true });
  assert.deepEqual(await snapshotProject(directory), first);
  await writeFile(source, 'ef');
  const changedSource = await snapshotProject(directory);
  assert.notEqual(changedSource.digest, first.digest);
  assert.equal(changedSource.installDigest, first.installDigest);
  await writeFile(entry, 'gh');
  const changedDependencies = await snapshotProject(directory);
  assert.notEqual(changedDependencies.digest, changedSource.digest);
  assert.notEqual(changedDependencies.installDigest, changedSource.installDigest);
  const hardlink = path.join(deps, 'hardlink.js');
  await link(entry, hardlink);
  await assert.rejects(snapshotProject(directory), { message: 'snapshot-file-type' });
  await rm(hardlink);
  await truncate(source, 128 * 1024 ** 2 + 1);
  await assert.rejects(snapshotProject(directory), { message: 'snapshot-source-bytes' });
  await truncate(source, 0);
  await truncate(entry, 384 * 1024 ** 2 + 1);
  await assert.rejects(snapshotProject(directory), { message: 'snapshot-dependencies-bytes' });
});

test('trusted logs hide credential-bearing headers, variables, URLs and private keys', () => {
  const lines = ['postgresql://fixture:db-marker@localhost/fixture', 'npm_config__auth=auth-marker',
    '_auth=short-marker', 'AWS_SECRET_ACCESS_KEY=aws-marker', 'PRIVATE_KEY=key-marker', 'DB_PASS=db-marker',
    'Cookie: fixture=cookie-marker', 'Set-Cookie: fixture=set-marker', 'Proxy-Authorization: Basic proxy-marker'];
  assert.equal(filterProjectOutput(lines.join('\n')), lines.map(() => '[ẩn]').join('\n'));
  assert.doesNotMatch(filterProjectOutput('-----BEGIN PRIVATE KEY-----\nfixture-marker\n-----END PRIVATE KEY-----'), /fixture-marker/u);
  assert.match(filterProjectOutput('ECONNREFUSED\n' + lines[0]), /^ECONNREFUSED\n\[ẩn\]/u);
});

if (process.platform === 'win32' && path.parse(root).root.toLowerCase() === 'd:\\') {
  test('Windows trusted bridge requires a fresh decision and binds the reviewed tree', async t => {
    const id = randomUUID();
    const projects = path.join(root, 'projects');
    const directory = path.join(projects, id);
    const receipt = directory + '.json';
    const marker = path.join(directory, 'ran.txt');
    const script = path.join(directory, 'fixture.mjs');
    const commit = 'a'.repeat(40);
    await mkdir(directory, { recursive: true });
    await mkdir(path.join(directory, '.git'));
    await writeFile(path.join(directory, '.git', 'HEAD'), commit + '\n');
    t.after(async () => {
      assert.equal(path.dirname(directory), projects);
      await rm(directory, { recursive: true, force: true });
      await rm(receipt, { force: true });
      await rm(directory + '.install', { force: true });
    });
    const info = await lstat(directory, { bigint: true });
    await writeFile(receipt, JSON.stringify({ url, commit, identity: `${info.dev}:${info.ino}` }));
    await writeFile(path.join(directory, 'package.json'), JSON.stringify({
      name: 'personal-agent-trusted-fixture', version: '0.0.0',
      scripts: { pretest: 'exit 77', test: 'node fixture.mjs', build: 'node failure.mjs', start: 'node log.mjs' }
    }));
    const code = 'import {writeFileSync} from "node:fs"; writeFileSync("ran.txt", "approved");';
    await writeFile(script, code);
    await writeFile(path.join(directory, 'failure.mjs'), 'process.stdout.write("🚀".repeat(10000));\n'
      + 'await import("./missing-fixture.mjs");');
    const log = path.join(directory, 'log.mjs');
    await writeFile(log, 'console.log("Đầu nhật ký");\nprocess.stdout.write("\\0".repeat(44000));\n'
      + 'console.log("Cuối nhật ký 🚀");');
    const input = { version: 1, operation: 'trusted-run', url, id, commit, action: 'test' };
    const decision = (plan, allow) => ({ version: 1, nonce: plan.nonce, allow });
    const open = { version: 1, operation: 'trusted-open', id };
    const accept = snapshot => ask({ version: 1, operation: 'trusted-accept', id, snapshot });
    const acceptCurrentTree = async () => {
      const review = (await ask(open)).at(-1);
      assert.equal(review.status, 'completed', JSON.stringify(review));
      assert.equal((await accept(review.result.reviewSnapshot)).at(-1).result.checkoutAccepted, true);
    };
    assert.equal((await ask(input))[0].code, 'checkout-review-required');
    const legacyReview = (await ask(open)).at(-1);
    assert.equal(legacyReview.result.checkoutAccepted, false);
    await writeFile(script, code + '\n// edit after review');
    assert.equal((await accept(legacyReview.result.reviewSnapshot)).at(-1).code, 'project-changed');
    await writeFile(script, code);
    await acceptCurrentTree();
    const reserved = path.join(directory, '.pa-runtime');
    await mkdir(reserved);
    await writeFile(path.join(reserved, 'user.npmrc'), 'developer fixture');
    assert.equal((await ask(input))[0].code, 'reserved-project-area');
    assert.equal(await readFile(path.join(reserved, 'user.npmrc'), 'utf8'), 'developer fixture');
    await rm(path.join(reserved, 'user.npmrc'));
    await rm(reserved, { recursive: true });
    const projectConfig = path.join(directory, '.npmrc');
    await writeFile(projectConfig, 'cache=.fixture-cache\n');
    await acceptCurrentTree();
    assert.equal((await ask(input))[0].code, 'step-unavailable');
    await rm(projectConfig);
    await acceptCurrentTree();

    assert.equal((await ask({ ...input, commit: 'b'.repeat(40) }))[0].code, 'checkout-mismatch');
    const wrongContinuation = await ask({ ...input, continuation: { snapshot: '1'.repeat(64), runtimeDigest: '2'.repeat(64) } });
    assert.equal(wrongContinuation.length, 1);
    assert.equal(wrongContinuation[0].code, 'workflow-changed');
    const [preview, refused] = await ask(input, plan => decision(plan, false));
    assert.equal(preview.result.script, 'node fixture.mjs');
    assert.equal(refused.code, 'approval-required');
    const replay = await ask(input, () => decision(preview.result, true));
    assert.equal(replay.at(-1).code, 'approval-required');
    const noDecision = await ask(input);
    assert.deepEqual(noDecision.map(result => result.status), ['approval', 'rejected']);
    assert.equal(noDecision.at(-1).code, 'approval-expired');
    const changed = await ask(input, async plan => {
      await writeFile(script, code + '\n// changed');
      return decision(plan, true);
    });
    assert.equal(changed.at(-1).code, 'project-changed');
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
    assert.equal((await ask(input))[0].code, 'checkout-review-required');
    await acceptCurrentTree();
    const duringPreparation = await ask(input, plan => decision(plan, true), {
      onProgress: phase => phase === 'verify-runtime' && writeFile(script, code + '\n// edit during runtime verification')
    });
    assert.equal(duringPreparation.at(-1).code, 'project-changed');
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
    await acceptCurrentTree();
    const late = await ask(input, plan => decision(plan, true), { preload: `
      const now = performance.now.bind(performance);
      let jumped = false;
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = (chunk, ...options) => {
        if (String(chunk).includes('"phase":"verify-runtime"')) jumped = true;
        return write(chunk, ...options);
      };
      Object.defineProperty(performance, 'now', { value: () => now() + (jumped ? 130000 : 0) });
    ` });
    assert.equal(late.at(-1).code, 'approval-expired-recheck');
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
    const completed = await ask(input, plan => {
      assert.equal(plan.runtime.node, process.versions.node);
      assert.match(plan.runtime.npm, /^\d+\.\d+\.\d+$/u);
      assert.match(plan.runtimeDigest, /^[a-f\d]{64}$/u);
      assert.match(plan.argv[0], /node_modules\\npm\\bin\\npm-cli\.js$/iu);
      const args = plan.argv.filter(arg => /^--(?:cache|userconfig|globalconfig)=/u.test(arg));
      assert.equal(args.length, 3);
      for (const arg of args) {
        const location = arg.slice(arg.indexOf('=') + 1);
        assert.ok(path.isAbsolute(location));
        assert.match(path.relative(path.join(projects, '.trusted-work'), location), /^attempt-/u);
        assert.ok(path.relative(directory, location).startsWith('..' + path.sep));
      }
      return decision(plan, true);
    });
    assert.equal(completed.at(-1).status, 'completed', JSON.stringify(completed.at(-1)));
    assert.deepEqual([...new Set(completed.progress.map(item => item.phase))], ['snapshot', 'runtime', 'recheck', 'verify-runtime', 'run']);
    assert.equal(completed.at(-1).result.execution, 'spawned');
    assert.equal(await readFile(marker, 'utf8'), 'approved');
    await rm(marker);

    const installed = await ask({ ...input, action: 'install' }, plan => {
      assert.deepEqual(plan.argv.slice(-2), ['install', '--no-package-lock']);
      return decision(plan, true);
    });
    assert.equal(installed.at(-1).status, 'completed', JSON.stringify(installed.at(-1)));
    assert.equal(installed.at(-1).result.installState, 'installed');
    assert.ok(installed.progress.some(item => item.phase === 'install') && installed.progress.some(item => item.phase === 'postinstall'));
    const reopened = await ask({ version: 1, operation: 'trusted-open', id });
    assert.equal(reopened.at(-1).result.installState, 'recorded');
    assert.ok(reopened.at(-1).result.runtimeOptions.some(runtime => runtime.id === 'agent'));
    const skipped = await ask({ ...input, action: 'install' });
    assert.equal(skipped.at(-1).result.installState, 'current');
    assert.equal(skipped.at(-1).result.execution, 'not-spawned');
    await mkdir(path.join(directory, 'node_modules'), { recursive: true });
    const dep = path.join(directory, 'node_modules', 'sample.js');
    await writeFile(dep, 'ab');
    await acceptCurrentTree();
    const dependencyChanged = await ask({ ...input, action: 'test' }, async plan => {
      await writeFile(dep, 'cd');
      return decision(plan, true);
    });
    assert.equal(dependencyChanged.at(-1).code, 'project-changed');
    const installDigest = (await snapshotProject(directory)).installDigest;
    await writeFile(directory + '.install', JSON.stringify({ digest: installDigest, hasModules: true }));
    await rm(path.dirname(dep), { recursive: true });
    const missing = await ask({ version: 1, operation: 'trusted-open', id });
    assert.equal(missing.at(-1).result.installState, 'missing');
    await acceptCurrentTree();
    const failed = await ask({ ...input, action: 'build' }, plan => decision(plan, true));
    assert.equal(failed.at(-1).code, 'command-failed');
    assert.equal(failed.at(-1).result.exit, 1);
    assert.equal(failed.at(-1).result.outputTruncated, true);
    assert.match(failed.at(-1).result.output, /MODULE_NOT_FOUND/u);
    assert.doesNotMatch(failed.at(-1).result.output, /\uFFFD/u);
    assert.match(failed.at(-1).result.suggestion, /dependency/u);
    const start = { ...input, action: 'start' };
    const verbose = (await ask(start, plan => decision(plan, true))).at(-1);
    assert.equal(verbose.status, 'completed');
    assert.equal(verbose.result.exit, 0);
    assert.ok(verbose.result.outputBytes > 44_000);
    assert.equal(verbose.result.retainedOutputBytes, 8192);
    assert.equal(verbose.result.outputTruncated, true);
    assert.match(verbose.result.output, /Đầu nhật ký[\s\S]*đã lược phần giữa[\s\S]*Cuối nhật ký 🚀/u);
    await writeFile(log, 'import { once } from "node:events";\nconst chunk = Buffer.alloc(64 * 1024, 65);\n'
      + 'for (let i = 0; i < 2048; i++) {\n  if (!process.stdout.write(chunk)) await once(process.stdout, "drain");\n}');
    await acceptCurrentTree();
    const spam = (await ask(start, plan => decision(plan, true))).at(-1);
    assert.equal(spam.code, 'output-spam-limit');
    assert.equal(spam.result.exit, undefined);
    assert.ok(spam.result.outputBytes > 64 * 1024 ** 2);
    assert.equal(spam.result.retainedOutputBytes, 8192);
    await writeFile(path.join(directory, 'package.json'), JSON.stringify({
      name: 'personal-agent-trusted-fixture', dependencies: { other: 'file:../other' }
    }));
    await acceptCurrentTree();
    assert.equal((await ask({ ...input, action: 'install' }))[0].code, 'step-unavailable');
    const absent = await ask(input);
    assert.equal(absent.length, 1);
    assert.equal(absent[0].code, 'step-unavailable');
    assert.match(absent[0].result.observation, /chưa khai báo script test/u);
    await writeFile(path.join(directory, 'package.json'), JSON.stringify({ scripts: { test: 'node final.mjs' } }));
    await writeFile(path.join(directory, 'final.mjs'), 'import {writeFileSync} from "node:fs";\n'
      + 'console.log("a".repeat(5000)); console.log("-----BEGIN PRIVATE KEY-----"); console.log("b".repeat(5000));\n'
      + 'console.log("FIXTURE_PRIVATE_BODY"); writeFileSync(".git/HEAD", "b".repeat(40));');
    await acceptCurrentTree();
    const final = (await ask(input, plan => decision(plan, true))).at(-1);
    assert.equal(final.status, 'partial');
    assert.equal(final.code, 'checkout-postcheck-failed');
    assert.equal(final.result.exit, 0);
    assert.equal(final.result.outputTruncated, true);
    assert.match(final.result.output, /Đã ẩn nhật ký/u);
    assert.doesNotMatch(final.result.output, /FIXTURE_PRIVATE_BODY/u);
  });
}
