import { createHash } from 'node:crypto';
import { lstat, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { readBoundedFile } from '../tools/github-agent.mjs';
import { compareVersionRange } from '../tools/node-version-range.mjs';
import { directoryIdentity, hashRuntimeExecutable, snapshotProject } from './trusted-snapshot.mjs';
import { sensitiveKnowledge } from './knowledge/sensitive.mjs';

const portable = /^node-v(22\.\d{1,3}\.\d{1,3})-win-(x64|arm64)$/u;
export function validRuntimeId(id) {
  if (id === 'agent') return true;
  const match = typeof id === 'string' && portable.exec(id);
  return Boolean(match && match[0] === id && match[2] === process.arch);
}
const stable = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/u;

export async function readProjectRuntime(root, id) {
  if (!validRuntimeId(id)) return null;
  try {
    const match = portable.exec(id);
    const directory = match ? path.join(root, 'runtimes', id) : path.dirname(await realpath(process.execPath));
    if (match) await directoryIdentity(path.dirname(directory));
    await directoryIdentity(directory);
    const executable = match ? path.join(directory, 'node.exe') : await realpath(process.execPath);
    const npmRoot = path.join(directory, 'node_modules', 'npm');
    await directoryIdentity(npmRoot);
    const npmCli = path.join(npmRoot, 'bin', 'npm-cli.js');
    await directoryIdentity(path.dirname(npmCli));
    for (const filename of [executable, npmCli]) {
      const info = await lstat(filename);
      if (!info.isFile() || info.nlink !== 1) return null;
    }
    const manifest = await readBoundedFile(path.join(npmRoot, 'package.json'), 32 * 1024);
    if (manifest.status !== 'ok') return null;
    const { name, version } = JSON.parse(manifest.buffer.toString('utf8'));
    if (name !== 'npm' || typeof version !== 'string' || !stable.test(version)) return null;
    return { id, directory, executable, npmRoot, npmCli, node: match?.[1] ?? process.versions.node, npm: version };
  } catch {
    return null;
  }
}

export function runtimeReport({ id, node, npm }, engines) {
  const checks = Object.entries({ node, npm }).map(([name, version]) => {
    const declared = engines[name];
    return { name, status: declared === undefined ? 'not-declared' : compareVersionRange(version, declared),
      ...(declared !== undefined && { declared: typeof declared !== 'string' ? '(không hợp lệ)'
        : sensitiveKnowledge(declared) ? '(đã ẩn)' : declared.slice(0, 160) }) };
  });
  return { id, node, npm, checks };
}

export async function listProjectRuntimes(root, engines) {
  const choices = [];
  const host = await readProjectRuntime(root, 'agent');
  if (host) choices.push(runtimeReport(host, engines));
  const directory = path.join(root, 'runtimes');
  const candidates = [];
  try {
    await directoryIdentity(directory);
    let count = 0;
    for await (const entry of await opendir(directory)) {
      if (++count > 64) break;
      if (entry.isDirectory() && validRuntimeId(entry.name) && entry.name !== 'agent') candidates.push(entry.name);
    }
  } catch {
    return choices;
  }
  for (const id of candidates.sort().slice(0, 5)) {
    const runtime = await readProjectRuntime(root, id);
    if (runtime) choices.push(runtimeReport(runtime, engines));
  }
  return choices;
}

export async function fingerprintRuntime(runtime) {
  try {
    if (runtime.id !== 'agent') return (await snapshotProject(runtime.directory)).digest;
    const executableHash = await hashRuntimeExecutable(runtime.executable);
    const npmTree = await snapshotProject(runtime.npmRoot);
    return createHash('sha256').update(JSON.stringify([runtime.executable, executableHash, npmTree.digest])).digest('hex');
  } catch {
    throw new Error('runtime-unavailable');
  }
}
