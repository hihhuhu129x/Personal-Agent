import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { searchKnowledge } from '../core/knowledge/search.mjs';
import { editKnowledge } from '../core/knowledge/store.mjs';

const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
const task = { scope: 'demo', revision: 'r2', field: 'nodeEngine' };

// Only the host supplies observations. References are inert text on a separate channel.
// This staged example has a single scalar fact and already ranked candidate references.
function pack({ observations, references = [], maxBytes }) {
  const current = observations.filter(({ scope, revision, field }) =>
    scope === task.scope && revision === task.revision && field === task.field);
  const values = new Set(current.map(item => item.value));
  const fact = values.size === 1 ? { status: 'observed', value: values.values().next().value }
    : { status: values.size === 0 ? 'missing' : 'conflict' };
  const packet = {
    task, fact,
    evidence: current.map(({ id, source, value }) => ({ id, source, value })),
    knowledge: { trust: 'untrusted', notes: [] }
  };
  if (bytes(packet) > maxBytes) return { status: 'context-limit' };

  const omitted = [];
  for (const { id, source, verification, excerpt } of references) {
    packet.knowledge.notes.push({ id, source, verification, excerpt });
    if (bytes(packet) > maxBytes) {
      packet.knowledge.notes.pop();
      omitted.push(id);
    }
  }
  return { status: 'ready', packet, omitted };
}

const observation = {
  id: 'a1', source: 'fixture/current-manifest', value: '>=20', ...task
};

test('selects current scoped evidence and keeps independently verified notes as references', () => {
  const old = { ...observation, id: 'old', revision: 'r1', value: '>=18' };
  const other = { ...observation, id: 'other', scope: 'elsewhere', value: '>=22' };
  const note = {
    id: 'historical', source: 'fixture/previous-review', verification: 'independently-verified',
    excerpt: 'The old snapshot reported >=18.'
  };
  const { packet } = pack({ observations: [old, other, observation], references: [note], maxBytes: 1024 });
  assert.deepEqual(packet.fact, { status: 'observed', value: '>=20' });
  assert.deepEqual(packet.evidence.map(item => item.id), ['a1']);
  assert.deepEqual(packet.knowledge, { trust: 'untrusted', notes: [note] });
  const missing = pack({ observations: [old, other], references: [note], maxBytes: 1024 });
  assert.deepEqual(missing.packet.fact, { status: 'missing' });
});

test('retains both conflicting sources without choosing a fact or hiding conflict to fit', () => {
  const second = { ...observation, id: 'a2', source: 'fixture/second-reader', value: '>=22' };
  const observations = [observation, second];
  const result = pack({ observations, maxBytes: 1024 });
  assert.deepEqual(result.packet.fact, { status: 'conflict' });
  assert.deepEqual(result.packet.evidence, [
    { id: 'a1', source: 'fixture/current-manifest', value: '>=20' },
    { id: 'a2', source: 'fixture/second-reader', value: '>=22' }
  ]);
  assert.deepEqual(pack({ observations, maxBytes: bytes(result.packet) - 1 }), { status: 'context-limit' });
});

test('accounts for JSON escaping and UTF-8 and drops a long note before dropping evidence', () => {
  const common = { source: 'fixture/notes', verification: 'observed' };
  const short = { ...common, id: 'short', excerpt: 'Đếm "byte" 🔍.' };
  const long = { ...common, id: 'long', excerpt: 'Bằng chứng với emoji 🔍 '.repeat(70) };
  const observations = [observation];
  const { packet } = pack({ observations, references: [short], maxBytes: 1024 });
  const maxBytes = bytes(packet);
  assert.ok(maxBytes > JSON.stringify(packet).length);
  const exact = pack({ observations, references: [long, short], maxBytes });
  assert.equal(bytes(exact.packet), maxBytes);
  assert.deepEqual(exact.omitted, ['long']);
  assert.deepEqual(exact.packet, packet);
  const oneLess = pack({ observations, references: [short], maxBytes: maxBytes - 1 });
  assert.deepEqual(oneLess.omitted, ['short']);
  assert.deepEqual(oneLess.packet.evidence, packet.evidence);
  assert.deepEqual(oneLess.packet.knowledge.notes, []);
});

test('uses V0.5.1 scoped retrieval on a scratch snapshot and preserves untrusted provenance', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'personal-agent-k4-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const change = {
    title: 'Deadline observation', text: 'Deadline evidence must be collected before concluding.',
    source: 'fixture/deadline.md', verification: 'observed'
  };
  const current = await editKnowledge({ root, scope: 'demo', change });
  await editKnowledge({ root, scope: 'elsewhere', change: { ...change, verification: 'independently-verified' } });
  await editKnowledge({ root, scope: 'demo', change: {
    ...change, text: 'Deadline observations from an expired record.', expiresAt: '2000-01-01T00:00:00.000Z'
  } });
  const result = await searchKnowledge({ root, scope: 'demo', query: 'deadline',
    limit: 2, maxBytes: 1152, excerptBytes: 320 });
  assert.deepEqual(result.matches.map(item => item.id), [current.id]);
  assert.ok(bytes(result) + 1 <= 1152);
  const { packet } = pack({ observations: [], references: result.matches, maxBytes: 1024 });
  assert.deepEqual(packet.fact, { status: 'missing' });
  assert.equal(packet.knowledge.trust, 'untrusted');
  assert.equal(packet.knowledge.notes[0].source, change.source);
});
