/**
 * lib/ai-provider.ts
 *
 * Student-selected AI provider for the teaching assistant.
 *
 * Rule: all AI use goes either to the student's local Ollama, or to
 * OpenRouter with a key the student supplies.  There is no server-held
 * key and no server-side AI route.
 *
 *  - Settings (including the OpenRouter key) live in sessionStorage, so
 *    they are cleared when the browser tab closes.  Every storage access
 *    is wrapped in try/catch; when storage is unavailable an in-memory
 *    copy is used instead.
 *  - The OpenRouter key is sent only to https://openrouter.ai.
 *  - `complete()` never throws: failures come back as a plain-language
 *    message string the assistant panel can show to the student.
 */

export type AiProvider = 'ollama' | 'openrouter' | 'none';

export interface AiSettings {
  provider: AiProvider;
  ollamaUrl: string;
  ollamaModel: string;
  openrouterModel: string;
  openrouterKey: string;
}

export const DEFAULT_OLLAMA_URL = 'http://localhost:11434';
export const DEFAULT_OLLAMA_MODEL = 'qwen3-coder-next:q4_K_M';
export const DEFAULT_OPENROUTER_MODEL = 'anthropic/claude-haiku-5.5';
export const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
export const OPENROUTER_TITLE = 'Browser Linux AI Lab';

export const DEFAULT_SETTINGS: AiSettings = {
  provider: 'none',
  ollamaUrl: DEFAULT_OLLAMA_URL,
  ollamaModel: DEFAULT_OLLAMA_MODEL,
  openrouterModel: DEFAULT_OPENROUTER_MODEL,
  openrouterKey: '',
};

export const SETTINGS_STORAGE_KEY = 'browser-linux-ai-lab.ai-settings';

/** Result of a completion: either the model's raw text, or a message for the student. */
export type CompletionResult =
  | { ok: true; text: string }
  | { ok: false; message: string };

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/* ----------------------------------------------------------------
   Settings persistence (sessionStorage, never throws)
   ---------------------------------------------------------------- */

let memorySettings: AiSettings = { ...DEFAULT_SETTINGS };

function isProvider(value: unknown): value is AiProvider {
  return value === 'ollama' || value === 'openrouter' || value === 'none';
}

/** Merges an untrusted object onto the defaults, keeping only valid string fields. */
export function normaliseSettings(raw: unknown): AiSettings {
  const result: AiSettings = { ...DEFAULT_SETTINGS };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return result;
  const r = raw as Record<string, unknown>;
  if (isProvider(r.provider)) result.provider = r.provider;
  if (typeof r.ollamaUrl === 'string') result.ollamaUrl = r.ollamaUrl;
  if (typeof r.ollamaModel === 'string') result.ollamaModel = r.ollamaModel;
  if (typeof r.openrouterModel === 'string') result.openrouterModel = r.openrouterModel;
  if (typeof r.openrouterKey === 'string') result.openrouterKey = r.openrouterKey;
  return result;
}

function getSessionStorage(): Storage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.sessionStorage ?? null;
  } catch {
    return null;
  }
}

/** Loads settings from sessionStorage, falling back to the in-memory copy. */
export function loadSettings(): AiSettings {
  try {
    const storage = getSessionStorage();
    const stored = storage?.getItem(SETTINGS_STORAGE_KEY);
    if (stored) {
      memorySettings = normaliseSettings(JSON.parse(stored));
    }
  } catch {
    // Storage blocked or corrupt — keep the in-memory copy.
  }
  return { ...memorySettings };
}

/** Saves settings to memory and (best effort) sessionStorage. Never throws. */
export function saveSettings(settings: AiSettings): void {
  memorySettings = normaliseSettings(settings);
  try {
    getSessionStorage()?.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(memorySettings));
  } catch {
    // Storage blocked or full — the in-memory copy still works for this page.
  }
}

/** Removes stored settings (including the key). Never throws. */
export function clearSettings(): void {
  memorySettings = { ...DEFAULT_SETTINGS };
  try {
    getSessionStorage()?.removeItem(SETTINGS_STORAGE_KEY);
  } catch {
    // ignore
  }
}

/* ----------------------------------------------------------------
   Validation helpers
   ---------------------------------------------------------------- */

/** Returns an error message if the model name is not allowed, otherwise null. */
export function validateModel(model: string): string | null {
  const trimmed = model.trim();
  if (!trimmed) {
    return 'Please enter a model name in AI settings.';
  }
  if (trimmed.toLowerCase() === 'openrouter/auto') {
    return (
      'The "openrouter/auto" model is not allowed because it picks a model for you. ' +
      'Please enter a specific model name in AI settings.'
    );
  }
  return null;
}

function currentOrigin(): string {
  try {
    if (typeof location !== 'undefined' && location.origin) return location.origin;
  } catch {
    // ignore
  }
  return 'http://localhost:3100';
}

