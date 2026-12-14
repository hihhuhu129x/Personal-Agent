export const unquote = text => text.trim().replace(/^"(.*)"$/u, '$1');

export function explicitWindowsPath(text) {
  return /^[a-z]:[\\/][^:*?"<>|]*$/iu.test(text)
    && !text.split(/[\\/]/u).some(part => part === '.' || part === '..');
}

// A quoted name is literal. For an unquoted sentence, retry a punctuation-free
// spelling only when the original directory could not be found.
export function folderSelection(text) {
  const quoted = /^"([^"]+)"[.!?]?$/u.exec(text.trim());
  const value = quoted ? quoted[1] : text.trim();
  const alternate = quoted || /[\\/][.!?]$/u.test(value) ? '' : value.replace(/[.!?]$/u, '');
  if (explicitWindowsPath(value)) return { folder: value,
    ...(alternate && alternate !== value && explicitWindowsPath(alternate) && { alternate }) };
  if (alternate && explicitWindowsPath(alternate)) return { folder: alternate };
  return null;
}
