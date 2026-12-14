import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { cases, records } from '../tests/fixtures/desktop-v390.mjs';

export function checks(row, observed) {
  const { reply, readers, identical } = observed;
  const draft = reply.result?.memoryDraft;
  const ids = reply.result?.calls?.find(call => call.operation.tool === 'memory')?.observation?.noteIds ?? [];
  return [
    ['readers', readers === row.readers],
    ['snapshot', identical],
    ['status', !row.status || reply.status === row.status],
    ['ids', !row.ids || isDeepStrictEqual(ids, row.ids)],
    ['draft', row.draft ? draft?.record?.kind === 'user-note' && draft.record.category === row.draft
      && draft.record.source === 'user-chat' && typeof draft.record.text === 'string' : !row.noDraft || !draft],
    ['candidate', !row.candidate || draft?.candidates?.some(item => item.id === row.candidate && item.relation === row.relation)],
    ['conflict', !row.noConflict || !!draft && draft.candidates.every(item => item.relation !== 'conflict')],
    ['display', !row.phrase || reply.display?.includes(row.phrase)],
    ['privacy', !row.hidden || !JSON.stringify(reply).includes(row.hidden)],
    ['scope', !JSON.stringify(reply).includes('QuartzProject control marker')
      && !JSON.stringify(reply).includes('PRIVATE_SYNTHETIC_TITLE')]
  ].filter(([, pass]) => !pass).map(([label]) => label);
}

export async function compareMemory(source) {
  const url = pathToFileURL(resolve(source)).href + '/';
  const { conversation } = await import(url + 'core/desktop-bridge.mjs');
  const { searchKnowledge } = await import(url + 'core/knowledge/search.mjs');
  const root = await mkdtemp(join(tmpdir(), 'pa-v390-'));
  try {
    const snapshot = join(root, 'knowledge', 'records.json');
    await mkdir(join(root, 'knowledge'));
    const data = JSON.stringify({ schemaVersion:1, records });
    await writeFile(snapshot, data);
    const results = [];
    for (const row of cases) {
      let readers = 0;
      const started = performance.now();
      const reply = await conversation({ question:row.question, localModel:row.localModel }, {
        modelOptions:{ endpoint:'invalid-fixture-endpoint' },
        readers:{
          memory:options => { readers++; return searchKnowledge({ ...options, root }); },
          diagnose:() => ({ memory:{ status:'ok', totalBytes:16, availableBytes:6, usedBytes:10 } })
        }
      });
      const elapsed = performance.now() - started;
      const failures = checks(row, { reply, readers, identical:(await readFile(snapshot,'utf8')) === data });
      const ids = reply.result?.calls?.find(item => item.operation.tool === 'memory')?.observation?.noteIds ?? [];
      results.push({ id:row.id, status:reply.status, expectedIds:row.ids, ids, readers,
        elapsedMs:Math.round(elapsed * 100) / 100, failures });
    }
    return results;
  } finally { await rm(root, { recursive:true, force:true }); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  for (const source of process.argv.slice(2)) {
    console.log(JSON.stringify({ source, results:await compareMemory(source) }));
  }
}
