import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { copyApplicationFixture } from './fixtures/v431-application.mjs';
import { test } from 'node:test';
import { createBackup, restoreBackup, verifyBackup } from '../core/local-backup.mjs';

test('Storage backup restores the complete application inventory and rejects manifest expansion or missing runtime', async t => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'pa431-runtime-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'installed');
  await copyApplicationFixture(root);
  const directory = path.join(base, 'package');
  const restored = path.join(base, 'restored');
  await createBackup({ root, destination: directory });
  await verifyBackup(directory);
  await restoreBackup({ root, directory, destination: restored });
  const manifest = 'desktop/trusted-release.sha256';
  const release = await readFile(path.join(root, manifest), 'utf8');
  const trusted = release.trim().split(/\r?\n/).map(line => line.split('  ')[1]);
  assert.equal(trusted.filter(name => name.startsWith('desktop/Storage')).length, 8);
  for (const name of [...trusted, manifest]) {
    assert.deepEqual(await readFile(path.join(restored, name)), await readFile(path.join(root, name)));
  }
  await assert.rejects(restoreBackup({ root, directory, destination: restored }));
  await writeFile(path.join(root, manifest), release + '0'.repeat(64) + '  desktop/unlisted.cs\n');
  await assert.rejects(createBackup({ root, destination: path.join(base, 'bad-manifest') }), /integrity/u);
  await writeFile(path.join(root, manifest), release);
  await rename(path.join(root, 'desktop/StorageScratch.cs'), path.join(base, 'held.cs'));
  await assert.rejects(createBackup({ root, destination: path.join(base, 'missing') }), /bắt buộc/u);
});

test('backup preserves safe filename bytes and reports excluded entries without revealing their names', async t => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'pa431-names-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'source');
  const folder = path.join(root, 'knowledge');
  await mkdir(folder, { recursive: true });
  await mkdir(path.join(root, 'core'));
  await writeFile(path.join(root, 'README.md'), 'fixture');
  await writeFile(path.join(root, 'core/cli.mjs'), '');
  await writeFile(path.join(root, 'package.json'), '{"version":"1.0.0"}');
  const names = ['(notes).md', 'issue #1.md', 'A&B.md', 'one+two.md', 'Caf\u00e9.md', 'Re\u0301sume\u0301.md'];
  for (const name of names) await writeFile(path.join(folder, name), Buffer.from(name));
  const directory = path.join(base, 'complete');
  assert.equal((await createBackup({ root, destination: directory })).status, 'created');
  const manifestFile = path.join(directory, 'manifest.json');
  const clean = JSON.parse(await readFile(manifestFile));
  assert.equal(clean.omittedEntries, 0);
  await writeFile(manifestFile, JSON.stringify({ kind: clean.kind, version: 1, files: clean.files }));
  assert.equal((await verifyBackup(directory)).omittedEntries, null);
  const oldRestore = path.join(base, 'legacy');
  assert.equal((await restoreBackup({ root, directory, destination: oldRestore })).status, 'restored');
  for (const name of names) assert.deepEqual(await readFile(path.join(oldRestore, 'knowledge', name)), Buffer.from(name));

  const sensitive = ['credentials-fixture.md', 'notes(wallet).md', 'notes#token.md',
    'notes&cookie.md', 'notes+private-key.md'];
  for (const name of sensitive) await writeFile(path.join(folder, name), 'excluded fixture');
  await writeFile(path.join(folder, 'outside!.md'), 'excluded name');
  const partial = path.join(base, 'partial');
  const result = await createBackup({ root, destination: partial });
  const receipt = await readFile(path.join(partial, 'manifest.json'), 'utf8');
  for (const name of sensitive) {
    assert.equal(receipt.includes(name), false, 'sensitive name published');
    assert.equal(JSON.stringify(result).includes(name), false, 'sensitive name reported');
  }
  assert.equal(result.status, 'created-partial');
  assert.equal(result.omittedEntries, sensitive.length + 1);
  assert.equal((await verifyBackup(partial)).status, 'verified-partial');
  const recovered = path.join(base, 'partial-restore');
  assert.deepEqual(await restoreBackup({ root, directory: partial, destination: recovered }),
    { status: 'restored-partial', omittedEntries: sensitive.length + 1, files: result.files });
  assert.deepEqual((await readdir(path.join(recovered, 'knowledge'))).sort(), names.sort());

  const alias = { ...clean.files.find(f => f.path.endsWith('Caf\u00e9.md')) };
  alias.path = alias.path.normalize('NFD');
  await writeFile(manifestFile, JSON.stringify({ ...clean, files: [...clean.files, alias] }));
  await assert.rejects(verifyBackup(directory), /trùng|xung đột/u);
});