export function ollamaNetworkErrorMessage(ollamaUrl: string, origin = currentOrigin()): string {
  return (
    `Could not reach Ollama at ${ollamaUrl}. Check that the Ollama app is running and ` +
    'that it allows requests from this page. On a Mac, run this in Terminal:\n\n' +
    `launchctl setenv OLLAMA_ORIGINS "${origin}"\n\n` +
    'then quit and restart the Ollama app. Chrome may also show a one-time prompt ' +
    'asking to let this site access devices on your local network — click Allow.'
  );
}

/* ----------------------------------------------------------------
   complete()
   ---------------------------------------------------------------- */

/**
 * Sends a system + user message to the provider chosen in `settings`.
 * Never throws.
 */
export async function complete(
  system: string,
  user: string,
  settings: AiSettings,
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
): Promise<CompletionResult> {
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];

  if (settings.provider === 'ollama') {
    return completeWithOllama(messages, settings, fetchImpl);
  }
  if (settings.provider === 'openrouter') {
    return completeWithOpenRouter(messages, settings, fetchImpl);
  }
  return {
    ok: false,
    message:
      'AI help is off. To turn it on, open "AI settings" in the AI Assistant panel and ' +
      'choose "Ollama on my computer" or "OpenRouter with my key".',
  };
}

type ChatMessage = { role: string; content: string };

async function completeWithOllama(
  messages: ChatMessage[],
  settings: AiSettings,
  fetchImpl: FetchLike,
): Promise<CompletionResult> {
  const modelError = validateModel(settings.ollamaModel);
  if (modelError) return { ok: false, message: modelError };

  const baseUrl = (settings.ollamaUrl.trim() || DEFAULT_OLLAMA_URL).replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(baseUrl)) {
    return {
      ok: false,
      message: `The Ollama URL must start with http:// or https:// (for example ${DEFAULT_OLLAMA_URL}).`,
    };
  }

  let res: Response;
  try {
    res = await fetchImpl(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: settings.ollamaModel.trim(),
        messages,
        stream: false,
        format: 'json',
      }),
    });
  } catch (err) {
    if (err instanceof TypeError) {
      return { ok: false, message: ollamaNetworkErrorMessage(baseUrl) };
    }
    return { ok: false, message: 'Something went wrong while contacting Ollama. Please try again.' };
  }

  if (!res.ok) {
    if (res.status === 404) {
      return {
        ok: false,
        message:
          `Ollama could not find the model "${settings.ollamaModel.trim()}". ` +
          `Download it first with: ollama pull ${settings.ollamaModel.trim()}`,
      };
    }
    if (res.status === 403) {
      return { ok: false, message: ollamaNetworkErrorMessage(baseUrl) };
    }
    return { ok: false, message: `Ollama returned an error (HTTP ${res.status}). Please try again.` };
  }

  try {
    const body = (await res.json()) as { message?: { content?: unknown } };
    const content = body?.message?.content;
    if (typeof content !== 'string') {
      return { ok: false, message: 'Ollama sent back a response the lab could not read.' };
    }
    return { ok: true, text: content };
  } catch {
    return { ok: false, message: 'Ollama sent back a response the lab could not read.' };
  }
}

async function completeWithOpenRouter(
  messages: ChatMessage[],
  settings: AiSettings,
  fetchImpl: FetchLike,
): Promise<CompletionResult> {
  const modelError = validateModel(settings.openrouterModel);
  if (modelError) return { ok: false, message: modelError };

  const key = settings.openrouterKey.trim();
  if (!key) {
    return {
      ok: false,
      message: 'Please paste your OpenRouter API key into "AI settings" in the AI Assistant panel.',
    };
  }

  let res: Response;
  try {
    // The key is sent only to openrouter.ai — this URL is a constant.
    res = await fetchImpl(OPENROUTER_CHAT_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
        'HTTP-Referer': currentOrigin(),
        'X-Title': OPENROUTER_TITLE,
      },
      body: JSON.stringify({
        model: settings.openrouterModel.trim(),
        messages,
        response_format: { type: 'json_object' },
      }),
    });
  } catch {
    return {
      ok: false,
      message:
        'Could not reach OpenRouter. Check your internet connection and try again.',
    };
  }

  if (!res.ok) {
    return { ok: false, message: openRouterStatusMessage(res.status, settings.openrouterModel.trim()) };
  }

  try {
    const body = (await res.json()) as {
      choices?: Array<{ message?: { content?: unknown } }>;
    };
    const content = body?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') {
      return { ok: false, message: 'OpenRouter sent back a response the lab could not read.' };
    }
    return { ok: true, text: content };
  } catch {
    return { ok: false, message: 'OpenRouter sent back a response the lab could not read.' };
  }
}

export function openRouterStatusMessage(status: number, model: string): string {
  switch (status) {
    case 401:
      return 'OpenRouter did not accept your API key. Check that you copied the whole key into AI settings, or create a new key at openrouter.ai.';
    case 402:
      return 'Your OpenRouter account is out of credits. Add credits at openrouter.ai, or switch to "Ollama on my computer".';
    case 429:
      return 'OpenRouter is rate-limiting requests right now. Wait a minute and try again.';
    case 404:
      return `OpenRouter could not find the model "${model}". Check the model name in AI settings.`;
    default:
      return `OpenRouter returned an error (HTTP ${status}). Please try again.`;
  }
}
