// Read only a leading sequence of recognizable declarations. Stopping before
// ordinary code avoids mistaking comments, templates, regex literals or JSX for imports.
export function leadingImports(source) {
  const tokens = /\s+|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:[^'\\\r\n]|\\[^\r\n])*'|"(?:[^"\\\r\n]|\\[^\r\n])*"|[A-Za-z_$][\w$]*|./sy;
  if (source.startsWith('#!')) {
    const end = source.search(/[\r\n]/);
    if (end === -1) return [];
    tokens.lastIndex = end;
  }
  function next() {
    const start = tokens.lastIndex;
    let match;
    while ((match = tokens.exec(source))) {
      const value = match[0];
      if (!/^(?:\s|\/\/|\/\*)/.test(value)) {
        return { value, newline: /[\r\n\u2028\u2029]/.test(source.slice(start, match.index)) };
      }
    }
    return { value: '', newline: true };
  }

  let current = next();
  function take(value) {
    if (current.value !== value) return false;
    current = next();
    return true;
  }
  function identifier() {
    if (!/^[A-Za-z_$][\w$]*$/.test(current.value)) return null;
    const value = current.value;
    current = next();
    return value;
  }
  function bindings() {
    if (take('*')) return take('as') && identifier() ? [] : null;
    if (!take('{')) return null;
    const names = [];
    while (!take('}')) {
      let name = identifier();
      if (!name) return null;
      if (name === 'type' && current.value !== 'as' && /^[A-Za-z_$][\w$]*$/.test(current.value)) {
        name = identifier();
      }
      if (take('as') && !identifier()) return null;
      names.push(name);
      if (!take(',')) return take('}') ? names : null;
    }
    return names;
  }
  const quoted = value => /^(?:'[^']*'|"[^"]*")$/.test(value);
  const declarations = [];
  while (current.value && declarations.length < 256) {
    if (take(';')) continue;
    if (current.value === '"use strict"' || current.value === "'use strict'") {
      current = next();
      if (!take(';') && !current.newline) break;
      continue;
    }
    const kind = current.value;
    if (kind !== 'import' && kind !== 'export') break;
    current = next();
    let names = [];
    if (kind === 'export' || !quoted(current.value)) {
      // For TS, "type" is a modifier before a list or a type name. It can
      // also be the default binding in "import type from ...".
      let defaultName;
      if (kind === 'import') defaultName = identifier();
      if (kind === 'export') take('type');
      if (defaultName === 'type' && current.value !== 'from' && current.value !== ',') {
        defaultName = identifier();
      }
      if (kind === 'export' || !defaultName || take(',')) {
        if (kind === 'export' && take('*')) {
          if (take('as') && !identifier()) break;
        } else {
          names = bindings();
          if (!names) break;
        }
      }
      if (!take('from')) break;
    }
    const literal = current.value;
    if (!quoted(literal)) break;
    current = next();
    if (!take(';') && (!current.newline || ['with', 'assert'].includes(current.value))) break;
    declarations.push({ kind, specifier: literal.slice(1, -1), names });
  }
  return declarations;
}
