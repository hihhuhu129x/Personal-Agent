import { copyFile, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export async function copyApplicationFixture(root) {
  const source = fileURLToPath(new URL('../../', import.meta.url));
  const files = ['Open-Personal-Agent.cmd', 'README.md', 'package.json', 'desktop/trusted-release.sha256'];
  for (const name of ['limits.md', 'runtime.md', 'windows.md']) files.push('knowledge/problem-solving/' + name);
  async function collect(folder) {
    for (const entry of await readdir(path.join(source, folder), { withFileTypes: true })) {
      const name = folder + '/' + entry.name;
      if (entry.isDirectory()) await collect(name);
      else if (entry.isFile() && /\.(?:mjs|cs|ps1)$/.test(name)) files.push(name);
    }
  }
  for (const folder of ['core', 'models', 'tools', 'desktop']) await collect(folder);
  for (const name of files) {
    const target = path.join(root, name);
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(path.join(source, name), target);
  }
}
