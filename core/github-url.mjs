export function githubUrl(value) {
  if (typeof value !== 'string') return null;
  const match = /^https:\/\/github\.com\/([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9_][a-z0-9_.-]{0,103}?)\/?$/i.exec(value);
  if (!match || match[0] !== value) return null;
  const name = match[2].replace(/\.git$/i, '');
  if (!name || name.length > 100 || name.endsWith('.')) return null;
  return `https://github.com/${match[1]}/${name}.git`;
}
