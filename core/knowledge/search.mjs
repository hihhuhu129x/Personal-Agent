import { duplicateKey, KnowledgeError, readKnowledge } from './store.mjs';
import { searchTerms } from './retrieval-terms.mjs';
import { sensitiveKnowledge, sensitiveRecord } from './sensitive.mjs';
import { memoryCategory, memoryFact, memoryGoalSubject, memoryInstruction, validContextRetrieval } from './personal-memory.mjs';

const verificationRank = { unverified: 0, observed: 1, 'independently-verified': 2 };

function weight(term, match) {
  if (!match) return 0;
  if (!term.specific) return 1;
  return 1.5 + (term.words.length > 1 || match.words.length > 1 ? 0.5 : 0)
    + (term.literal === match.literal ? 0.25 : 0);
}

export function relevance(query, body, title) {
  let score = 0;
  let support = 0;
  let specificPhrase = false;
  for (const [key, term] of query.terms) {
    const inBody = body.terms.get(key);
    const inTitle = title?.terms.get(key);
    if (!inBody && !inTitle) continue;
    support++;
    score += Math.max(weight(term, inBody), 1.5 * weight(term, inTitle));
    specificPhrase ||= term.specific
      && (term.words.length > 1 || inBody?.words.length > 1 || inTitle?.words.length > 1);
  }
  // Preserve short literal lookups within recognized phrases.
  if (score === 0 && query.keywords.size <= 2) {
    for (const word of query.keywords) {
      if (title?.keywords.has(word)) score += 1.5;
      else if (body.keywords.has(word)) score++;
    }
  }
  return { score, support, specificPhrase };
}

export function isRelevant(query, { score, support, specificPhrase }) {
  return score > 0 && (query.terms.size <= 2 || specificPhrase || (support >= 2 && score >= 3));
}

function excerptScore(query, text, terms) {
  const body = terms(text);
  let { score } = relevance(query, body);
  // Prefer the wording of the query when choosing among multilingual excerpts.
  for (const word of query.keywords) if (body.keywords.has(word)) score += 0.5;
  return score;
}

export function clip(text, maxBytes) {
  let bytes = 0;
  let length = 0;
  for (const character of text) {
    bytes += Buffer.byteLength(character);
    if (bytes > maxBytes) break;
    length += character.length;
  }
  return text.slice(0, length).trimEnd();
}

function excerpt(text, query, maxBytes, terms) {
  let best = '';
  let bestScore = -1;
  for (const line of text.split(/(?<=[.!?])\s+|\r?\n/)) {
    let chunk = '';
    let bytes = 0;
    for (const word of line.trim().split(/\s+/)) {
      const size = Buffer.byteLength(word);
      if (chunk && bytes + size + 1 > maxBytes) {
        const score = excerptScore(query, chunk, terms);
        if (score > bestScore) [best, bestScore] = [chunk, score];
        chunk = '';
        bytes = 0;
      }
      if (chunk) { chunk += ' '; bytes++; }
      chunk += clip(word, maxBytes);
      bytes += Math.min(size, maxBytes);
    }
    const score = excerptScore(query, chunk, terms);
    if (chunk && score > bestScore) [best, bestScore] = [chunk, score];
  }
  return best;
}

