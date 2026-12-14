export const defaultOllamaModel = 'qwen3:4b-instruct';
export const localOllamaModels = Object.freeze([
  defaultOllamaModel, 'qwen3.5:4b-q4_K_M', 'qwen3:1.7b-q4_K_M'
]);

export const desktopOllama = Object.freeze({
  context:2048, keepAlive:'1m',
  intentTimeoutMs:12_000, reasoningTimeoutMs:15_000, knowledgeTimeoutMs:45_000,
  responseBufferMs:2_000, reasoningMinimumMs:20_000
});
export const intentMinimumMs = desktopOllama.intentTimeoutMs + desktopOllama.responseBufferMs;
export const knowledgeMinimumMs = desktopOllama.knowledgeTimeoutMs + desktopOllama.responseBufferMs;

export function modelNotice(code) {
  switch (code) {
    case 'ollama-deadline': return 'Thời gian còn lại không đủ để gọi Ollama.';
    case 'ollama-ram': return 'Đã dừng sử dụng Ollama cho lượt này vì RAM khả dụng thấp.';
    case 'ollama-metadata': return 'Chưa xác định được tài nguyên của model qua Ollama.';
    case 'ollama-busy': return 'Đang có lượt Ollama khác trong tiến trình này.';
    case 'ollama-timeout': return 'Ollama quá thời hạn phản hồi.';
    case 'ollama-admission': return 'Phiên hoặc ngân sách hiện tại chưa cho phép gọi Ollama.';
    case 'ollama-cancelled': return 'Đã hủy yêu cầu Ollama.';
    default: return 'Model Ollama hiện không khả dụng.';
  }
}

// Only the trusted host's environment or explicit adapter options can select a profile.
export function resolveOllamaModel(value = process.env.PERSONAL_AGENT_OLLAMA_MODEL ?? defaultOllamaModel) {
  if (typeof value === 'string') {
    const match = localOllamaModels.find(name => name.toLowerCase() === value.toLowerCase());
    if (match) return match;
  }
  throw new TypeError('Model Ollama nằm ngoài danh sách local của Agent.');
}

export function sameOllamaModel(observed, selected) {
  return typeof observed === 'string' && observed.toLowerCase() === selected.toLowerCase();
}
