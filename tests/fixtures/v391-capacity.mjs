import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const maxBytes = 1024 ** 2;
const entry = index => ({
  id:'00000000-0000-4000-8000-' + String(index).padStart(12,'0'), scope:'personal',
  title:'Capacity fixture ' + index, text:'Synthetic capacity entry ' + index + ' ',
  source:'synthetic/capacity', createdAt:'2025-01-01T00:00:00.000Z', updatedAt:'2025-01-01T00:00:00.000Z',
  verification:'unverified', kind:'user-note', category:'general', expiresAt:null
});

export async function writeCapacityFixture(root, kind) {
  if (!['Count','Bytes'].includes(kind)) throw new TypeError('Unknown fixture limit.');
  const records = [];
  const encode = () => JSON.stringify({ schemaVersion:1, records }) + '\n';
  for (let index = 1; index <= 128; index++) {
    const record = entry(index);
    if (kind === 'Count') {
      record.text = record.text.trimEnd();
      records.push(record);
      continue;
    }
    const remaining = maxBytes - 32 - Buffer.byteLength(encode());
    const overhead = Buffer.byteLength(JSON.stringify(record)) + (records.length > 0 ? 1 : 0);
    const padding = Math.min(4096 - Buffer.byteLength(record.text), Math.floor((remaining - overhead) / 2));
    if (padding <= 0) break;
    record.text += '"'.repeat(padding);
    records.push(record);
  }
  const data = encode();
  if (kind === 'Bytes' && (records.length >= 128 || maxBytes - Buffer.byteLength(data) > 310)) throw Error('Byte fixture too far from limit.');
  const directory = join(root,'memory','knowledge');
  await mkdir(directory, { recursive:true });
  const snapshot = join(directory,'records.json');
  await writeFile(snapshot, data, { flag:'wx' });
  return { snapshot, count:records.length, bytes:Buffer.byteLength(data) };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  await writeCapacityFixture(process.argv[2], process.argv[3]);
