import { looksSensitive } from './github-agent.mjs';
import { licenseValue } from './review-documents.mjs';

const specifier = /^(?:===|==|!=|~=|<=|>=|<|>)\s*\d+(?:\.\d+)*(?:\.\*)?$/u;
const simpleRange = value => value.split(',').every(item => specifier.test(item.trim()));
const assignment = /^\s*([\w-]+)\s*=\s*(.*?)\s*$/u;
const scalar = /^(?:"([^"\\\r\n]*)"|'([^'\r\n]*)')\s*(?:#.*)?$/u;
const arrayToken = /"[^"\\\r\n]*"|'[^'\r\n]*'|#[^\r\n]*|[,\[\]]|\S/gu;

function dependency(line, source) {
  if (/^[A-Za-z][\w+.-]*:\/\//.test(line)) return undefined;
  const match = /^([A-Za-z0-9][\w.-]{0,99})(?:\[[\w., -]+\])?\s*(.*)$/.exec(line);
  if (!match || looksSensitive(match[1])) return undefined;
  const [, name, spec] = match;
  if (!spec) return { name, source };
  if (spec.length <= 80 && simpleRange(spec)) return { name, version: spec, source };
  return { name, kind: 'unclassified', source };
}

function quotedArray(text) {
  const tokens = (text.match(arrayToken) ?? []).filter(token => !token.startsWith('#'));
  if (tokens[0] !== '[' || tokens.at(-1) !== ']') return undefined;
  const results = [];
  for (let i = 1; i < tokens.length - 1; i += 2) {
    const value = scalar.exec(tokens[i]);
    if (!value || (i + 1 < tokens.length - 1 && tokens[i + 1] !== ',')) return undefined;
    results.push(value[1] ?? value[2]);
  }
  return results;
}

export function parsePyproject(text, path) {
  const data = { projectStatus: 'missing', dependencies: [], runtime: null, license: null, limited: false };
  if (text.includes('"""') || text.includes("'''") || /\\\r?\n/u.test(text)) {
    return { ...data, projectStatus: 'unsupported-format', limited: true };
  }
  let inProject = false;
  let pending;
  const seen = new Set();
  const invalidate = () => ({ ...data, projectStatus: 'unsupported-format', dependencies: [], runtime: null, license: null, limited: true });
  const acceptDependencies = ({ value, source }) => {
    const items = quotedArray(value);
    if (!items) {
      data.limited = true;
      return;
    }
    for (const item of items) {
      const parsed = dependency(item, source);
      if (!parsed || data.dependencies.length === 24) data.limited = true;
      else data.dependencies.push({ ...parsed, group: 'dependencies' });
    }
  };
  for (const [index, line] of text.split(/\r?\n/u).entries()) {
    const section = /^\s*\[([^\[\]]+)\]\s*(?:#.*)?$/u.exec(line)?.[1];
    if (pending) {
      if (section) return invalidate();
      pending.value += '\n' + line;
      if (/\]\s*(?:#.*)?$/u.test(line)) {
        acceptDependencies(pending);
        pending = undefined;
      }
      continue;
    }
    if (/^\s*\[/u.test(line)) {
      inProject = section === 'project';
      if (inProject) {
        if (data.projectStatus !== 'missing') return invalidate();
        data.projectStatus = 'observed';
      }
      if (section?.startsWith('project.optional-dependencies') || section?.startsWith('tool.poetry')) data.limited = true;
      continue;
    }
    if (!inProject) continue;
    const entry = assignment.exec(line);
    if (!entry) continue;
    const [, key, value] = entry;
    if (!['dynamic', 'dependencies', 'requires-python', 'license'].includes(key)) continue;
    if (seen.has(key)) return invalidate();
    seen.add(key);
    const source = { path, line: index + 1, field: 'project.' + key };
    if (key === 'dynamic') data.limited = true;
    if (key === 'dependencies') {
      if (value.startsWith('[') && !/\]\s*(?:#.*)?$/u.test(value)) pending = { value, source };
      else acceptDependencies({ value, source });
    }
    if (key === 'requires-python') {
      const literal = scalar.exec(value);
      const spec = literal?.[1] ?? literal?.[2];
      if (spec && spec.length <= 80 && simpleRange(spec)) data.runtime = { name: 'Python', range: spec, source };
      else data.limited = true;
    }
    if (key === 'license') {
      const literal = scalar.exec(value) ?? /^\{\s*text\s*=\s*(?:"([^"\\]*)"|'([^']*)')\s*\}\s*(?:#.*)?$/u.exec(value);
      const license = licenseValue(literal?.[1] ?? literal?.[2] ?? '');
      data.license = license ? { status: 'declared', value: license, source }
        : { status: /^\{\s*file\s*=/.test(value) ? 'file-reference' : 'unclassified', source };
    }
  }
  if (pending) return invalidate();
  return data;
}

export function parseRequirements(text, path) {
  const dependencies = [];
  let limited = false;
  for (const [index, raw] of text.split(/\r?\n/u).entries()) {
    const line = raw.replace(/\s+#.*$/u, '').trim();
    if (!line || line.startsWith('#')) continue;
    const parsed = line.length <= 200 && dependency(line, { path, line: index + 1 });
    if (!parsed || dependencies.length === 24) limited = true;
    else {
      dependencies.push({ ...parsed, group: 'requirements' });
      if (parsed.kind) limited = true;
    }
  }
  return { dependencies, limited };
}
