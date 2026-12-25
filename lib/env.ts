import { normalizeUpstreamBaseUrl } from '@/lib/upstream-url';

export type ServerCredentialKind = 'image' | 'chat' | 'claude';

export interface ServerDefaultCredentials {
  url: string;
  apiKey: string;
}

/** Shared env-flag parser across all server routes/helpers. */
export function isTruthyEnv(value: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes((value || '').trim().toLowerCase());
}

function sameNormalizedUrl(a: string, b: string): boolean {
  return !!a && !!b && a === b;
}

/**
 * Resolves server-default `(url, apiKey)` as a paired credential unit so a key
 * configured for one provider host is never sent to a different provider host:
 * - `chat` inherits `DEFAULT_BASE_URL` / `DEFAULT_API_KEY` only when
 *   `DEFAULT_CHAT_BASE_URL` is unset or matches `DEFAULT_BASE_URL`.
 * - `claude` inherits from `chat` under the same rule.
 */
export function resolveServerDefaultCredentials(kind: ServerCredentialKind): ServerDefaultCredentials {
  const baseUrl = normalizeUpstreamBaseUrl(process.env.DEFAULT_BASE_URL || '');
  const baseKey = (process.env.DEFAULT_API_KEY || '').trim();
  if (kind === 'image') return { url: baseUrl, apiKey: baseKey };

  const rawChatUrl = normalizeUpstreamBaseUrl(process.env.DEFAULT_CHAT_BASE_URL || '');
  const rawChatKey = (process.env.DEFAULT_CHAT_API_KEY || '').trim();
  const chatInheritsBase = !rawChatUrl || sameNormalizedUrl(rawChatUrl, baseUrl);
  const chatUrl = rawChatUrl || baseUrl;
  const chatKey = rawChatKey || (chatInheritsBase ? baseKey : '');
  if (kind === 'chat') return { url: chatUrl, apiKey: chatKey };

  const rawClaudeUrl = normalizeUpstreamBaseUrl(process.env.DEFAULT_CLAUDE_BASE_URL || '');
  const rawClaudeKey = (process.env.DEFAULT_CLAUDE_API_KEY || '').trim();
  const claudeInheritsChat = !rawClaudeUrl || sameNormalizedUrl(rawClaudeUrl, chatUrl);
  const claudeUrl = rawClaudeUrl || chatUrl;
  const claudeKey = rawClaudeKey || (claudeInheritsChat ? chatKey : '');
  return { url: claudeUrl, apiKey: claudeKey };
}
