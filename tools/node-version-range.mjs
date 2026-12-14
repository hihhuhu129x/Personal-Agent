const stable = /^(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/u;
const clause = /^(>=|<=|>|<|=|~|\^)?v?(\d{1,5})(?:\.(\d{1,5}|[x*])(?:\.(\d{1,5}|[x*]))?)?$/iu;
const simple = /^(?:>=|<=|>|<|=)?\d{1,5}(?:\.\d{1,5}){0,2}$/u;
const number = (a, b = 0, c = 0) => (+a * 100000 + +b) * 100000 + +c;

function matchClause(part, installed) {
  if (/^[*x]$/iu.test(part)) return true;
  const pieces = clause.exec(part);
  if (!pieces) return null;
  const [, operator, major, rawMinor, rawPatch] = pieces;
  const wildcard = value => /^[x*]$/iu.test(value ?? '');
  if (wildcard(rawMinor) && rawPatch && !wildcard(rawPatch)) return null;
  const minor = wildcard(rawMinor) ? undefined : rawMinor;
  const patch = wildcard(rawPatch) ? undefined : rawPatch;
  const lower = number(major, minor, patch);
  const upper = lower + (minor === undefined ? 100000 ** 2 : patch === undefined ? 100000 : 1);
  switch (operator) {
    case '>=': return installed >= lower;
    case '>': return installed >= upper;
    case '<': return installed < lower;
    case '<=': return installed < upper;
    case '~': return installed >= lower && installed < (minor === undefined ? number(+major + 1) : number(major, +minor + 1));
    case '^': return installed >= lower && installed < (+major > 0 || minor === undefined ? number(+major + 1)
      : +minor > 0 || patch === undefined ? number(major, +minor + 1) : number(major, minor, +patch + 1));
    default: return installed >= lower && installed < upper;
  }
}

// Works with stable releases and common npm comparators. Unknown syntax remains unverified.
export function compareVersionRange(version, expression, { extended = true } = {}) {
  const current = typeof version === 'string' && stable.exec(version);
  if (!current || typeof expression !== 'string' || expression.length > 160 || !expression.trim()) return 'unknown';
  const installed = number(...current.slice(1));
  const branches = expression.split('||').map(branch => branch.trim().replace(/([<>=~^])\s+/gu, '$1').split(/\s+/u));
  if (!extended && (branches.length !== 1 || branches[0].some(part => !simple.test(part)))) return 'unknown';
  const comparisons = branches.map(branch => branch.map(part => matchClause(part, installed)));
  if (comparisons.some(branch => branch.every(match => match === true))) return 'matches';
  return comparisons.some(branch => branch.includes(null)) ? 'unknown' : 'mismatch';
}
