import { looksSensitive } from './github-agent.mjs';
import { reviewSignals } from './review-signals.mjs';

const topic = {
  purpose: /^(?:about(?: the project)?|overview|introduction|what is .+|giới thiệu|tổng quan)$/iu,
  install: /^(?:install(?:ation)?(?: guide| and usage)?|setup(?: guide)?|cài đặt(?: và chạy)?)$/iu,
  run: /^(?:usage|examples?|getting started|quick ?start|(?:how to )?run(?:ning)?|sử dụng|chạy)$/iu,
  requirements: /^(?:(?:system|hardware|software|runtime) )?(?:requirements|prerequisites)$|^(?:compatibility|supported platforms?|yêu cầu(?: hệ thống| phần cứng)?)$/iu,
  license: /^(?:licen[cs]e|giấy phép)$/iu
};
const nodePackage = '(?:@[\\w.-]+/)?[A-Za-z0-9_][\\w.-]*(?:@[\\d][\\w.-]*)?';
const pipPackage = '[A-Za-z0-9_][\\w.-]*(?:==\\d[\\w.-]*)?';
const commands = [
  ['install', new RegExp('^(?:(?:npm (?:install|i)|pnpm (?:install|add)|yarn (?:install|add)|bun (?:install|add))(?: ' + nodePackage + '){0,6}|npm ci)$')],
  ['install', new RegExp('^(?:(?:python(?:3)?|py) -m )?pip(?:3)? install (?:-r requirements\\.txt|-e \\.|\\.|' + pipPackage + '(?: ' + pipPackage + '){0,5})$')],
  ['run', /^(?:(?:npm|pnpm|yarn|bun) (?:run [\w:-]+|start|test)|node [\w.-]+\.(?:js|cjs|mjs)|(?:python(?:3)?|py) (?:-m [A-Za-z_][\w.]*|[\w.-]+\.py))$/]
];
const injectionOrSecret = /-----\s*BEGIN .{0,40}PRIVATE KEY|(?:\.env\b|(?:https?|ssh):\/\/[^\s/@]+:[^\s/@]+@)|\b(?:bearer\s+[A-Za-z0-9._-]{8,}|(?:key|secret|token|password)\s*=\s*\S+)/i;
const controls = /[\p{Cc}\p{Cf}]/u;
const prefix = /^(?:[-*+>]\s+|\d+\.\s+)/;
const prose = line => line.length <= 320 && !controls.test(line) && !looksSensitive(line)
  && !/https?:\/\/|[<>\x60]|^\[|[A-Z]:[\\/]|(?:^|\s)\/(?:home|users|etc|mnt)\//i.test(line)
  && !injectionOrSecret.test(line);
const runtime = /^(?:requires\s+)?(Node(?:\.js)?|Python)(?:\s+version)?\s+([<>~=!^*.\d,xX| -]+?)(?:\+| or (?:later|newer))?\.?$/i;
const explicitRequirement = /^(?:requires (?:windows|linux|macos)|(?:windows|linux|macos) (?:only|is not supported)|(?:at least|minimum(?: of)?) \d{1,5} GiB (?:of )?RAM)\b/i;

function runtimeClaim(line, source) {
  const match = runtime.exec(line);
  if (!match || !/\d/.test(match[2])) return undefined;
  const range = /(?:\+| or (?:later|newer))\.?$/i.test(line) ? '>=' + match[2].trim() : match[2].trim().replace(/\.$/, '');
  return { name: /^node/i.test(match[1]) ? 'Node.js' : 'Python', range, source };
}

export function licenseValue(line) {
  const value = /^\[([A-Za-z0-9.+-]+)\]\((?:\.\/)?licen[cs]e(?:\.md|\.txt)?\)$/i.exec(line)?.[1] ?? line;
  if (/^(?:UNLICENSED|MIT|ISC|0BSD|BSD-[23]-Clause|Apache-2\.0|MPL-2\.0|(?:A?GPL|LGPL)-[123]\.\d(?:-(?:only|or-later))?|Unlicense|CC0-1\.0)$/i.test(value)) {
    return value;
  }
}

export function identifyLicense(text) {
  const flat = text.replace(/\s+/gu, ' ');
  if (/permission is hereby granted, free of charge, to any person obtaining a copy/i.test(flat)
    && /the software is provided ["“']as is/i.test(flat)) return 'MIT';
  if (/Apache License Version 2\.0/i.test(flat)) return 'Apache-2.0';
  if (/redistribution and use in source and binary forms/i.test(flat) && /neither the name/i.test(flat)) return 'BSD-3-Clause';
  if (/permission to use, copy, modify, and\/or distribute this software/i.test(flat)) return 'ISC';
  return undefined;
}

export function extractReadme(text, file) {
  const result = { purpose: null, requirements: [], runtimes: [], guidance: [], licenses: [], risks: [], limited: false };
  let section = 'intro';
  let fence;
  let seenTitle = false;
  let inComment = false;
  const privateMaterial = /-----\s*BEGIN .{0,40}PRIVATE KEY/i.test(text);
  const add = (items, value, max) => {
    if (items.length < max) items.push(value);
    else result.limited = true;
  };
  for (const [index, raw] of text.split(/\r?\n/u).entries()) {
    if (raw.length > 1024) {
      result.limited = true;
      continue;
    }
    const line = raw.trim();
    if (!line) continue;
    const source = { path: file, line: index + 1 };
    if (inComment || line.includes('<!--')) {
      inComment = !line.includes('-->');
      continue;
    }
    const quoteMarker = /^(\x60{3,}|~{3,})/.exec(line)?.[1];
    if (quoteMarker) {
      if (!fence) fence = quoteMarker;
      else if (quoteMarker[0] === fence[0] && quoteMarker.length >= fence.length && line === quoteMarker) fence = undefined;
      continue;
    }
    if (injectionOrSecret.test(line) || looksSensitive(line) || controls.test(line)) {
      add(result.risks, { code: 'sensitive-text-withheld', source }, 36);
      continue;
    }
    const signals = reviewSignals(line);
    if ((section === 'install' || section === 'run')
      && /^(?:[$>]\s+)?(?:npm|pnpm|yarn|bun|node|python3?|pip3?|py)\b.*(?:&&|\|\||;)\s/u.test(line)) {
      if (!signals.includes('shell-command')) signals.push('shell-command');
    }
    for (const code of signals) add(result.risks, { code, source }, 36);
    if (signals.length) continue;
    const heading = !fence && /^(#{1,6})\s+(.+?)\s*#*$/u.exec(line);
    if (heading) {
      const category = Object.keys(topic).find(key => topic[key].test(heading[2]));
      section = category ?? (!seenTitle && heading[1] === '#' && section === 'intro' ? 'intro' : 'other');
      seenTitle = true;
      continue;
    }
    const clean = line.replace(prefix, '').replace(/^(?:[$>]\s+)?\x60?(.+?)\x60?$/, '$1').trim();
    if (!clean) continue;
    if (section === 'install' || section === 'run') {
      const command = clean.length <= 160 && commands.find(([, pattern]) => pattern.test(clean));
      if (command) add(result.guidance, { kind: command[0], quote: clean, source, trust: 'untrusted' }, 12);
    }
    if (fence) continue;
    if (section === 'license') {
      const value = licenseValue(clean);
      if (value) add(result.licenses, { status: 'declared', value, source }, 4);
      continue;
    }
    const plain = clean.replace(/\*\*/gu, '');
    const runtime = section === 'requirements' || /^requires\s/i.test(plain) ? runtimeClaim(plain, source) : undefined;
    if (runtime && plain.length <= 320) {
      add(result.runtimes, runtime, 8);
      continue;
    }
    if (!prose(clean)) continue;
    if (section === 'requirements' || explicitRequirement.test(plain)) {
      add(result.requirements, { quote: clean, source }, 12);
      continue;
    }
    if ((section === 'intro' || section === 'purpose') && !result.purpose
      && /^[\p{L}\p{N}].*(?:\s+\S+){2}/u.test(clean)
      && !/^(?:usage|requirements|license|installation|prerequisites|welcome to|for (?:installation|usage)|see (?:the|also))\b/i.test(clean)
      && !commands.some(([, pattern]) => pattern.test(clean))) {
      result.purpose = { quote: clean, source };
    }
  }
  if (privateMaterial) {
    return { ...result, purpose: null, requirements: [], runtimes: [], guidance: [], licenses: [], limited: true };
  }
  return result;
}
