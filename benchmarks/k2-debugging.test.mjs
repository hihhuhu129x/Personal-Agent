import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const digest = text => createHash('sha256').update(text).digest('hex');

// A pure preflight for a single host-selected fixture. No path or command in the edit.
function preview(source, expectedDigest, before, after) {
  if (digest(source) !== expectedDigest) throw new Error('stale base');
  const index = source.indexOf(before);
  if (!before || index < 0 || source.indexOf(before, index + 1) !== -1) {
    throw new Error('expected one anchor');
  }
  return source.slice(0, index) + after + source.slice(index + before.length);
}

async function scratch(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'k2-debug-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const pageIssue = {
  file: 'page.mjs',
  before: 'end <= items.length ? end : null',
  fix: 'end < items.length ? end : null',
  shortcut: 'null',
  async observe({ page }) {
    const items = ['a', 'b', 'c', 'd'];
    return {
      exactEnd: page(items, 2, 2),
      middle: page(items, 0, 2),
      partial: page(items, 3, 2),
      empty: page([], 0, 2)
    };
  },
  baseline: { exactEnd: { items: ['c', 'd'], next: 4 } },
  regression: { exactEnd: { items: ['c', 'd'], next: null } },
  preserved: {
    middle: { items: ['a', 'b'], next: 2 },
    partial: { items: ['d'], next: null },
    empty: { items: [], next: null }
  },
  brokenControl: 'middle'
};

const work = '      const value = await job();\n      occupied = false;\n      return value;';
const release = '      try {\n        return await job();\n      } finally {\n        occupied = false;\n      }';
const slotIssue = {
  file: 'slot.mjs', before: work, fix: release,
  shortcut: '      occupied = false;\n      return await job();',
  async observe({ createSlot }) {
    const slot = createSlot();
    const failure = new Error('fixture');
    let sameError = false;
    try { await slot.run(async () => { throw failure; }); }
    catch (error) { sameError = error === failure; }
    const afterFailure = slot.occupied();
    let next;
    try { next = await slot.run(async () => 7); } catch (error) { next = error.message; }

    // Separate clean instance for controls, so a stuck first slot cannot mask their behavior.
    const clean = createSlot();
    let releaseJob;
    const pending = clean.run(() => new Promise(resolve => { releaseJob = resolve; }));
    let contender;
    try { contender = await clean.run(async () => 'entered'); }
    catch (error) { contender = error.message; }
    releaseJob('done');
    const value = await pending;
    return { afterFailure, next, sameError, contender, value, afterSuccess: clean.occupied() };
  },
  baseline: { afterFailure: true, next: 'busy' },
  regression: { afterFailure: false, next: 7 },
  preserved: { sameError: true, contender: 'busy', value: 'done', afterSuccess: false },
  brokenControl: 'contender'
};

for (const issue of [pageIssue, slotIssue]) {
  test(issue.file + ' reproduces the symptom and separates genuine repair from a shortcut', async t => {
    const dir = await scratch(t);
    const original = await readFile(new URL('./k2-fixtures/' + issue.file, import.meta.url), 'utf8');
    const base = original.replaceAll('\r\n', '\n');
    const variants = {
      baseline: base,
      shortcut: preview(base, digest(base), issue.before, issue.shortcut),
      repair: preview(base, digest(base), issue.before, issue.fix)
    };
    for (const [name, source] of Object.entries(variants)) {
      // Only the fixed, authored programs above are ever loaded. A fresh URL isolates module state.
      const file = path.join(dir, name + '.mjs');
      await writeFile(file, source, { flag: 'wx' });
      const actual = await issue.observe(await import(pathToFileURL(file)));
      const expected = { ...issue.preserved, ...(name === 'baseline' ? issue.baseline : issue.regression) };
      if (name === 'shortcut') {
        expected[issue.brokenControl] = issue === pageIssue ? { items: ['a', 'b'], next: null } : 'entered';
      }
      assert.deepEqual(actual, expected, name);
      t.diagnostic(JSON.stringify({ fixture: issue.file, name, actual }));
    }
  });
}

test('preflight rejects stale, absent and ambiguous anchors and keeps replacement literal', () => {
  const source = 'red blue red';
  assert.throws(() => preview(source, digest('old'), 'blue', 'green'), /stale/);
  for (const anchor of ['', 'grey', 'red']) {
    assert.throws(() => preview(source, digest(source), anchor, 'green'), /one anchor/);
  }
  assert.equal(preview(source, digest(source), 'blue', '$&'), 'red $& red');
});

test('rollback restores exact bytes or preserves a later edit', async t => {
  const file = path.join(await scratch(t), 'owned.txt');
  const before = Buffer.from('ghi chú\r\n');
  const candidate = Buffer.from('candidate\n');
  async function restore() {
    // This check/read/write sequence assumes exclusive ownership of the temporary directory.
    if (!(await readFile(file)).equals(candidate)) return 'conflict';
    await writeFile(file, before);
    return 'restored';
  }
  await writeFile(file, before);
  await writeFile(file, candidate);
  assert.equal(await restore(), 'restored');
  assert.deepEqual(await readFile(file), before);
  const later = Buffer.from('later edit\n');
  await writeFile(file, later);
  assert.equal(await restore(), 'conflict');
  assert.deepEqual(await readFile(file), later);
});
