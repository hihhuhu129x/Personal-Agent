import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { notes, turns, secretCases, harmlessCases } from '../tests/fixtures/desktop-v391.mjs';

export async function auditRealWorld(source) {
  const url = pathToFileURL(resolve(source)).href + '/';
  const { conversation } = await import(url + 'core/desktop-bridge.mjs');
  const { desktopMemory } = await import(url + 'core/knowledge/desktop-memory.mjs');
  const { searchKnowledge } = await import(url + 'core/knowledge/search.mjs');
  const { sensitiveKnowledge } = await import(url + 'core/knowledge/sensitive.mjs');
  const root = await mkdtemp(join(tmpdir(), 'pa-v391-r-'));
  try {
    let reads = 0;
    const ask = question => conversation({ question }, { readers:{
      memory:args => { reads++; return searchKnowledge({ ...args, root }); },
      diagnose:() => ({ memory:{ status:'ok', totalBytes:16, availableBytes:7, usedBytes:9 } })
    } });
    const receipts = {};
    for (const key of ['terminal','deadline','deadlineNear']) {
      const reply = await ask('Ghi nhớ: ' + notes[key]);
      const record = reply.result?.memoryDraft?.record;
      if (!record) throw new Error('Invalid comparison setup for ' + key);
      const saved = await desktopMemory({ version:1, operation:'memory-save', record }, root);
      if (saved.status !== 'completed' || !saved.result?.id) throw new Error('No fixture receipt for ' + key);
      receipts[key] = saved.result;
    }
    const cases = [];
    for (const row of turns) {
      reads = 0;
      const result = await ask(row.question);
      const draft = result.result?.memoryDraft;
      const ids = result.result?.calls?.find(item => item.operation.tool === 'memory')?.observation?.noteIds ?? [];
      const failures = [];
      if (row.readers !== reads) failures.push('reader-count');
      if (row.status && row.status !== result.status) failures.push('status');
      if (row.uses && (ids.length !== 1 || ids[0] !== receipts[row.uses].id || !result.display?.includes(notes[row.uses])))
        failures.push('provenance');
      if (row.none && ids.length || row.avoid && result.display?.includes(row.avoid)) failures.push('wrong-source');
      if (row.command && !result.display?.includes(row.command) || row.console && !result.display?.includes('→ ' + row.console))
        failures.push('template');
      if (row.draft && draft?.record?.category !== row.draft) failures.push('draft-category');
      if (row.conflict && !draft?.candidates?.some(candidate => candidate.id === receipts[row.conflict].id
        && candidate.revision === receipts[row.conflict].revision && candidate.relation === 'conflict')) failures.push('conflict');
      if (row.noConflict && (!draft || draft.candidates.some(candidate => candidate.relation === 'conflict'))) failures.push('false-conflict');
      cases.push({ id:row.id, reads, failures });
    }
    return { cases, sensitive:secretCases.map(({ id,text,value }) => ({ id, blocked:sensitiveKnowledge(text + ' ' + value) })),
      harmless:harmlessCases.map(text => !sensitiveKnowledge(text)) };
  } finally { await rm(root, { recursive:true, force:true }); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  console.log(JSON.stringify(await auditRealWorld(process.argv[2] ?? '.')));
