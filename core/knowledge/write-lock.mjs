import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { readBoundedFile } from '../../tools/github-agent.mjs';
import { exactKeys } from '../tool-contract.mjs';
import { locateWindowsPowerShell } from '../windows-system-tool.mjs';

const invoke = promisify(execFile);
const retryMs = 1200;
const birthTimeoutMs = 700;
const birthRetryDelayMs = 700;
const ownerFile = 'owner.json';
const markerId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const collision = new Set(['EEXIST', 'ENOTEMPTY', 'EISDIR', 'ENOTDIR', 'EPERM', 'EACCES', 'EBUSY']);
const decoder = new TextDecoder('utf-8', { fatal: true });

async function processBirth(pid, timeout = birthTimeoutMs) {
  try {
    if (process.platform === 'win32') {
      const { executable, cwd, env } = await locateWindowsPowerShell();
      if (!executable) return null;
      // The number comes from our own PID or the validated local lock metadata.
      const command = '[Diagnostics.Process]::GetProcessById(' + pid + ').StartTime.ToUniversalTime().Ticks';
      const { stdout } = await invoke(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
        { cwd, env, timeout, windowsHide: true, maxBuffer: 1024 });
      const ticks = stdout.trim();
      return /^\d{15,19}$/u.test(ticks) ? 'windows:' + ticks : null;
    }
    if (process.platform === 'linux') {
      const [bootId, stat] = await Promise.all([
        readFile('/proc/sys/kernel/random/boot_id', 'utf8'), readFile('/proc/' + pid + '/stat', 'utf8')
      ]);
      const boot = bootId.trim();
      const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
      if (/^[a-f0-9-]{36}$/u.test(boot) && /^\d+$/u.test(start)) return 'linux:' + boot + ':' + start;
    }
  } catch {
    // An unavailable start time never proves an owner is abandoned.
  }
  return null;
}

let ownBirth;
let ownBirthPending;
let retryBirthAt = 0;

function getOwnBirth() {
  if (ownBirth) return ownBirth;
  if (ownBirthPending) return ownBirthPending;
  if (performance.now() < retryBirthAt) return null;
  ownBirthPending = processBirth(process.pid).then(birth => {
    if (birth) ownBirth = birth;
    else retryBirthAt = performance.now() + birthRetryDelayMs;
    return birth;
  }).finally(() => { ownBirthPending = undefined; });
  return ownBirthPending;
}

function readPresence(pid) {
  try {
    process.kill(pid, 0);
    return 'active';
  } catch (error) {
    if (error.code === 'ESRCH') return 'abandoned';
    if (error.code === 'EPERM' || error.code === 'EACCES') return 'restricted';
    return 'unknown';
  }
}

async function ownerState(owner, observedBirths, deadline) {
  const presence = readPresence(owner.pid);
  if (presence !== 'active' && presence !== 'restricted') return presence;
  if (!owner.birth) return 'unknown';
  if (!observedBirths.has(owner.token)) {
    const timeout = Math.min(birthTimeoutMs, Math.floor(deadline - performance.now()));
    if (timeout <= 0) return 'unknown';
    observedBirths.set(owner.token, owner.pid === process.pid ? ownBirth : await processBirth(owner.pid, timeout));
  }
  const birth = observedBirths.get(owner.token);
  if (!birth || birth.split(':')[0] !== owner.birth.split(':')[0]) return 'unknown';
  return birth === owner.birth ? 'active' : 'abandoned';
}

