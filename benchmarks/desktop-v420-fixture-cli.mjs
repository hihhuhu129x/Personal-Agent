// Copied to core/cli.mjs in an isolated test source tree. Never used by the launcher source tree.
import { appendFileSync, readFileSync } from 'node:fs';

const [, , family, operation, ...args] = process.argv;
const scoped = operation === 'large-files' || operation === 'folder-usage';
if (family !== 'pc' || !['diagnose', 'processes', 'checkup', 'large-files', 'folder-usage'].includes(operation)
  || JSON.stringify(args.slice(scoped ? 1 : 0)) !== JSON.stringify(['--format', 'json'])
  || args.length !== (scoped ? 3 : 2)) process.exit(91);
const reports = JSON.parse(readFileSync(new URL('../tests/fixtures/desktop-v420.json', import.meta.url), 'utf8'));
const selectedPath = scoped ? args[0] : null;
if (process.env.PA_V420_FIXTURE_AUDIT) appendFileSync(process.env.PA_V420_FIXTURE_AUDIT,
  operation + ' ' + process.pid + (selectedPath ? ' ' + selectedPath : '') + '\n');
if (process.env.PA_V420_FIXTURE_DELAY_MS) await new Promise(resolve => setTimeout(resolve, Number(process.env.PA_V420_FIXTURE_DELAY_MS)));
const sizes = [2000000001, 2000000000, 1999999999, ...Array.from({ length: 17 }, (_, i) => 900000000 - i)];
const report = operation === 'large-files' ? { schemaVersion: 1, kind: 'pc-large-files', status: 'partial',
  directory: selectedPath, drive: selectedPath.slice(0, 2).toUpperCase(), interpretation: 'size-only',
  limits: { entries: 10000, depth: 6, scanMs: 2500, results: 20, relativePathBytes: 512 },
  coverage: { visitedEntries: 34, eligibleFiles: 25, skippedLinks: 2, skippedSensitive: 3,
    skippedOtherVolume: 1, skippedNames: 1, unreadable: 1 }, limitations: ['scan-entry-limit'],
  files: sizes.map((bytes, i) => ({ path: `file-${String(i).padStart(2, '0')}.bin`, bytes })) }
  : operation === 'folder-usage' ? { schemaVersion: 1, kind: 'pc-folder-usage', status: 'completed',
    directory: selectedPath, drive: selectedPath.slice(0, 2).toUpperCase(), interpretation: 'observed-logical-bytes',
    observedBytes: 900000000, files: [], directories: [], limitations: [],
    limits: { entries: 10000, depth: 6, scanMs: 4500, results: 20, directories: 12, relativePathBytes: 512 },
    coverage: { visitedEntries: 34, eligibleFiles: 25, skippedLinks: 2, skippedSensitive: 3,
      skippedOtherVolume: 1, skippedNames: 1, unreadable: 0 } } : reports[operation];
if (operation === 'diagnose') {
  report.sampleTimes = { cpu: '2026-01-02T03:04:05.000Z', memory: '2026-01-02T03:04:10.000Z' };
  if (process.env.PA_V421_FIXTURE_SAMPLE === 'partial') {
    report.status = 'partial';
    report.cpu = { status: 'unavailable', code: 'cpu-counters-unavailable' };
    report.sampleTimes = { memory: '2026-01-02T03:06:10.000Z' };
  } else if (process.env.PA_V421_FIXTURE_SAMPLE === 'failure') {
    process.stdout.write(JSON.stringify({ status: 'unavailable', code: 'measurement-failed' }));
    process.exit(0);
  }
}
if (operation === 'checkup') {
  report.measurements.system.sampleTimes = { cpu: '2026-01-02T03:05:05.000Z', memory: '2026-01-02T03:05:10.000Z' };
}
process.stdout.write(JSON.stringify(report));
