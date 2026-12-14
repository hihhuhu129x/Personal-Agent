import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { reportFolderUsage, reportLargeFiles } from '../core/pc-large-files.mjs';
import { looksSensitive } from '../tools/github-agent.mjs';

const denied = [
  'cookie.sqlite', 'cookies.sqlite', 'backupCookies.json', 'db-cookie-index',
  'apiKey.txt', 'wallet-backup', 'keypair.json', 'id_ed25519.pub', 'cert.p12',
  'snapshot-' + 'ghp_' + 'abcdefghijklmnopqrst',
  'test-' + 'sk-test-' + 'abcdefghijklmnopqrstuvwxyz',
];
const allowed = ['cookiecutter.yml', 'cookiesheet.png', 'ordinary.txt', 'ảnh-CJK-測.bin', 'my.keynote'];

test('storage privacy corpus retains legacy token shapes and wallet/keypair and adds cookie boundaries', () => {
  for (const name of denied) assert.equal(looksSensitive(name), true, name);
  for (const name of allowed) assert.equal(looksSensitive(name), false, name);
});

test('legacy Windows node readers preserve scope-sensitive filtering and cache semantics',
  { skip: process.platform !== 'win32' }, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'pa-storage-policy-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    for (const name of [...denied, ...allowed]) await writeFile(path.join(root, name), 'fixture\n');
    await mkdir(path.join(root, '.cache'));
    await writeFile(path.join(root, '.cache', 'synthetic.bin'), 'fixture\n');
    const large = await reportLargeFiles(root);
    const usage = await reportFolderUsage(root);
    assert.equal(large.schemaVersion, 1);
    assert.equal(usage.schemaVersion, 1);
    assert.equal(large.coverage.skippedSensitive, denied.length + 1);
    assert.equal(usage.coverage.skippedSensitive, denied.length);
    assert.equal(large.coverage.eligibleFiles, allowed.length);
    assert.equal(usage.coverage.eligibleFiles, allowed.length + 1);
    for (const report of [large, usage]) {
      for (const name of denied) assert.equal(JSON.stringify(report).includes(name), false);
    }
    const blocked = await reportFolderUsage(path.join(root, 'cookies'));
    assert.equal(blocked.code, 'sensitive-directory');
    assert.equal(blocked.diagnostics.childProcessesStarted, 0);
  });
