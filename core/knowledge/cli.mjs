import { editKnowledge, KnowledgeError, readKnowledge, showKnowledge } from './store.mjs';
import { searchKnowledge } from './search.mjs';
import { sensitiveKnowledge, sensitiveRecord } from './sensitive.mjs';

export const memoryUsage = '       node core/cli.mjs memory add --scope <slug> --title <text> --text <text> --source <reference> [--verification <status>] [--expires <YYYY-MM-DD>]\n'
  + '       node core/cli.mjs memory search --scope <slug> --query <text> [--limit <1..10>]\n'
  + '       node core/cli.mjs memory show <id> --scope <slug>\n'
  + '       node core/cli.mjs memory list --scope <slug>\n'
  + '       node core/cli.mjs memory update <id> --scope <slug> <one-or-more-record-options>\n'
  + '       node core/cli.mjs memory delete <id> --scope <slug>';

export async function runMemoryCommand([action, ...args], { root } = {}) {
  const needsId = ['show', 'update', 'delete'].includes(action);
  const id = needsId ? args.shift() : undefined;
  const recordFlags = ['--title', '--text', '--source', '--verification', '--kind', '--category', '--expires'];
  const allowed = new Set(['--scope', ...(action === 'search' ? ['--query', '--limit'] :
    ['add', 'update'].includes(action) ? recordFlags : [])]);
  const options = new Map();
  if (!['add', 'list', 'search', 'show', 'update', 'delete'].includes(action) || args.length % 2
    || (needsId && (!id || id.startsWith('--')))) throw new TypeError('Invalid memory command.');
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = args.slice(i, i + 2);
    if (!allowed.has(flag) || options.has(flag) || !value?.trim()) throw new TypeError('Invalid memory option.');
    options.set(flag, value.trim());
  }
  const scope = options.get('--scope');
  if (!scope) throw new TypeError('Specify a memory scope.');
  const config = { root, scope };
  if (action === 'list') return (await readKnowledge(config)).map(record => {
    const { id, title, kind, category } = record;
    return sensitiveRecord(record) ? { id, title: 'Ghi chú bị ẩn', withheld: true } : { id, title, kind, category };
  });
  if (action === 'show') {
    const record = await showKnowledge({ ...config, id });
    if (sensitiveRecord(record))
      throw new KnowledgeError('Ghi chú cũ có dấu hiệu nhạy cảm. Bạn có thể xóa mục trong danh sách.');
    return record;
  }
  if (action === 'search') {
    const query = options.get('--query');
    const limit = options.get('--limit');
    if (!query || (limit !== undefined && !/^(?:[1-9]|10)$/.test(limit))) throw new TypeError('Invalid memory search.');
    if (sensitiveKnowledge(query)) throw new KnowledgeError('Hãy bỏ dữ liệu nhạy cảm khỏi truy vấn Bộ nhớ rồi thử lại.');
    return searchKnowledge({ ...config, query, limit: limit === undefined ? undefined : Number(limit) });
  }
  if (action === 'delete') return editKnowledge({ ...config, id });
  const change = Object.fromEntries(recordFlags.slice(0, -1)
    .filter(flag => options.has(flag)).map(flag => [flag.slice(2), options.get(flag)]));
  const expiration = options.get('--expires');
  if (expiration !== undefined) {
    if (expiration === 'none') change.expiresAt = null;
    else {
      const date = new Date(expiration + 'T00:00:00.000Z');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(expiration) || !Number.isFinite(date.getTime())
        || !date.toISOString().startsWith(expiration)) throw new KnowledgeError('Invalid expiration date.');
      change.expiresAt = date.toISOString();
    }
  }
  if (!Object.keys(change).length || (action === 'add' && !['title', 'text', 'source'].every(key => key in change))) {
    throw new TypeError('Specify record fields.');
  }
  return editKnowledge({ ...config, id, change });
}
