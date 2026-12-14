import { findPassages, indexDocuments } from './documents.mjs';
import { withheldNotice } from './sensitive.mjs';
import { evidenceIdentifiers, searchTerms } from './retrieval-terms.mjs';
import { lookupClauses } from '../desktop-clauses.mjs';
import { documentLookupQuery, obligation } from '../desktop-obligations.mjs';
import { normalizePcQuestion } from '../pc-intent.mjs';
import { diagnosticQuestion, fixedDefinition, suppliedDiagnosis, technicalEvidence } from '../problem-diagnosis.mjs';
import { modelNotice } from '../../models/local-model-profile.mjs';
import { relevance, isRelevant } from './search.mjs';

const asksForAnswer = /\b(?:giai thich|dinh nghia|la gi|nghia gi|nghia la gi|tai sao|vi sao|the nao|cach|nguyen nhan|so sanh|tom tat|xac nhan|what|why|how|where|when|which|explain|define|compare|summarize|fix|verify)\b/u;

export function wantsKnowledgeAnswer(question) {
  return documentLookupQuery(question) === question.trim()
    && (question.trimEnd().endsWith('?') || asksForAnswer.test(normalizePcQuestion(question)));
}

const genericQuestionTerms = /^(?::explanation|:evidence|answer|check|verify|fail(?:ed|s|ure)?|cause|prevent|fix|kiem|tra|loi|nguyen|nhan)$/u;

export function knowledgeModelSources(question, matches) {
  const identifiers = evidenceIdentifiers(question);
  const query = searchTerms(question);
  const topic = [...query.terms].filter(([key, term]) =>
    !identifiers.has(term.literal) && !genericQuestionTerms.test(key));
  return matches.filter(passage => {
    if (passage.fragment) return false;
    const excerpt = searchTerms(passage.excerpt);
    const title = searchTerms(passage.title);
    return identifiers.size
      ? [...identifiers].every(id => title.keywords.has(id) || excerpt.keywords.has(id))
        && topic.some(([key]) => excerpt.terms.has(key))
      : isRelevant(query, relevance(query, excerpt, title));
  });
}

function documentedField(question, matches) {
  // Compare explicit values for a single field under the same entity heading.
  // Loose mentions or values qualified by a version or environment remain excerpts.
  const focus = /^(?:what is (?:the )?|cho biet )([a-z][a-z0-9 _-]{1,48}) (?:for|of|cua) ([a-z][a-z0-9_-]{2,})$/u
    .exec(normalizePcQuestion(question));
  if (!focus) return;
  const [, field, entity] = focus;
  const units = { ms: 1, millisecond: 1, milliseconds: 1, s: 1000, second: 1000, seconds: 1000,
    min: 60_000, minute: 60_000, minutes: 60_000 };
  const values = [];
  for (const item of matches) {
    if (item.fragment) continue;
    if (normalizePcQuestion(item.title) !== entity) continue;
    const assignment = /^([a-z][a-z0-9 _-]{1,48})\s*[:=]\s*(\d{1,9}(?:\.\d{1,3})?)\s*(ms|milliseconds?|s|seconds?|min|minutes?)?\s*[.!]?$/iu
      .exec(item.excerpt);
    if (!assignment || normalizePcQuestion(assignment[1]) !== field) continue;
    const unit = assignment[3]?.toLowerCase();
    const [integer, fraction = ''] = assignment[2].split('.');
    const amount = BigInt(integer + fraction.padEnd(3, '0')) * BigInt(units[unit] ?? 1);
    values.push({ reference: item.reference, value: assignment[2] + (unit ? ' ' + unit : ''),
      amount, dimension: unit ? 'time' : 'number', source: item.source });
  }
  if (!values.length) return;
  const conflict = values.some(a => values.some(b => a.source !== b.source
    && a.dimension === b.dimension && a.amount !== b.amount));
  return { field, values: values.map(({ reference, value }) => ({ reference, value })), conflict };
}

export function knowledgeObligations(question) {
  const single = obligation('knowledge', { query: question });
  if (!single) return [];
  if (suppliedDiagnosis(question)) return [single];
  return [...new Set(lookupClauses(question).filter(Boolean))].map(query => obligation('knowledge', { query }));
}