async function lockDirectory(lockPath) {
  try { return await lstat(lockPath, { bigint: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error.code === 'EPERM' || error.code === 'EACCES') return undefined;
    throw error;
  }
}

function decodeOwner(file) {
  if (file.status !== 'ok') return null;
  try {
    const owner = JSON.parse(decoder.decode(file.buffer));
    if (exactKeys(owner, ['version', 'pid', 'birth', 'token']) && owner.version === 1
      && Number.isInteger(owner.pid) && owner.pid >= 1 && owner.pid <= 2147483647
      && typeof owner.token === 'string' && markerId.test(owner.token)
      && (owner.birth === null || typeof owner.birth === 'string'
        && /^(?:windows:\d{15,19}|linux:[a-f0-9-]{36}:\d+)$/u.test(owner.birth))) {
      return owner;
    }
  } catch { /* A malformed record has no verifiable owner. */ }
  return null;
}

async function readOwner(lockPath) {
  let stat = await lockDirectory(lockPath);
  for (let check = 0; check < 2; check++) {
    if (stat === null) return { state: 'missing' };
    if (!stat?.isDirectory() || stat.isSymbolicLink()) return { state: 'unknown' };
    const owner = decodeOwner(await readBoundedFile(path.join(lockPath, ownerFile), 256));
    if (owner) return { state: 'recorded', owner };
    const current = await lockDirectory(lockPath);
    if (current === null) return { state: 'missing' };
    if (!current || (current.dev === stat.dev && current.ino === stat.ino && current.birthtimeNs === stat.birthtimeNs)) {
      return { state: 'unknown' };
    }
    stat = current;
  }
  return { state: 'changed' };
}

const removeFile = file => unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
const snapshotPath = (directory, token) => path.join(directory, token + '.tmp');

async function retireAbandoned(directory, lockPath, owner) {
  // Check the generation again *after* proving its process is gone. A normal
  // unlock may have happened before that proof. Only recovery can move this
  // generation now. Its nonempty destination remains as a fence against
  // delayed recoverers of the same generation moving a newer lock.
  const current = await readOwner(lockPath);
  if (current.owner?.token !== owner.token || current.owner.pid !== owner.pid || current.owner.birth !== owner.birth) return false;
  const retiredPath = path.join(directory, '.write-abandoned-' + owner.token);
  await removeFile(snapshotPath(directory, owner.token));
  try {
    await rename(lockPath, retiredPath);
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT' && !collision.has(error.code)) throw error;
    return false;
  }
}

async function publishLock(prepared, lockPath, deadline) {
  try {
    // Cooperating writers publish nonempty directories. Rename cannot
    // replace one of those or the legacy exclusive lock file.
    await rename(prepared, lockPath);
    return 'acquired';
  } catch (error) {
    if (!collision.has(error.code)) throw error;
    const observed = await readOwner(lockPath);
    if (observed.state === 'missing' && performance.now() >= deadline) throw error;
    return observed.state === 'unknown' ? 'unknown' : 'active';
  }
}

async function releaseLock(lockPath, prepared, verifyOwner) {
  const deadline = performance.now() + 600;
  let lastError;
  do {
    await verifyOwner(lockPath);
    if (lastError && performance.now() >= deadline) break;
    try {
      await rename(lockPath, prepared);
    } catch (error) {
      const remaining = deadline - performance.now();
      // NTFS can reject the directory rename while a reader has owner.json open.
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || remaining <= 0) throw error;
      lastError = error;
      await delay(Math.min(remaining, 15 + Math.random() * 20));
      continue;
    }
    // Check the moved directory before allowing cleanup of its metadata.
    await verifyOwner(prepared);
    return;
  } while (performance.now() < deadline);
  throw lastError;
}

export async function withKnowledgeWriteLock(directory, action, busy) {
  const token = randomUUID();
  const lockPath = path.join(directory, '.write-lock');
  const prepared = path.join(directory, '.write-owner-' + token);
  const owner = { version: 1, pid: process.pid, birth: await getOwnBirth(), token };
  const verifyOwner = async location => {
    const current = await readOwner(location).catch(() => null);
    if (current?.owner?.token !== token || current.owner.pid !== owner.pid || current.owner.birth !== owner.birth) {
      throw busy('ownership');
    }
  };
  await mkdir(prepared, { mode: 0o700 });
  let acquired = false;
  let published = false;
  let result;
  try {
    await writeFile(path.join(prepared, ownerFile), JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
    const observedBirths = new Map();
    const deadline = performance.now() + retryMs;
    let state = 'unknown';
    while (performance.now() < deadline) {
      const current = await readOwner(lockPath);
      state = current.state;
      if (state === 'missing') {
        state = await publishLock(prepared, lockPath, deadline);
      } else if (state === 'recorded') {
        state = await ownerState(current.owner, observedBirths, deadline);
        if (state === 'abandoned' && performance.now() < deadline) {
          const retired = await retireAbandoned(directory, lockPath, current.owner);
          const observed = await readOwner(lockPath);
          // A completed recovery gets one non-looping acquisition attempt
          // even if the retiring rename crossed the contention deadline.
          if (observed.state === 'missing' && (retired || performance.now() < deadline)) {
            state = await publishLock(prepared, lockPath, deadline);
          } else if (observed.owner?.token !== current.owner.token) {
            state = observed.state === 'unknown' ? 'unknown' : 'active';
          }
        }
      }
      if (state === 'acquired') { acquired = true; break; }
      const remaining = deadline - performance.now();
      if (remaining > 0) await delay(Math.min(remaining, 30 + Math.random() * 25));
    }
    if (!acquired) throw busy(state === 'unknown' || state === 'abandoned' ? state : 'active');
    result = await action(snapshotPath(directory, token), () => verifyOwner(lockPath));
    published = true;
    return result;
  } finally {
    let cleanPrepared = !acquired;
    if (acquired) {
      try {
        await releaseLock(lockPath, prepared, verifyOwner);
        cleanPrepared = true;
      } catch (error) {
        if (published) throw busy('published', result, error);
        // The write already failed. Keep its error in preference to cleanup.
      }
    }
    if (cleanPrepared) {
      try {
        await removeFile(path.join(prepared, ownerFile));
        await rmdir(prepared);
      } catch {
        // Cleanup is limited to this writer's staging directory.
      }
    }
  }
}
