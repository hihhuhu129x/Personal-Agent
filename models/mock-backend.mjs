// Deterministic backend for the inspect task. It only consumes structured observations.
export function createMockBackend() {
  return {
    async next({ observations, tools }, { signal }) {
      signal.throwIfAborted();
      const pending = tools.find(({ name }) => !observations.some(observation => observation.tool === name));
      if (pending) return { type: 'tool', name: pending.name, args: {} };
      const analysis = observations.find(observation => observation.tool === 'analyze')?.data;
      const map = observations.find(observation => observation.tool === 'map')?.data;
      const answer = [];
      if (analysis) {
        if (analysis.languages) {
          const languages = analysis.languages.map(({ name, files }) => name + ' (' + files + ')').join(', ');
          answer.push('Languages: ' + (languages || 'none detected') + '.');
        }
        answer.push('Manifest: ' + analysis.manifest + '.');
        const runtime = analysis.runtime;
        answer.push('Declared module type: ' + (runtime?.moduleType ?? 'unknown') + '.',
          'Declared Node.js range: ' + (runtime?.nodeEngine ?? 'unknown') + '.');
      }
      if (map) {
        const entry = map.files.find(file => file.role === 'entrypoint')?.path;
        answer.push('Map: ' + map.files.length + ' paths and ' + map.imports.length + ' internal imports.',
          entry ? 'Entrypoint: ' + entry + '.' : 'No entrypoint in the map.');
      }
      return { type: 'final', text: answer.join(' ') };
    }
  };
}
