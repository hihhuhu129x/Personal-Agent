import { createHash } from 'node:crypto';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';

const MiB = 1024 ** 2;
const budgets = {
  source: { entries: 16_000, bytes: 128 * MiB },
  dependencies: { entries: 48_000, bytes: 384 * MiB }
};
const maxDepth = 48;
const maxMs = 45_000;
const installInputs = new Set(['package.json', 'package-lock.json', 'npm-shrinkwrap.json', '.npmrc']);

export async function directoryIdentity(directory, info) {
  info ??= await lstat(directory, { bigint: true });
  const resolved = await realpath(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || path.relative(directory, resolved)) {
    throw new Error('project-scope');
  }
  return `${info.dev}:${info.ino}`;
}

function checkStable(before, after) {
  for (const key of ['dev', 'ino', 'mode', 'size', 'nlink', 'mtimeNs', 'ctimeNs']) {
    if (before[key] !== after[key]) throw new Error('project-changed');
  }
}

async function hashFile(filename, info, checkTime) {
  const handle = await open(filename, 'r');
  try {
    checkStable(info, await handle.stat({ bigint: true }));
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(Math.min(Number(info.size) + 1, 128 * 1024));
    let total = 0n;
    while (true) {
      checkTime();
      const { bytesRead } = await handle.read(buffer);
      if (bytesRead === 0) break;
      total += BigInt(bytesRead);
      if (total > info.size) throw new Error('project-changed');
      hash.update(buffer.subarray(0, bytesRead));
    }
    if (total !== info.size) throw new Error('project-changed');
    checkStable(info, await handle.stat({ bigint: true }));
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

export async function hashRuntimeExecutable(filename) {
  const info = await lstat(filename, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || info.size > BigInt(budgets.source.bytes)) {
    throw new Error('runtime-unavailable');
  }
  const deadline = performance.now() + maxMs;
  return hashFile(filename, info, () => {
    if (performance.now() >= deadline) throw new Error('runtime-unavailable');
  });
}

export async function snapshotProject(directory, onProgress) {
  const digest = createHash('sha256');
  const install = createHash('sha256');
  const counters = { source: { entries: 0, bytes: 0 }, dependencies: { entries: 0, bytes: 0 } };
  let hasModules = false;
  let observed = 0;
  let hashed = 0;
  const deadline = performance.now() + maxMs;
  let nextReport = 0;
  const report = force => {
    const now = performance.now();
    if (onProgress && (force || now >= nextReport)) {
      onProgress({ entries: observed, bytes: hashed });
      nextReport = now + 1000;
    }
  };
  const checkTime = () => {
    if (performance.now() >= deadline) throw new Error('snapshot-time-limit');
  };
  async function visit(relative, depth, area, before) {
    if (depth > maxDepth) throw new Error('snapshot-depth-limit');
    if (area === 'dependencies' && depth === 1) hasModules = true;
    const location = path.join(directory, relative);
    const identity = await directoryIdentity(location, before);
    const directoryRecord = JSON.stringify([relative, identity]);
    digest.update(directoryRecord);
    if (!relative || area === 'dependencies') install.update(directoryRecord);
    const entries = [];
    for await (const entry of await opendir(location)) {
      checkTime();
      const { name } = entry;
      if (!relative && name.toLowerCase() === '.git') continue;
      if (!relative && name.toLowerCase() === '.pa-runtime') throw new Error('reserved-project-area');
      if (/[\p{Cc}\p{Cf}]/u.test(name)) throw new Error('snapshot-invalid-name');
      const group = !relative && name.toLowerCase() === 'node_modules' ? 'dependencies' : area;
      if (++counters[group].entries > budgets[group].entries) throw new Error(`snapshot-${group}-entries`);
      entries.push({ name, group });
    }
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    // Hash a small batch at once and recurse serially to bound resource use across the tree.
    for (let offset = 0; offset < entries.length; offset += 8) {
      const batch = await Promise.allSettled(entries.slice(offset, offset + 8).map(async ({ name, group }) => {
        checkTime();
        const item = path.join(relative, name);
        const filename = path.join(directory, item);
        const info = await lstat(filename, { bigint: true });
        if (info.isSymbolicLink()) throw new Error('project-scope');
        if (info.isDirectory()) return { item, group, info };
        if (!info.isFile() || info.nlink !== 1n) throw new Error('snapshot-file-type');
        counters[group].bytes += Number(info.size);
        if (counters[group].bytes > budgets[group].bytes) throw new Error(`snapshot-${group}-bytes`);
        return { item, info, area: group, hash: await hashFile(filename, info, checkTime) };
      }));
      for (const result of batch) {
        if (result.status === 'rejected') throw result.reason;
        const { item, group, info, hash } = result.value;
        observed++;
        if (group) await visit(item, depth + 1, group, info);
        else {
          hashed += Number(info.size);
          const fileRecord = JSON.stringify([item, String(info.mode), hash]);
          digest.update(fileRecord);
          if (result.value.area === 'dependencies' || installInputs.has(item.toLowerCase())) install.update(fileRecord);
        }
        report(false);
      }
    }
    checkStable(before, await lstat(location, { bigint: true }));
    checkTime();
  }
  report(true);
  await visit('', 0, 'source', await lstat(directory, { bigint: true }));
  report(true);
  return { digest: digest.digest('hex'), installDigest: install.digest('hex'), hasModules };
}