// Chat recall looks up an identified note. A shared word alone is weak
// evidence for a multi-word name, even when that word is a technical term.
const recallTerms = text => searchTerms(text.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2'));

function recallMatch(query, body, title) {
  const result = relevance(query, body, title);
  const titleSupport = [...query.terms.keys()].filter(key => title.terms.has(key)).length;
  return { ...result, score: result.score + titleSupport,
    accepted: query.terms.size > 0 && result.support === query.terms.size };
}

function contextualRank(record, fact, query, words, { mode, category, attribute }) {
  const tokenize = mode === 'draft' ? recallTerms : searchTerms;
  const terms = recallMatch(words, tokenize(record.text), tokenize(record.title));
  if (mode === 'draft') {
    if (duplicateKey(record) === duplicateKey({ ...record, text:query }))
      return { score:100, support:terms.support, relation:'duplicate' };
    if (fact?.attribute === undefined) return;
    const old = memoryFact(record.text);
    if (fact.attribute !== old?.attribute || fact.subject !== old.subject) return;
    return { score:50 + terms.support, support:terms.support,
      relation:fact.value && old.value && fact.value !== old.value ? 'conflict' : 'related' };
  }
  if (record.category !== category) return;
  if (attribute === 'work') return terms.accepted ? terms : undefined;
  const old = memoryFact(record.text);
  const subject = attribute === 'task-goal' && old?.attribute === 'deadline' ? old.subject
    : ['goal','task-goal'].includes(attribute) ? memoryGoalSubject(record.text, old)
      : old?.attribute === attribute ? old.subject : undefined;
  return subject === query
    ? { score:10 + terms.score, support:terms.support } : undefined;
}

export async function searchKnowledge({ query, limit = 5, maxBytes = 8192, excerptBytes = 480, recall = false,
  mode, category, attribute, ...options }) {
  if (typeof query !== 'string' || !query.trim() || Buffer.byteLength(query) > 512
    || sensitiveKnowledge(query)
    || !Number.isInteger(limit) || limit < 1 || limit > 10
    || !Number.isInteger(maxBytes) || maxBytes < 128 || maxBytes > 8192
    || !Number.isInteger(excerptBytes) || excerptBytes < 1 || excerptBytes > 480
    || (mode !== undefined || category !== undefined || attribute !== undefined)
      && (recall || options.scope !== 'personal' || !validContextRetrieval({ mode, category, attribute }))) {
    throw new KnowledgeError('Invalid search query or limits.');
  }
  const terms = recall || mode === 'draft' ? recallTerms : searchTerms;
  const words = terms(query);
  const match = recall ? recallMatch : relevance;
  const now = new Date().toISOString();
  const records = (await readKnowledge(options)).filter(record => !record.expiresAt || record.expiresAt > now);
  const visible = records.filter(record => !sensitiveRecord(record));
  const withheld = records.length - visible.length;
  const fact = mode === 'draft' && memoryFact(query);
  const ranked = visible.flatMap(record => {
    if (mode) {
      if (memoryInstruction(record.title) || memoryInstruction(record.text)) return [];
      const result = contextualRank(record, fact, query, words, { mode, category:category ?? memoryCategory(attribute), attribute });
      return result ? [{ record, ...result }] : [];
    }
    const result = match(words, terms(record.text), terms(record.title));
    return (recall ? result.accepted : isRelevant(words, result)) ? [{ record, ...result }] : [];
  })
    .sort((a, b) => b.score - a.score || b.support - a.support
      || verificationRank[b.record.verification] - verificationRank[a.record.verification]
      || b.record.updatedAt.localeCompare(a.record.updatedAt)
      || a.record.id.localeCompare(b.record.id));
  const result = { matches: [], limited: false, ...(withheld && { withheld }),
    ...(mode && { retrieval:{ scope:options.scope, query, mode, ...(category && { category }), ...(attribute && { attribute }) } }) };
  const selected = recall ? ranked.filter(item => item.score >= 0.7 * ranked[0].score) : ranked;
  for (const { record, relation } of selected.slice(0, limit)) {
    const { id, title, source, scope, verification, updatedAt, expiresAt, text, kind, category } = record;
    const item = { id, title, source, scope, verification, updatedAt, expiresAt, kind, category,
      excerpt: excerpt(text, words, excerptBytes, terms), ...(relation && { relation }) };
    result.matches.push(item);
    if (Buffer.byteLength(JSON.stringify(result)) + 1 > maxBytes) result.matches.pop();
  }
  result.limited = result.matches.length < selected.length;
  if (recall) result.retrieval = { scope: options.scope, query, recall };
  return result;
}