export async function queryKnowledge(question, { synthesize = false, index, references, signal, modelOptions, admit,
  synthesisQuestion = question } = {}) {
  if (!obligation('knowledge', { query: question })) throw new TypeError('invalid-knowledge-query');
  signal?.throwIfAborted();
  const definition = !references && fixedDefinition(question);
  if (definition) return { status: 'definition', query: question, lookupQuery: question, matches: [], definition };
  const guidance = !references && diagnosticQuestion(question);
  if (guidance) return { status: 'guidance', query: question, lookupQuery: question, matches: [], definition: guidance };
  const lookupQuery = documentLookupQuery(question);
  const result = references ?? { ...findPassages(await (index ?? indexDocuments({ signal })), lookupQuery), query: question, lookupQuery };
  signal?.throwIfAborted();
  if (!result.matches.length) return { ...result, status: 'insufficient' };
  const field = documentedField(lookupQuery, result.matches);
  if (field) return { ...result, field, status: field.conflict ? 'conflict' : 'documented' };
  if (!synthesize || lookupQuery !== question.trim()) return { ...result, status: 'references' };
  const sources = knowledgeModelSources(lookupQuery, result.matches);
  if (sources.every(item => item.verification === 'unverified')) return { ...result, status: 'insufficient' };
  try {
    const { answerFromKnowledge } = await import('../../models/knowledge-ollama.mjs');
    const { references:ids, suppliedReferences } = await answerFromKnowledge(synthesisQuestion, sources, { ...modelOptions, signal, admit });
    const excerpts = sources.filter(item => ids.includes(item.reference));
    if (!excerpts.some(item => item.verification !== 'unverified')) return { ...result, status:'insufficient' };
    return { ...result, status:'selection', selection:{ source:'model', references:excerpts.map(item => item.reference),
      suppliedReferences, excerpts } };
  } catch (error) {
    signal?.throwIfAborted();
    const code = error.code ?? error.message;
    return { ...result, status:'model-unavailable', code:
      typeof code === 'string' && /^(?:ollama-[a-z-]+|knowledge-invalid-answer)$/u.test(code)
        ? code : 'ollama-model-unavailable' };
  }
}

export function knowledgeStatus(result, query) {
  const lookup = documentLookupQuery(query);
  if (result.query !== query || result.lookupQuery !== lookup || !result.matches.length) return 'unavailable';
  // Keyword coverage can confirm the subject of a lookup. It cannot verify
  // that a passage or model interpretation answers an open-ended question.
  const terms = searchTerms(lookup).terms;
  const covered = terms.size > 0 && [...terms.keys()].every(key => result.matches.some(item =>
    searchTerms(item.title + ' ' + item.excerpt).terms.has(key)));
  return covered && !wantsKnowledgeAnswer(query) && ['references', 'documented'].includes(result.status)
    ? 'completed' : 'partial';
}

export function knowledgeText(result) {
  if (result.status === 'definition' || result.status === 'guidance') return technicalEvidence(result.definition, false);
  const lines = [];
  if (result.status === 'insufficient') lines.push('Chưa đủ bằng chứng để kết luận.');
  if (result.status === 'conflict') lines.push('Các nguồn được trích có dấu hiệu mâu thuẫn. Cần kiểm tra lại.');
  if (result.field) {
    lines.push('Giá trị được ghi cho ' + result.field.field + ' · ' + result.field.values
      .map(item => '[' + item.reference + '] ' + item.value).join(' | '),
    'Kiểm tra cấu hình hiệu lực và phiên bản đang dùng trước khi áp dụng giá trị trong tài liệu.');
  }
  if (result.status === 'model-unavailable') lines.push(result.code === 'knowledge-invalid-answer'
    ? 'Ollama trả lựa chọn đoạn trích không hợp lệ.' : modelNotice(result.code));
  if (result.status === 'selection') lines.push('Đoạn trích Ollama chọn để đối chiếu · '
    + result.selection.references.map(n => '[' + n + ']').join(' ') + '. Mức xác minh theo từng nguồn.');
  if (result.matches.length) lines.push('', 'Đoạn trích từ tài liệu cục bộ');
  for (const { reference, title, source, start, end, verification, excerpt, fragment } of result.matches) {
    lines.push('[' + reference + '] ' + title + ' · ' + source + '#L' + start + '-L' + end
      + (verification === 'unverified' ? ' · tài liệu người dùng, chưa xác minh' : ' · tài liệu dự án')
      + (fragment ? ' · đoạn bị giới hạn độ dài' : ''),
    excerpt, '');
  }
  if (result.limited) lines.push('Một số mục nằm ngoài giới hạn đọc hoặc hiển thị.');
  if (result.withheld) lines.push(withheldNotice(result.withheld, 'tài liệu'));
  if (result.withheldInstructions) lines.push('Đã bỏ ' + result.withheldInstructions + ' đoạn có chỉ thị nhắm vào Agent.');
  return lines.join('\n').trim();
}
