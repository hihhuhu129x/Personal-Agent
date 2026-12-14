// Deliberately faulty baseline. Inputs are arrays, a nonnegative offset and a positive size.
export function page(items, offset, size) {
  const end = offset + size;
  return {
    items: items.slice(offset, end),
    next: end <= items.length ? end : null
  };
}
