import { exactKeys } from './tool-contract.mjs';
import { normalizePcQuestion, plainPcRequest } from './pc-intent.mjs';
import { explicitWindowsPath } from './desktop-path.mjs';
import { parseFileSize, routeFileQuestion } from './desktop-conversation.mjs';
import { sensitiveKnowledge } from './knowledge/sensitive.mjs';
import { validMeasurementObligations } from './desktop-obligations.mjs';

const ttl = 5 * 60_000;
const goalLimit = 100_000 * 1024 ** 3;
const repeatable = new Set(['cpu', 'ram', 'processes', 'health', 'startup', 'apps', 'volume', 'folder', 'large-files']);
const driveLetter = /^[A-Z]:$/u;
const validFolder = value => typeof value === 'string' && Buffer.byteLength(value) <= 512
  && !/[\p{Cc}\p{Cf}]/u.test(value) && explicitWindowsPath(value) && !sensitiveKnowledge(value);

export function validDesktopContext(value) {
  if (value?.version === 2) return exactKeys(value, ['version','expiresAt','source','scope'])
    && value.source === 'host-measurement' && Number.isSafeInteger(value.expiresAt) && value.expiresAt > 0
    && exactKeys(value.scope, ['obligations']) && validMeasurementObligations(value.scope.obligations)
    && Buffer.byteLength(JSON.stringify(value)) <= 2048;
  if (!exactKeys(value, ['version', 'expiresAt', 'scope']) || value.version !== 1
    || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= 0 || !value.scope) return false;
  const { targets, drive, folder, alternate, thresholdBytes, goalBytes } = value.scope;
  return exactKeys(value.scope, ['targets', ...['drive', 'folder', 'alternate', 'thresholdBytes', 'goalBytes']
    .filter(key => Object.hasOwn(value.scope, key))])
    && Array.isArray(targets) && targets.length > 0 && targets.length <= 6
    && new Set(targets).size === targets.length && targets.every(target => repeatable.has(target))
    && (!targets.includes('large-files') || targets.length === 1)
    && (drive === undefined ? !targets.includes('volume') : driveLetter.test(drive) && targets.includes('volume'))
    && (folder === undefined ? !targets.some(target => target === 'folder' || target === 'large-files')
      : validFolder(folder) && targets.some(target => target === 'folder' || target === 'large-files'))
    && (alternate === undefined || validFolder(alternate) && !!folder && folder.replace(/[.!?]$/u, '') === alternate)
    && (thresholdBytes === undefined || targets.length === 1 && targets[0] === 'large-files'
      && Number.isSafeInteger(thresholdBytes) && thresholdBytes >= 0 && thresholdBytes < Number.MAX_SAFE_INTEGER)
    && (goalBytes === undefined || targets.some(target => target === 'folder' || target === 'volume')
      && Number.isSafeInteger(goalBytes) && goalBytes > 0 && goalBytes <= goalLimit);
}

export function desktopContext(scope, now, expiresAt = now + ttl) {
  const value = { ...(scope.obligations ? {version: 2, source: 'host-measurement'} : {version: 1}), expiresAt, scope };
  if (validDesktopContext(value)) return value;
}

export function activeDesktopContext(context, now) {
  return validDesktopContext(context) && context.expiresAt > now && context.expiresAt <= now + ttl
    ? context.scope : null;
}

const metricNames = { cpu: 'cpu', 'bo xu ly': 'cpu', processor: 'cpu', ram: 'ram', 'bo nho vat ly': 'ram',
  'physical memory': 'ram', memory: 'ram', 'tien trinh': 'processes', processes: 'processes' };
export const desktopMetric = value => Object.hasOwn(metricNames, value) ? metricNames[value] : null;
export const expandHealth = targets => [...new Set(targets.flatMap(target =>
  target === 'health' ? ['cpu', 'ram', 'processes'] : [target]))];

export function contextChange(question) {
  const text = normalizePcQuestion(question);
  if (/^(?:huy|thoi|bo qua|khong can|cancel|never mind)$/u.test(text)) return { kind: 'cancel' };
  const repeat = plainPcRequest(text);
  if (/^(?:do lai(?: di)?|thu do lai|do lai nhu cu|measure again|repeat the measurement)$/u.test(repeat)) return { kind: 'repeat' };
  const selected = /^(?:do|kiem tra) lai (.+)$/u.exec(repeat)?.[1];
  const metrics = selected?.split(/ va /u).map(desktopMetric);
  if (metrics?.length <= 2 && metrics.every(metric => metric === 'ram' || metric === 'cpu'))
    return { kind:'repeat', metrics:[...new Set(metrics)] };
  if (/^(?:van thu muc (?:do|nay)|cung thu muc(?: do)?|same folder|use the same folder)$/u.test(text)) return { kind: 'folder' };
  const drive = /^(?:(?:con|the|con the|doi sang|chuyen sang|thu) (?:o(?: dia)? )?|(?:what about|switch to) (?:drive )?)([a-z]):?(?: thi sao)?$/u.exec(text);
  if (drive) return { kind: 'drive', drive: drive[1].toUpperCase() + ':' };
  if (/^chi (?:tim|loc|liet ke) /u.test(text)) {
    const file = routeFileQuestion(text.slice(4).replace(/ thoi$/u, ''));
    if (file?.followUp?.wait === 'large-files') return { kind:'narrow-files', thresholdBytes:file.followUp.thresholdBytes };
  }
  const size = /^(?:doi nguong (?:thanh|sang|len)|(?:set|change) (?:the )?threshold to) (.+)$/u.exec(text);
  if (size) {
    const selected = parseFileSize(size[1]);
    return { kind: 'threshold', ...(selected?.rest === '' && { thresholdBytes: selected.thresholdBytes }) };
  }
  const only = /^(?:(?:chi|only) (?:(?:kiem tra|xem|do|check|measure) )?)(.+?)(?: thoi)?$/u.exec(text);
  if (only && desktopMetric(only[1])) return { kind: 'only', metric: desktopMetric(only[1]) };
  const exclude = /^(?:(?:khong can|bo) (?:(?:kiem tra|do|xem) )?|(?:skip|exclude) )(.+?)(?: nua)?$/u.exec(text);
  if (exclude && desktopMetric(exclude[1])) return { kind: 'exclude', metric: desktopMetric(exclude[1]) };
}
