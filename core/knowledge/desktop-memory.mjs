import { exactKeys, isRecord } from '../tool-contract.mjs';
import { editKnowledge, KnowledgeError, memoryCategories, memoryKinds, readKnowledge, showKnowledge } from './store.mjs';
import { searchKnowledge } from './search.mjs';
import { sensitiveKnowledge, sensitiveRecord, withheldNotice } from './sensitive.mjs';

const actions = ['memory-list', 'memory-show', 'memory-save', 'memory-delete'];
export const isMemoryOperation = operation => actions.includes(operation);
const base = ['version', 'operation'];
const idField = value => typeof value === 'string' && /^[a-f0-9-]{36}$/u.test(value);
const stamp = value => typeof value === 'string' && value.length === 24;
const text = (value, max) => typeof value === 'string' && Buffer.byteLength(value) <= max;
const kinds = { verified: 'Dữ kiện đã đối chiếu', 'user-note': 'Ghi chú người dùng',
  'ai-inference': 'Suy luận AI', experience: 'Kinh nghiệm chưa kiểm chứng' };
const categories = { goal: 'Mục tiêu', preference: 'Sở thích', environment: 'Môi trường', work: 'Công việc', general: 'Chung' };

const memoryErrorMessages = new Map([
  ['Duplicate knowledge text in this scope.', 'Nội dung này đã có trong Bộ nhớ. Hãy sửa nội dung hoặc mở ghi chú đã lưu để cập nhật.'],
  ['Invalid record fields or field size.', 'Hãy nhập tiêu đề, nội dung và nguồn. Rút ngắn các trường nếu vượt giới hạn UTF-8.'],
  ['Knowledge store is locked.', 'Kho Bộ nhớ đang bận. Hãy đợi lượt ghi khác hoàn tất rồi thử lại.'],
  ['Knowledge store limit reached.', 'Kho Bộ nhớ đã đầy. Hãy xóa ghi chú bạn không cần trước khi lưu thêm.'],
  ['Knowledge record not found in this scope.', 'Ghi chú không còn trong Bộ nhớ. Hãy bấm Tìm / xem để cập nhật danh sách.'],
  ['Ghi chú đã thay đổi. Hãy mở lại trước khi sửa hoặc xóa.', 'Ghi chú đã thay đổi. Hãy mở lại trước khi sửa hoặc xóa.']
]);

function valid(request) {
  const { operation, id, query, record, revision } = request;
  if (request.version !== 1) return false;
  if (operation === 'memory-list') return exactKeys(request, [...base, 'query']) && text(query, 512);
  if (operation === 'memory-show') return exactKeys(request, [...base, 'id']) && idField(id);
  if (operation === 'memory-delete') return exactKeys(request, [...base, 'id', 'revision']) && idField(id) && stamp(revision);
  return (exactKeys(request, [...base, 'record']) || (exactKeys(request, [...base, 'record', 'id', 'revision'])
    && idField(id) && stamp(revision))) && exactKeys(record, ['title', 'text', 'source', 'kind', 'category'])
    && text(record.title, 160) && text(record.text, 4096) && text(record.source, 200)
    && memoryKinds.includes(record.kind) && memoryCategories.includes(record.category);
}

function summary({ id, title, kind, category, updatedAt: revision }) {
  return { id, title, kind, category, revision };
}

export async function desktopMemory(request, root) {
  if (!isRecord(request) || !isMemoryOperation(request.operation) || !valid(request)) {
    return { version: 1, status: 'rejected', display: 'Hãy kiểm tra yêu cầu. Từ khóa tìm tối đa 512 byte UTF-8. Khi lưu, hãy rút ngắn các trường nếu vượt giới hạn tiêu đề 160, nội dung 4.096 hoặc nguồn 200 byte.' };
  }
  const config = { root, scope: 'personal' };
  const { operation, query, id, revision, record } = request;
  const done = (result, display) => ({ version: 1, status: 'completed', result, display });
  try {
    if (operation === 'memory-list') {
      const keyword = query.trim();
      if (sensitiveKnowledge(keyword)) return { version: 1, status: 'rejected',
        display: 'Từ khóa có dấu hiệu chứa dữ liệu nhạy cảm. Hãy dùng từ khóa khác.' };
      let records, withheld;
      if (keyword) {
        const searched = await searchKnowledge({ ...config, query: keyword, limit: 10 });
        records = searched.matches.map(summary);
        withheld = searched.withheld;
      } else {
        withheld = 0;
        records = (await readKnowledge(config)).map(note => {
          if (!sensitiveRecord(note)) return summary(note);
          withheld++;
          // Opaque entries preserve the option to remove an old note by ID.
          return { id: note.id, title: 'Ghi chú bị ẩn', revision: note.updatedAt };
        });
      }
      const heading = records.length
        ? 'Tìm thấy ' + records.length + ' mục. Chọn một mục rồi bấm “Xem / sửa…”.'
        : 'Chưa tìm thấy ghi nhớ phù hợp.';
      return done({ records, ...(withheld && { withheld }) }, [heading, withheldNotice(withheld, 'ghi chú trong kho')].filter(Boolean).join('\n'));
    }
    if (operation === 'memory-show') {
      const note = await showKnowledge({ ...config, id });
      if (sensitiveRecord(note)) {
        return { version: 1, status: 'rejected', display: 'Ghi chú cũ có dấu hiệu nhạy cảm. Bạn có thể xóa mục trong danh sách.' };
      }
      return done(note, [note.title, [kinds[note.kind] ?? 'Ghi chú cũ', categories[note.category] ?? 'Chung'].join(' · '),
        'Nguồn · ' + note.source, '', note.text].join('\n'));
    }
    if (operation === 'memory-delete') {
      return done(await editKnowledge({ ...config, id, expectedUpdatedAt: revision }), 'Đã xóa ghi nhớ.');
    }
    const change = { ...record, title: record.title.trim(), text: record.text.trim(), source: record.source.trim(),
      verification: record.kind === 'verified' ? 'observed' : 'unverified' };
    const saved = await editKnowledge({ ...config, id, expectedUpdatedAt: revision, change });
    return done({ id:saved.id, revision:saved.updatedAt }, 'Đã lưu ghi nhớ cục bộ.');
  } catch (error) {
    if (error instanceof KnowledgeError && error.code === 'lock-release-failed') {
      return { version: 1, status: 'partial', code: error.code, display: error.message,
        ...(operation === 'memory-save' && error.commit && { result: { committed: true, ...error.commit } }) };
    }
    if (error instanceof KnowledgeError && ['lock-ownership-lost', 'snapshot-conflict', 'snapshot-write-blocked'].includes(error.code)) {
      return { version: 1, status: 'rejected', code: error.code, display: error.message };
    }
    const display = error instanceof KnowledgeError && (['sensitive-value', 'lock-unverified', 'lock-recovery-blocked'].includes(error.code)
      ? error.message : memoryErrorMessages.get(error.message));
    const code = error instanceof KnowledgeError && (error.code === 'lock-unverified' || error.code === 'lock-recovery-blocked'
      ? error.code : error.message === 'Ghi chú đã thay đổi. Hãy mở lại trước khi sửa hoặc xóa.' ? 'memory-stale'
        : error.message === 'Knowledge record not found in this scope.' ? 'memory-missing'
          : error.message === 'Knowledge store is locked.' ? 'lock-active' : undefined);
    return { version: 1, status: 'rejected', ...(code && { code }),
      display: display || 'Không đọc hoặc ghi được mục này. Hãy kiểm tra quyền truy cập thư mục memory rồi mở lại danh sách.' };
  }
}
