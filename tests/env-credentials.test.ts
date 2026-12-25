import { afterEach, describe, expect, it, vi } from 'vitest';
import { isTruthyEnv, resolveServerDefaultCredentials } from '@/lib/env';
import { usesServerDefaultForRunRequest } from '@/lib/server-runner';
import { DEFAULT_CONFIG } from '@/lib/constants';
import type { AppConfig } from '@/types';

describe('isTruthyEnv', () => {
  it('accepts 1, true, yes, on with surrounding whitespace and any case', () => {
    for (const value of ['1', ' true ', 'YES', 'On', '  on  ']) {
      expect(isTruthyEnv(value), value).toBe(true);
    }
    for (const value of [undefined, '', '0', 'false', 'no', 'off', '2']) {
      expect(isTruthyEnv(value), String(value)).toBe(false);
    }
  });
});

describe('resolveServerDefaultCredentials', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('inherits base key when tier URL is unset or matches base URL', () => {
    vi.stubEnv('DEFAULT_BASE_URL', 'https://api.openai.com/v1');
    vi.stubEnv('DEFAULT_API_KEY', '  sk-base  ');
    vi.stubEnv('DEFAULT_CHAT_BASE_URL', '');
    vi.stubEnv('DEFAULT_CHAT_API_KEY', '');
    vi.stubEnv('DEFAULT_CLAUDE_BASE_URL', '');
    vi.stubEnv('DEFAULT_CLAUDE_API_KEY', '');

    expect(resolveServerDefaultCredentials('image')).toEqual({
      url: 'https://api.openai.com/v1',
      apiKey: 'sk-base',
    });
    expect(resolveServerDefaultCredentials('chat')).toEqual({
      url: 'https://api.openai.com/v1',
      apiKey: 'sk-base',
    });
    expect(resolveServerDefaultCredentials('claude')).toEqual({
      url: 'https://api.openai.com/v1',
      apiKey: 'sk-base',
    });
  });

  it('never leaks OpenAI base key to a distinct Claude/Chat host', () => {
    vi.stubEnv('DEFAULT_BASE_URL', 'https://api.openai.com/v1');
    vi.stubEnv('DEFAULT_API_KEY', 'sk-openai');
    vi.stubEnv('DEFAULT_CHAT_BASE_URL', 'https://chat.example.com/v1');
    vi.stubEnv('DEFAULT_CHAT_API_KEY', '');
    vi.stubEnv('DEFAULT_CLAUDE_BASE_URL', 'https://api.anthropic.com/v1');
    vi.stubEnv('DEFAULT_CLAUDE_API_KEY', '');

    expect(resolveServerDefaultCredentials('chat')).toEqual({
      url: 'https://chat.example.com/v1',
      apiKey: '',
    });
    expect(resolveServerDefaultCredentials('claude')).toEqual({
      url: 'https://api.anthropic.com/v1',
      apiKey: '',
    });
  });

  it('strips invalid URLs with embedded credentials or query strings', () => {
    vi.stubEnv('DEFAULT_BASE_URL', 'https://user:pass@proxy.example.com/v1?token=secret');
    vi.stubEnv('DEFAULT_API_KEY', 'sk-test');
    expect(resolveServerDefaultCredentials('image').url).toBe('');
  });
});

describe('usesServerDefaultForRunRequest', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const baseConfig: AppConfig = {
    ...DEFAULT_CONFIG,
    n: 1,
    compression: 80,
    customImageModels: [],
    customChatModels: [],
    customClaudeModels: [],
  };

  it('requires server defaults when a chat run hits a different host than the user image key', () => {
    vi.stubEnv('DEFAULT_BASE_URL', 'https://api.openai.com/v1');
    vi.stubEnv('DEFAULT_CHAT_BASE_URL', 'https://chat.example.com/v1');

    expect(usesServerDefaultForRunRequest(
      { ...baseConfig, baseUrl: 'https://img.example.com/v1', apiKey: 'sk-img' },
      'chat',
      'openai',
    )).toBe(true);

    // Same host inherits the image key, so server default is NOT needed.
    expect(usesServerDefaultForRunRequest(
      { ...baseConfig, baseUrl: 'https://chat.example.com/v1', apiKey: 'sk-shared' },
      'chat',
      'openai',
    )).toBe(false);

    // Whitespace-only keys count as empty.
    expect(usesServerDefaultForRunRequest(
      { ...baseConfig, apiKey: '   ' },
      'images',
    )).toBe(true);
  });
});
