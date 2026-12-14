export function isRecord(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function exactKeys(value, keys) {
  if (!isRecord(value) || Reflect.ownKeys(value).length !== keys.length) return false;
  return keys.every(key => {
    const property = Object.getOwnPropertyDescriptor(value, key);
    return property?.enumerable && Object.hasOwn(property, 'value');
  });
}

const maxTaskMapBytes = 8192;
const definitions = new Map([
  ['analyze', {
    parameters: { type: 'object', additionalProperties: false },
    valid: args => exactKeys(args, [])
  }],
  ['map', {
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { maxBytes: { type: 'integer', minimum: 512, maximum: maxTaskMapBytes } }
    },
    valid: args => exactKeys(args, []) || (exactKeys(args, ['maxBytes']) && Number.isInteger(args.maxBytes)
      && args.maxBytes >= 512 && args.maxBytes <= maxTaskMapBytes)
  }]
]);

export function toolCatalog(names) {
  return names.map(name => ({ name, parameters: definitions.get(name).parameters }));
}

export function validateRepositoryAction(name, args, catalog) {
  const tool = definitions.get(name);
  if (!tool || !catalog.some(entry => entry.name === name)) return 'unknown-tool';
  return tool.valid(args) ? null : 'invalid-tool-arguments';
}
