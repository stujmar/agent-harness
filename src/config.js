// Where the local Ollama server lives and which model to ask.
export const OLLAMA_URL = 'http://localhost:11434';
export const MODEL = 'qwen3:14b';

// Attached files larger than this are rejected.
export const MAX_FILE_BYTES = 100 * 1024;

// Set to your num_ctx to show "Of window" as a percentage in the stats panel.
export const CONTEXT_WINDOW = null;
