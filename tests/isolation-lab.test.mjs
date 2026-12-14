import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixtureProfile, preflight, survey } from '../benchmarks/isolation-lab.mjs';

test('simulated survey stops at the denied local socket before any worker operation', () => {
  const calls = [];
  const report = survey((...args) => {
    calls.push(args);
    if (calls.length === 1) return { value: '1000' };
    if (calls.length === 2) return { value: 'cpu memory pids' };
    return { error: 'permission-denied' };
  });
  assert.deepEqual(calls, [['/usr/bin/id', '-u'], ['/usr/bin/cat', '/sys/fs/cgroup/cgroup.controllers'],
    ['/usr/bin/docker', '--host', 'unix:///var/run/docker.sock', 'info', '--format', '{{.OSType}}']]);
  assert.deepEqual(report, { execution: 'closed', controllersPresent: ['cpu', 'memory', 'pids'],
    engine: null, reason: 'permission-denied' });
});

test('simulated inventory never selects a discovered image or runs as root', () => {
  for (const uid of ['0', undefined]) {
    const report = survey((file) => {
      assert.equal(file, '/usr/bin/id');
      return { value: uid };
    });
    assert.equal(report.reason, 'nonroot-user-unverified');
  }
  const image = 'sha256:' + 'a'.repeat(64);
  for (const [inventory, reason, count] of [[image, 'approved-image-unavailable', 1],
    ['', 'approved-image-unavailable', 0], ['malformed', 'image-inventory-unavailable', null]]) {
    const replies = ['1000', 'cpu memory pids', 'linux', inventory];
    const report = survey(() => {
      assert.ok(replies.length);
      return { value: replies.shift() };
    });
    assert.equal(report.reason, reason);
    assert.equal(report.localImageCount, count);
    assert.equal(report.execution, 'closed');
  }
});

test('simulated preflight refuses wrong image, missing controls and profile drift', () => {
  const image = 'sha256:' + 'b'.repeat(64);
  const candidate = { platform: 'linux', approvedImage: image, observedImage: image, localImages: [image],
    observedProfile: { ...fixtureProfile } };
  function check(changes, reason) {
    assert.deepEqual(preflight({ ...candidate, ...changes }), { execution: 'closed', reason });
  }
  check({ platform: 'windows' }, 'linux-engine-unverified');
  check({ localImages: null }, 'image-inventory-unavailable');
  check({ localImages: [] }, 'approved-image-unavailable');
  check({ approvedImage: 'fixture:latest' }, 'approved-image-unavailable');
  const otherImage = 'sha256:' + 'c'.repeat(64);
  check({ observedImage: otherImage, localImages: [image, otherImage] }, 'worker-image-mismatch');
  for (const key of Object.keys(fixtureProfile)) {
    const incomplete = { ...fixtureProfile };
    delete incomplete[key];
    check({ observedProfile: incomplete }, 'profile-unverified');
  }
  for (const override of [{ network: 'host' }, { bindMounts: 1 }, { uid: 0 }, { swapBytes: -1 },
    { dockerSocket: true }, { rootReadOnly: false }, { pids: 0 }]) {
    check({ observedProfile: { ...fixtureProfile, ...override } }, 'profile-unverified');
  }
  check({}, 'os-evidence-required');
});
