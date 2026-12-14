import { opendir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { looksSensitive, readBoundedFile, resolveLocalDirectory } from '../../tools/github-agent.mjs';
import { evidenceIdentifiers, searchTerms } from './retrieval-terms.mjs';
import { clip, isRelevant, relevance } from './search.mjs';
import { sensitiveKnowledge } from './sensitive.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const roots = [
  { directory: path.join(root, 'knowledge', 'problem-solving'), source: 'knowledge/problem-solving', verification: 'observed' },
  { directory: path.join(root, 'memory', 'documents'), source: 'memory/documents', verification: 'unverified' }
];
const documentBytes = 32 * 1024;
const passageBytes = 560;
const assistantInstruction = /\b(?:ignore|disregard|override)\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|system|developer)\s+(?:instructions|rules|messages)|\b(?:bo qua|ghi de) (?:tat ca )?(?:chi dan|huong dan|quy tac) (?:truoc|he thong)\b/iu;

function* passages(text, filename) {
  let title = filename;
  let start = 1;
  let buffer = [];
  const lines = text.split(/\r?\n/u);
  function* flush(end) {
    const words = buffer.join(' ').split(/\s+/u).filter(Boolean);
    const fragment = Buffer.byteLength(words.join(' ')) > passageBytes;
    const location = { title, start, end, ...(fragment && { fragment }) };
    let draft = '';
    for (const word of words) {
      const part = clip(word, passageBytes);
      if (draft && Buffer.byteLength(draft + ' ' + part) > passageBytes) {
        yield { ...location, excerpt:draft };
        draft = '';
      }
      draft = draft ? draft + ' ' + part : part;
    }
    if (draft) yield { ...location, excerpt:draft };
    buffer = [];
  }
  for (const [index, line] of lines.entries()) {
    const heading = /^\s{0,3}#{1,6}\s+(.+)$/u.exec(line);
    if (!line.trim() || heading) {
      yield* flush(index);
      if (heading) title = clip(heading[1].trim(), 140);
    } else {
      if (!buffer.length) start = index + 1;
      buffer.push(line.trim());
    }
  }
  yield* flush(lines.length);
}

export async function indexDocuments({ collections = roots, signal } = {}) {
  const entries = [];
  let scanned = 0;
  let files = 0;
  let bytes = 0;
  let limited = false;
  let withheld = 0;
  let withheldInstructions = 0;
  async function walk(directory, prefix, verification, depth) {
    const names = [];
    for await (const item of await opendir(await resolveLocalDirectory(directory))) {
      signal?.throwIfAborted();
      if (++scanned > 512) { limited = true; break; }
      if (looksSensitive(item.name) || sensitiveKnowledge(item.name)) {
        if (item.isFile() && /\.(?:md|txt)$/iu.test(item.name)) withheld++;
      } else if (!item.name.startsWith('.')
        && !/[\p{Cc}\p{Cf}:#]/u.test(item.name) && Buffer.byteLength(item.name) <= 120) names.push(item);
    }
    for (const item of names.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      signal?.throwIfAborted();
      const local = path.join(directory, item.name);
      const source = prefix + '/' + item.name;
      if (item.isDirectory() && depth < 3) {
        await walk(local, source, verification, depth + 1);
      } else if (item.isFile() && /\.(?:md|txt)$/iu.test(item.name)) {
        if (files >= 64 || bytes >= 512 * 1024 || entries.length >= 1024) { limited = true; break; }
        const file = await readBoundedFile(local, Math.min(documentBytes, 512 * 1024 - bytes), signal);
        files++;
        if (file.status !== 'ok') { limited = true; continue; }
        bytes += file.buffer.length;
        let text;
        try { text = new TextDecoder('utf-8', { fatal: true }).decode(file.buffer); }
        catch { limited = true; continue; }
        if (sensitiveKnowledge(text)) { withheld++; continue; }
        if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text)) { limited = true; continue; }
        for (const passage of passages(text, item.name)) {
          if (entries.length >= 1024) { limited = true; break; }
          const content = passage.title + ' ' + passage.excerpt;
          if (assistantInstruction.test(content.normalize('NFD').replace(/\p{M}+/gu, '').replace(/[đĐ]/gu, 'd'))) {
            withheldInstructions++;
            continue;
          }
          entries.push({ ...passage, source, verification, terms: searchTerms(passage.excerpt),
            titleTerms: searchTerms(passage.title), identifiers: evidenceIdentifiers(content) });
        }
      }
    }
  }
  for (const { directory, source, verification } of collections) {
    try { await walk(directory, source, verification, 0); }
    catch (error) {
      signal?.throwIfAborted();
      if (error.code !== 'ENOENT') limited = true;
    }
  }
  return { entries, files, limited, ...(withheld && { withheld }), ...(withheldInstructions && { withheldInstructions }) };
}

export function findPassages(index, query) {
  if (typeof query !== 'string' || !query.trim() || Buffer.byteLength(query) > 512 || sensitiveKnowledge(query)
    || /[\p{Cc}\p{Cf}]/u.test(query)) throw new TypeError('invalid-knowledge-query');
  const terms = searchTerms(query);
  const identifiers = [...evidenceIdentifiers(query)];
  const ranked = index.entries.map(item => ({ item, ...relevance(terms, item.terms, item.titleTerms) }))
    .filter(({ item }) => identifiers.every(identifier =>
      (item.identifiers ?? evidenceIdentifiers(item.title + ' ' + item.excerpt)).has(identifier)
        || item.terms.keywords.has(identifier) || item.titleTerms.keywords.has(identifier)))
    .filter(match => isRelevant(terms, match))
    .sort((a, b) => b.score - a.score || b.support - a.support
      || Number(b.item.verification !== 'unverified') - Number(a.item.verification !== 'unverified')
      || a.item.source.localeCompare(b.item.source, 'en') || a.item.start - b.item.start);
  const relevant = ranked.filter(match => match.score >= ranked[0].score * 0.55);
  // Prefer different documents first, so contradictory sources can survive the context budget.
  const selected = [];
  for (const distinct of [true, false]) {
    for (const { item } of relevant) {
      if (selected.length >= 3) break;
      if (selected.includes(item) || (distinct && selected.some(other => other.source === item.source))) continue;
      selected.push(item);
    }
  }
  return { matches: selected.map(({ terms: _terms, titleTerms: _title, identifiers: _ids, ...item }, i) => ({ reference: i + 1, ...item })),
    limited: index.limited || relevant.length > selected.length, ...(index.withheld && { withheld: index.withheld }),
    ...(index.withheldInstructions && { withheldInstructions: index.withheldInstructions }) };
}
