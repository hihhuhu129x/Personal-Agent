import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

// Host-side design target for a fixed, synthetic fixture. All limits are per worker.
export const fixtureProfile = Object.freeze({
  suite: 'bounded-fixture-v1', uid: 65534, gid: 65534, rootReadOnly: true,
  bindMounts: 0, volumes: 0, devicesAdded: 0, hostNamespaces: false,
  network: 'none', publishedPorts: 0, privileged: false, capabilities: 0,
  noNewPrivileges: true, seccomp: 'filter', inheritHostEnv: false,
  scratch: '/scratch', scratchBytes: 1048576, scratchOptions: 'noexec,nosuid,nodev',
  cpuQuotaUs: 25000, cpuPeriodUs: 100000, memoryBytes: 67108864, swapBytes: 0,
  pids: 16, wallMs: 3000, combinedOutputBytes: 4096
});

// Metadata comparison only. Even a complete match requires independent OS evidence.
export function preflight({ platform, localImages, approvedImage, observedImage, observedProfile }) {
  let reason;
  if (platform !== 'linux') reason = 'linux-engine-unverified';
  else if (!Array.isArray(localImages)) reason = 'image-inventory-unavailable';
  else if (typeof approvedImage !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(approvedImage)
      || !localImages.includes(approvedImage)) reason = 'approved-image-unavailable';
  else if (observedImage !== approvedImage) reason = 'worker-image-mismatch';
  else if (!isDeepStrictEqual(observedProfile, fixtureProfile)) reason = 'profile-unverified';
  else reason = 'os-evidence-required';
  return { execution: 'closed', reason };
}

// Read-only inventory of the WSL installation found on the target Windows host.
// Bypass shell profiles, Docker contexts, user config, credentials and proxy settings.
function wsl(...args) {
  const binary = path.join(process.env.SystemRoot, 'System32', 'wsl.exe');
  const result = spawnSync(binary, ['-d', 'Ubuntu', '--cd', '/', '--exec', '/usr/bin/env', '-i',
    'PATH=/usr/bin:/bin', 'HOME=/dev/null', 'DOCKER_CONFIG=/dev/null', ...args],
  { encoding: 'utf8', timeout: 10000, maxBuffer: 65536, windowsHide: true });
  if (result.status === 0) return { value: result.stdout.trim() };
  const denied = /permission denied/i.test(result.stderr ?? '');
  return { error: denied ? 'permission-denied' : 'query-unavailable' };
}

export function survey(query) {
  const report = { execution: 'closed' };
  const uid = query('/usr/bin/id', '-u').value;
  if (!uid || !/^[1-9]\d*$/.test(uid)) return { ...report, reason: 'nonroot-user-unverified' };
  const controllers = query('/usr/bin/cat', '/sys/fs/cgroup/cgroup.controllers').value?.split(/\s+/);
  report.controllersPresent = controllers
    ? ['cpu', 'memory', 'pids'].filter(name => controllers.includes(name)) : null;
  const docker = (...args) => query('/usr/bin/docker', '--host', 'unix:///var/run/docker.sock', ...args);
  const engine = docker('info', '--format', '{{.OSType}}');
  report.engine = ['linux', 'windows'].includes(engine.value) ? engine.value : null;
  if (!report.engine) return { ...report, reason: engine.error ?? 'unknown-engine' };
  const inventory = docker('image', 'ls', '--quiet', '--no-trunc');
  const ids = inventory.value?.split(/\s+/).filter(Boolean);
  const localImages = ids?.every(id => /^sha256:[a-f0-9]{64}$/.test(id)) ? [...new Set(ids)] : null;
  // No reviewed local image was accessible in V1.4A. Never adopt a discovered ID as a pin.
  return { ...report, localImageCount: localImages?.length ?? null,
    ...preflight({ platform: report.engine, localImages, approvedImage: null }) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let report;
  if (process.argv.length !== 2) report = { execution: 'closed', reason: 'unexpected-arguments' };
  else if (process.platform !== 'win32') report = { execution: 'closed', reason: 'windows-host-required' };
  else report = survey(wsl);
  console.log(JSON.stringify(report));
  process.exitCode = 1;
}
