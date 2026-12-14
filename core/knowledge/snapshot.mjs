import { open, rename, unlink } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { readBoundedFile } from '../../tools/github-agent.mjs';

const snapshotRetryMs = 250;
const transientRename = new Set(['EPERM', 'EACCES', 'EBUSY']);

export async function readSnapshotFile(snapshotFile, maxBytes, signal) {
  let result = await readBoundedFile(snapshotFile, maxBytes, signal);
  // A concurrent publish can replace the inode between lstat and open.
  if (result.status === 'skipped') result = await readBoundedFile(snapshotFile, maxBytes, signal);
  return result;
}

async function publishSnapshot(snapshotFile, temporary, { original, maxBytes, verifyOwner, failure, signal }) {
  let deadline;
  while (deadline === undefined || performance.now() < deadline) {
    const current = await readSnapshotFile(snapshotFile, maxBytes, signal);
    await verifyOwner();
    signal?.throwIfAborted();
    const unchanged = original === null
      ? current.status === 'missing'
      : current.status === 'ok' && current.buffer.equals(original);
    if (!unchanged) throw failure('snapshot-conflict');
    if (deadline !== undefined && performance.now() >= deadline) break;
    try {
      await rename(temporary, snapshotFile);
      return;
    } catch (error) {
      if (!transientRename.has(error.code)) throw error;
      deadline ??= performance.now() + snapshotRetryMs;
      const remaining = deadline - performance.now();
      if (remaining > 0) await delay(Math.min(25, remaining));
    }
  }
  throw failure('snapshot-write-blocked');
}

export async function writeSnapshot(snapshotFile, temporary, data, options) {
  options.signal?.throwIfAborted();
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    await publishSnapshot(snapshotFile, temporary, options);
  } catch (error) {
    // Only this writer's staging file may be removed. Keep the original error.
    await unlink(temporary).catch(() => {});
    throw error;
  }
}
