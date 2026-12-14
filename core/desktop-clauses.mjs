import { desktopMetric } from './desktop-context.mjs';
import { normalizePcQuestion } from './pc-intent.mjs';
import { routeDesktopQuestion, routeFileQuestion } from './desktop-conversation.mjs';
import { folderSelection } from './desktop-path.mjs';
import { obligation } from './desktop-obligations.mjs';

// Keep literal spelling for path readers. Separators in quotes and decimal
// commas belong to the operand. Never normalize a path to recover its spelling.
const tokens = /"[^"\r\n]*"|[,;](?!\d)|\s+(?:và|va|cùng với|cung voi|kèm|kem|đồng thời|dong thoi|and|hoặc|hoac|or)\s+|\s*\+\s*/giu;
const lookupTokens = new RegExp(tokens.source + '|\\s+(?:rồi|roi|sau đó|sau do|then|after that)\\s+|(?<=\\?)\\s+', tokens.flags);
export function clauses(question, separators = tokens) {
  const parts = [];
  let start = 0, alternative = false;
  for (const token of question.matchAll(separators)) {
    if (token[0][0] === '"') continue;
    const part = question.slice(start, token.index).trim();
    if (/(?:^|\s)[a-z]:[\\/]/iu.test(part.replace(/"[^"]*"/gu,'')))
      return { ambiguousPath:true, parts:[part,question.slice(token.index).trim()] };
    if (part) parts.push(part);
    alternative ||= /^(?:hoac|or)$/u.test(normalizePcQuestion(token[0]));
    start = token.index + token[0].length;
  }
  parts.push(question.slice(start).trim());
  return { parts, alternative };
}

export const lookupClauses = question => clauses(question, lookupTokens).parts;

const readPrefix = /^(?:(?:hay|vui long|please) )?(?:(?:do|xem|kiem tra|cho biet|bao|liet ke|kiem ke|check|measure|inspect|show(?: me)?|list) )?/u;
const developmentTool = /^(?:node|npm|python|git|ollama)$/u;
export function environmentNames(raw) {
  const text = normalizePcQuestion(raw).replace(readPrefix,'');
  const match = /^(?:(?:may nay co )?moi truong(?: lap trinh| phat trien)?(?: (?:cua|voi))?|phien ban) (.+)$/u.exec(text);
  if (!match) return null;
  const names = match[1].replace(/ (?:the nao|ra sao)$/u,'').split(/, *(?:va )?| (?:va|cung|and) /u);
  return names.every(name => developmentTool.test(name)) ? [...new Set(names)] : null;
}

// Collapse only a complete, enumerated list of development tools. Unknown
// words stay in their clause for clarification.
function groupEnvironment(parts) {
  const result = [];
  for (let i = 0; i < parts.length; i++) {
    let part = parts[i].replace(/^(?:rồi|roi)\s+/iu,'');
    if (environmentNames(part)) {
      while (i + 1 < parts.length && environmentNames(part + ' va ' + parts[i + 1]))
        part += ' va ' + parts[++i];
    }
    result.push(part);
  }
  return result;
}

async function atom(raw, translate, localPath, previous) {
  const input = translate(raw);
  const text = normalizePcQuestion(input).replace(readPrefix, '').replace(/(?: (?:giup (?:toi|minh)|nhe|thoi))+$/u, '');
  const names = environmentNames(raw);
  if (names) return obligation('environment',{names});
  const metric = desktopMetric(text) ?? desktopMetric(text.replace(/ (?:vat ly|dang dung|dang chay|cua may)$/u, ''));
  if (metric) return obligation(metric);
  const disk = /^(?:(?:dung luong(?: trong)?|cho trong) (?:cua )?)?(?:o(?: dia)?|drive|volume) ([a-z]):?$/u.exec(text)
    ?? (/^[A-Z]$/u.test(raw) || /^[a-z]:$/u.test(text) || previous === 'volume' ? /^([a-z]):?$/u.exec(text) : null);
  if (disk) return obligation('volume', { drive: disk[1].toUpperCase() + ':' });
  if (/^(?:(?:phan mem|ung dung) da cai|installed (?:apps|software))$/u.test(text)) return obligation('apps');
  if (/^(?:ung dung|phan mem|chuong trinh) (?:tu )?khoi dong(?: cung windows)?$/u.test(text)) return obligation('startup');
  const takeFile = route => {
    if (!route?.path || !localPath(route.path)) return null;
    return obligation(route.intent === 'folder-usage' ? 'folder' : 'large-files',
      { folder: route.path, ...(route.alternate && { alternate: route.alternate }),
        ...(route.thresholdBytes !== undefined && { thresholdBytes: route.thresholdBytes }) });
  };
  const file = routeFileQuestion(input);
  if (file) return takeFile(file);
  const location = /(?:^|\s)("[^"]*"[.!?]?|[a-z]:[\\/].*)$/iu.exec(input);
  if (location) {
    const head = normalizePcQuestion(input.slice(0, location.index)).replace(readPrefix, '');
    if (/^(?:(?:dung luong|kich thuoc)(?: cua)? )?(?:thu muc|folder)$/u.test(head)) {
      const selected = folderSelection(location[1]);
      return selected && localPath(selected.folder) ? obligation('folder', selected) : null;
    }
  }
  const app = /^(?:ram|memory) (?:of|for) ([\w.-]+)$/u.exec(text);
  const route = await routeDesktopQuestion(app ? 'ram cua ' + app[1] : input, { file: null });
  return route.intent === 'process-memory' && route.status === 'ready' ? obligation('process-memory', { name: route.name }) : null;
}

export async function parseMeasurementClauses(question, { translate, localPath, excluded = [] }) {
  const { parts, alternative, ambiguousPath } = clauses(question);
  if (parts.length < 2 && !excluded.length) return null;
  const items = [], unknown = [];
  for (const part of groupEnvironment(parts)) {
    const item = await atom(part, translate, localPath, items.at(-1)?.tool);
    if (!item) unknown.push(part);
    else if (!excluded.some(other => other.id === item.id) && !items.some(other => other.id === item.id)) items.push(item);
  }
  const scoped = items.filter(o => o.parameters.drive || o.parameters.folder);
  if (!excluded.length && !alternative && !ambiguousPath && unknown.length === 1 && scoped.length === 1 && scoped[0].tool === 'volume') {
    const pending = routeFileQuestion(unknown[0]);
    const folder = scoped[0].parameters.drive + '\\';
    if (pending?.followUp?.wait === 'large-files' && Number.isSafeInteger(pending.followUp.thresholdBytes) && localPath(folder)) {
      items.push(obligation('large-files', { folder, thresholdBytes:pending.followUp.thresholdBytes }));
      unknown.length = 0;
    }
  }
  return { items, unknown, alternative, parts, ambiguousPath };
}

export async function exclusionTargets(question, options) {
  const { parts, alternative, ambiguousPath } = clauses(question);
  if (alternative || ambiguousPath) return [];
  const items = [];
  for (const part of parts) {
    const item = await atom(part.replace(/\s+(?:nữa|nua)$/iu, ''), options.translate, options.localPath, items.at(-1)?.tool);
    if (!item || !['cpu', 'ram', 'processes', 'volume'].includes(item.tool)) return [];
    if (!items.some(other => other.id === item.id)) items.push(item);
  }
  return items;
}
