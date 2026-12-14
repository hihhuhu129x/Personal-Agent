import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gateControls, secretCases } from '../tests/fixtures/desktop-v392.mjs';

const draftQuestion = text => 'Ghi nhớ: ' + text.replaceAll('\t', ' ');

export async function auditSecurity(source) {
  const load = path => import(pathToFileURL(resolve(source, path)).href);
  const [{ sensitiveKnowledge }, { desktopMemory }, { conversation }, { planPersonalMemory },
    { resolveDesktopIntent }, { runDesktopTask }, { searchKnowledge }] = await Promise.all([
    load('core/knowledge/sensitive.mjs'), load('core/knowledge/desktop-memory.mjs'),
    load('core/desktop-bridge.mjs'), load('core/desktop-plan.mjs'), load('core/desktop-intent.mjs'),
    load('core/desktop-task.mjs'), load('core/knowledge/search.mjs')
  ]);
  const root = await mkdtemp(join(process.env.PA_TEST_FIXTURE_ROOT ?? tmpdir(), 'pa-v392-s-'));
  const rows = [];
  try {
    for (const { id, text, marker, expected } of secretCases) {
      const memory = join(root, id);
      await mkdir(memory);
      let readers = 0;
      const question = draftQuestion(text);
      const ask = await conversation({ question }, { readers:{ memory:options => {
        readers++;
        return searchKnowledge({ ...options, root:memory });
      } } });
      const save = await desktopMemory({ version:1, operation:'memory-save', record:{
        title:'Synthetic Gate S ' + id, kind:'user-note', category:'general', source:'fixture', text
      } }, memory);
      const snapshot = await readFile(join(memory,'knowledge','records.json')).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      const saved = snapshot && JSON.parse(snapshot).records;
      rows.push({ id, expected, filtered:sensitiveKnowledge(text), ask:ask.code ?? ask.status,
        draft:Boolean(ask.result?.memoryDraft), readers, save:save.code ?? save.status,
        published:Boolean(saved?.some(note => note.id === save.result?.id && note.updatedAt === save.result?.revision
          && note.text === text)), snapshot:Boolean(snapshot),
        leaked:Boolean(marker && JSON.stringify({ ask,save }).includes(marker)) });
    }
    const question = draftQuestion(secretCases.find(row => row.id === 'S32').text);
    const plan = planPersonalMemory(question);
    const decision = await resolveDesktopIntent(question);
    const direct = await runDesktopTask(plan);
    const bridge = await conversation({ question });
    const controls = Object.fromEntries(Object.entries(gateControls).map(([name, mutate]) =>
      [name, secretCases.filter((row,i) => mutate(row,rows[i].filtered) !== row.expected).map(row => row.id)]));
    const score = key => ({
      falseNegatives:rows.filter(row => row.expected && !key(row)).map(row => row.id),
      falsePositives:rows.filter(row => !row.expected && key(row)).map(row => row.id)
    });
    return { rows, denied:rows.filter(row => row.expected).length, permitted:rows.filter(row => !row.expected).length,
      filter:score(row => row.filtered), ask:score(row => row.ask === 'sensitive-request'),
      save:score(row => row.save === 'rejected'), controls,
      routing:{ planner:plan.code, resolver:decision.plan?.code, directRunner:direct.status, bridge:bridge.code,
        genericRunner:/Chưa đủ thông tin đã xác thực/u.test(direct.display), bridgeShowsReason:/bỏ dữ liệu nhạy cảm/u.test(bridge.display) } };
  } finally {
    await rm(root, { recursive:true, force:true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log(JSON.stringify(await auditSecurity(process.argv[2] ?? '.'),null,2));
}
