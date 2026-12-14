import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const fixture = name => new URL('../' + name,import.meta.url);
const start = (...args) => spawn(process.execPath,[fileURLToPath(import.meta.url),...args],{
  stdio:'ignore',windowsHide:true
});

if (process.argv[2] === '--branch') {
  const leaf = start('--leaf');
  const staged = fixture('v401-tree.tmp');
  writeFileSync(staged,[process.argv[3],process.pid,leaf.pid].join('\n') + '\n');
  renameSync(staged,fixture('v401-tree'));
  await delay(60_000);
} else if (process.argv[2] === '--leaf') {
  await delay(60_000);
} else if (process.argv[2] === '--seed') {
  const { editKnowledge } = await import('./knowledge/store.mjs');
  const { desktopTasks } = await import('./personal-task-desktop.mjs');
  const { defaultTask, localTaskDate } = await import('./personal-task-schema.mjs');
  const root = fileURLToPath(fixture('memory'));
  await editKnowledge({ root,scope:'personal',change:{ title:'Terminal R2',text:'Tôi thích dùng CMD.',
    source:'fixture',kind:'user-note',category:'preference' } });
  const reply = await desktopTasks({ version:1,operation:'task-save',
    record:{ ...defaultTask('Công việc R2'),dueDate:localTaskDate(Date.now()) } },{ root });
  assert.equal(reply.status,'completed');
}

export async function intercept(bridge) {
  if (!existsSync(fixture('v401-slow-composite'))) return false;
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks));
  assert.equal(request.operation,'ask');
  const reply = await bridge.conversation(request,{ readers:{ diagnose:async options => {
    assert.equal(options.includeCpu,false);
    start('--branch',String(process.pid));
    await delay(4500);
    writeFileSync(fixture('v401-late-response'),'reader finished');
    return { memory:{ status:'ok',usedBytes:5120,availableBytes:3072,totalBytes:8192 } };
  } } });
  console.log(JSON.stringify({ ...reply,display:'R2 late response marker' }));
  return true;
}
