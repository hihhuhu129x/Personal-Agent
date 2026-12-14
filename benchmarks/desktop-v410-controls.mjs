import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const controls = [
  ['pending-memory', 'pending memory', "if (composite && (!composite.plan && (followUp",
    "if (composite && (followUp?.wait === 'previous' || !composite.plan && (followUp", 'Pending memory took over a new task'],
  ['skip-checkout-identity', 'checkout continuation', '&& (!beforeReview || beforeReview.identity !== task.review.identity)))',
    '&& false))', 'Changed checkout reached the repository reader'],
  ['reset-repeat-budget', 'a repeated read', "if (measurement && (task?.mode !== 'pc' || newMeasurement)",
    "if (measurement && (task?.mode !== 'pc' || newMeasurement || repeat)", 'Repeated request reset its task budget'],
  ['grant-install-execution', 'an install goal', "  if (route.status !== 'ready') {\n    return withDisplay",
    "  if (route.goal === 'install-project') return { ...response('completed'), result:{ execution:'spawned' } };\n  if (route.status !== 'ready') {\n    return withDisplay",
    'Install goal granted execution authority']
];

const directory = await mkdtemp(join(process.env.PA_TEST_FIXTURE_ROOT ?? tmpdir(),'pa-v410-controls-'));
try {
  await Promise.all(['core','tools','models','tests','benchmarks','package.json'].map(name => cp(name,join(directory,name),{ recursive:true })));
  const file = join(directory,'core','desktop-bridge.mjs');
  const original = (await readFile(file,'utf8')).replaceAll('\r\n','\n');
  for (const [name, pattern, before, after, message] of controls) {
    assert.equal(original.split(before).length,2,name + ' mutation target');
    await writeFile(file,original.replace(before, () => after));
    const test = spawnSync(process.execPath,['--test',`--test-name-pattern=V410 ${pattern}`,'tests/desktop-v410.test.mjs'],{
      cwd:directory, encoding:'utf8', windowsHide:true, timeout:60_000
    });
    const output = test.stdout + test.stderr;
    assert.equal(test.status,1,name + ' passed unexpectedly\n' + output);
    assert.ok(output.includes(message) && output.includes('AssertionError'),name + ' missed its behavioral assertion\n' + output);
    console.log(name + ' detected · ' + message);
  }
} finally { await rm(directory,{ recursive:true, force:true }); }
