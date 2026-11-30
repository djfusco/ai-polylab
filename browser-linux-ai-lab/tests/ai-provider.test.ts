import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import {
  complete,
  loadSettings,
  saveSettings,
  clearSettings,
  validateModel,
  DEFAULT_SETTINGS,
  OPENROUTER_CHAT_URL,
  SETTINGS_STORAGE_KEY,
  type AiSettings,
} from '../lib/ai-provider';
import { askAssistant, requestAssistant } from '../lib/assistant-client';
import { parseAssistantResponse } from '../lib/assistant-prompt';
import type { AssistantRequest } from '../lib/v86-types';

// No real network or model calls: every test passes a fake fetch.

type Call = { url: string; init: RequestInit };

function fakeFetch(response: { status?: number; body?: unknown } | Error) {
  const calls: Call[] = [];
  const impl = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init: init ?? {} });
    if (response instanceof Error) throw response;
    const status = response.status ?? 200;
    return new Response(JSON.stringify(response.body ?? {}), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  return { impl, calls };
}

const ollama: AiSettings = { ...DEFAULT_SETTINGS, provider: 'ollama' };
const openrouter: AiSettings = {
  ...DEFAULT_SETTINGS,
  provider: 'openrouter',
  openrouterKey: 'test-key-not-real',
};

beforeEach(() => {
  clearSettings();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('defaults', () => {
  it('starts with AI off and the expected default models', () => {
    expect(DEFAULT_SETTINGS).toEqual({
      provider: 'none',
      ollamaUrl: 'http://localhost:11434',
      ollamaModel: 'qwen3-coder-next:q4_K_M',
      openrouterModel: 'anthropic/claude-haiku-5.5',
      openrouterKey: '',
    });
  });
});

describe('Ollama', () => {
  it('sends the expected request shape and returns message.content', async () => {
    const { impl, calls } = fakeFetch({ body: { message: { content: '{"message":"hi"}' } } });
    const result = await complete('SYS', 'USER', ollama, impl);

    expect(result).toEqual({ ok: true, text: '{"message":"hi"}' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://localhost:11434/api/chat');
    expect(calls[0].init.method).toBe('POST');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      model: 'qwen3-coder-next:q4_K_M',
      messages: [
        { role: 'system', content: 'SYS' },
        { role: 'user', content: 'USER' },
      ],
      stream: false,
      format: 'json',
    });
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
  });

  it('strips a trailing slash from the Ollama URL', async () => {
    const { impl, calls } = fakeFetch({ body: { message: { content: 'x' } } });
    await complete('S', 'U', { ...ollama, ollamaUrl: 'http://127.0.0.1:11434/' }, impl);
    expect(calls[0].url).toBe('http://127.0.0.1:11434/api/chat');
  });

  it('explains OLLAMA_ORIGINS and the Chrome prompt on a network error', async () => {
    const { impl } = fakeFetch(new TypeError('Failed to fetch'));
    const result = await complete('S', 'U', ollama, impl);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain(`launchctl setenv OLLAMA_ORIGINS "${location.origin}"`);
    expect(result.message).toMatch(/restart the Ollama app/i);
    expect(result.message).toMatch(/Chrome/);
    expect(result.message).toMatch(/Allow/);
  });
});

describe('OpenRouter', () => {
  it('sends the expected request shape and headers', async () => {
    const { impl, calls } = fakeFetch({
      body: { choices: [{ message: { content: '{"message":"ok"}' } }] },
    });
    const result = await complete('SYS', 'USER', openrouter, impl);

    expect(result).toEqual({ ok: true, text: '{"message":"ok"}' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(calls[0].url).toBe(OPENROUTER_CHAT_URL);
    expect(calls[0].init.method).toBe('POST');

    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer test-key-not-real');
    expect(headers['HTTP-Referer']).toBe(location.origin);
    expect(headers['X-Title']).toBe('Browser Linux AI Lab');

    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      model: 'anthropic/claude-haiku-5.5',
      messages: [
        { role: 'system', content: 'SYS' },
        { role: 'user', content: 'USER' },
      ],
      response_format: { type: 'json_object' },
    });
  });

  it('maps 401 to a plain-language key message', async () => {
    const { impl } = fakeFetch({ status: 401, body: { error: { message: 'No auth' } } });
    const result = await complete('S', 'U', openrouter, impl);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toMatch(/did not accept your API key/);
  });

  it('maps 402, 429 and 404 to plain-language messages', async () => {
    for (const [status, pattern] of [
      [402, /out of credits/],
      [429, /rate-limiting/],
      [404, /could not find the model/],
    ] as const) {
      const { impl } = fakeFetch({ status });
      const result = await complete('S', 'U', openrouter, impl);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).toMatch(pattern);
    }
  });

  it('does not call the network without a key', async () => {
    const { impl } = fakeFetch({ body: {} });
    const result = await complete('S', 'U', { ...openrouter, openrouterKey: '  ' }, impl);
    expect(result.ok).toBe(false);
    expect(impl).not.toHaveBeenCalled();
  });
});

describe('model validation', () => {
  it('rejects an empty model', async () => {
    expect(validateModel('')).not.toBeNull();
    expect(validateModel('   ')).not.toBeNull();

    const { impl } = fakeFetch({ body: {} });
    const r1 = await complete('S', 'U', { ...ollama, ollamaModel: '' }, impl);
    const r2 = await complete('S', 'U', { ...openrouter, openrouterModel: ' ' }, impl);
    expect(r1.ok).toBe(false);
    expect(r2.ok).toBe(false);
    expect(impl).not.toHaveBeenCalled();
  });

  it('rejects openrouter/auto', async () => {
    expect(validateModel('openrouter/auto')).not.toBeNull();
    expect(validateModel('OpenRouter/Auto')).not.toBeNull();

    const { impl } = fakeFetch({ body: {} });
    const result = await complete('S', 'U', { ...openrouter, openrouterModel: 'openrouter/auto' }, impl);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/openrouter\/auto/);
    expect(impl).not.toHaveBeenCalled();
  });

  it('accepts a specific model', () => {
    expect(validateModel('anthropic/claude-haiku-5.5')).toBeNull();
  });
});

