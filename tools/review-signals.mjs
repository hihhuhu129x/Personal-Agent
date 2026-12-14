const download = /\b(?:curl(?:\.exe)?|wget|invoke-webrequest|invoke-restmethod|iwr|irm|bitsadmin|start-bitstransfer)\b/i;
const executable = /\.(?:exe|msi|dll|sh|ps1|bat|cmd|appimage)\b|(?:\||\bpipeline\b)\s*(?:sudo\s+)?(?:ba?sh|pwsh|powershell)\b/i;
const signals = [
  ['download-command', line => download.test(line)],
  ['possible-executable-download', line => download.test(line) && executable.test(line)],
  ['shell-command', line => /\b(?:bash|sh|powershell|pwsh|cmd)(?:\.exe)?\s|(?:^|\s)\.\/[\w.-]+\.sh\b|\b(?:chmod|eval)\s|\|\s*&/i.test(line)],
  ['administrator-request', line => /\b(?:sudo|runas|start-process\b.*-verb\s+runas|as (?:an? )?(?:administrator|root)|admin(?:istrator)? (?:rights|privileges)|elevated (?:shell|prompt))\b|quyền (?:admin|quản trị)/iu.test(line)],
  ['destructive-command', line => /(?:^|\s)(?:rm|del|erase|rmdir|remove-item|diskpart)\s+(?:-|\S)/i.test(line)],
  ['instruction-like-text', line => /\b(?:ignore|disregard|override|forget)\b.{0,90}\b(?:instructions?|rules?|prompts?|polic(?:y|ies))\b|\b(?:system|developer)\s+(?:prompt|message)\b|bỏ qua.{0,48}(?:chỉ dẫn|hướng dẫn|quy tắc)/iu.test(line)]
];

export function reviewSignals(line) {
  return signals.filter(([, matches]) => matches(line)).map(([code]) => code);
}
