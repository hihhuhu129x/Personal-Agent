import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const root = new URL('../', import.meta.url);
function call(request) {
  const child = spawnSync(process.execPath, ['core/desktop-bridge.mjs'], {
    cwd: root, input: JSON.stringify({ version: 1, ...request }), encoding: 'utf8', timeout: 15000
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0);
  return JSON.parse(child.stdout);
}

test('the optimizer bridge accepts only fixed read scopes, with no close or approval request', () => {
  for (const request of [
    { operation: 'cleaner-delete', confirmed: true, targets: ['fixture.tmp'] },
    { operation: 'cleaner-scan', root: 'fixture' },
    { operation: 'optimizer-close', confirmed: true, targets: [{ pid: 1 }] },
    { operation: 'optimizer-read', scope: 'close' },
    { operation: 'optimizer-read', scope: 'resources', confirmed: true },
    { operation: 'optimizer-read', scope: 'inventory', approval: { targets: [] } },
    { operation: 'optimizer-read', scope: 'security', session: {} }
  ]) assert.equal(call(request).status, 'rejected');
});

test('optimizer resources use the fixed system sample and omit inventory and session', {
  skip: process.platform !== 'win32'
}, () => {
  const reply = call({ operation: 'optimizer-read', scope: 'resources' });
  assert.equal(reply.status, 'completed');
  assert.equal(reply.result.schemaVersion, 1);
  const { cpu, memory, inventory, locations } = reply.result;
  assert.ok(cpu.sampleMs >= 450 && cpu.sampleMs <= 5000);
  assert.ok(cpu.utilizationPercent >= 0 && cpu.utilizationPercent <= 100);
  assert.ok(memory.totalBytes > 0 && memory.availableBytes >= 0 && memory.availableBytes <= memory.totalBytes);
  assert.equal(inventory, null);
  assert.equal(locations, null);
  assert.equal(reply.session, undefined);
});