describe("provider 'none'", () => {
  it('explains that AI help is off and makes no request', async () => {
    const { impl } = fakeFetch({ body: {} });
    const result = await complete('S', 'U', DEFAULT_SETTINGS, impl);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toMatch(/AI help is off/);
      expect(result.message).toMatch(/AI settings/);
    }
    expect(impl).not.toHaveBeenCalled();
  });
});

describe('settings persistence (sessionStorage)', () => {
  it('round-trips settings through sessionStorage', () => {
    saveSettings(openrouter);
    expect(JSON.parse(sessionStorage.getItem(SETTINGS_STORAGE_KEY) ?? '{}').provider).toBe('openrouter');
    expect(loadSettings()).toEqual(openrouter);
    expect(localStorage.getItem(SETTINGS_STORAGE_KEY)).toBeNull();
  });

  it('does not throw when sessionStorage throws, and keeps an in-memory copy', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });

    expect(() => saveSettings(ollama)).not.toThrow();
    expect(() => loadSettings()).not.toThrow();
    expect(loadSettings().provider).toBe('ollama');
    expect(() => clearSettings()).not.toThrow();
  });

  it('does not throw on corrupt stored JSON', () => {
    sessionStorage.setItem(SETTINGS_STORAGE_KEY, '{not json');
    expect(() => loadSettings()).not.toThrow();
    expect(loadSettings().provider).toBe('none');
  });
});

describe('assistant client', () => {
  const request: AssistantRequest = {
    mode: 'hint',
    hintLevel: 'nudge',
    recentTranscript: '\x1b[31mgzip: not in gzip format\x1b[0m',
    recentCommands: [{ command: 'file /root/lab/dispatch.bin', timestamp: '2026-01-01T00:00:00Z' }],
  };

  it('builds the prompt client-side and parses the JSON reply', async () => {
    const { impl, calls } = fakeFetch({
      body: { message: { content: '{"message":"Look at the file type.","confidence":"bogus"}' } },
    });
    const response = await requestAssistant(request, ollama, impl);
    expect(response.message).toBe('Look at the file type.');
    expect(response.confidence).toBeUndefined();

    const body = JSON.parse(String(calls[0].init.body));
    expect(body.messages[1].content).toContain('MODE: HINT');
    expect(body.messages[1].content).toContain('$ file /root/lab/dispatch.bin');
    expect(body.messages[1].content).not.toContain('\x1b');
  });

  it('never throws on an invalid request', async () => {
    const { impl } = fakeFetch({ body: {} });
    const response = await requestAssistant(
      { ...request, mode: 'bogus' } as unknown as AssistantRequest,
      ollama,
      impl,
    );
    expect(typeof response.message).toBe('string');
    expect(impl).not.toHaveBeenCalled();
  });

  it('askAssistant never throws when fetch rejects', async () => {
    const { impl } = fakeFetch(new Error('boom'));
    const response = await askAssistant(request, openrouter, impl);
    expect(typeof response.message).toBe('string');
  });
});

describe('parseAssistantResponse', () => {
  it('wraps non-JSON text as a message', () => {
    expect(parseAssistantResponse('plain text')).toEqual({ message: 'plain text' });
  });

  it('fills in an empty message and drops malformed fields', () => {
    const parsed = parseAssistantResponse('{"message":"","observations":"x","suggestedCommands":3}');
    expect(parsed.message).toMatch(/did not provide a response/);
    expect(parsed.observations).toBeUndefined();
    expect(parsed.suggestedCommands).toBeUndefined();
  });
});
