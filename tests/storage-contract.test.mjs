import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const harness = fileURLToPath(new URL('../benchmarks/storage-v430-contract.ps1', import.meta.url));

test('Windows Storage protocol rejects malformed and mismatched frames before use',
  { skip: process.platform !== 'win32', timeout: 15000 }, () => {
    const run = spawnSync('powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', harness], { encoding: 'utf8', windowsHide: true });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.match(run.stdout, /^storage-contract 43\/43$/mu);
  });
