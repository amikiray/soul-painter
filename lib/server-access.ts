import { createHash, timingSafeEqual } from 'node:crypto';
import { isTruthyEnv } from '@/lib/env';

export function allowAnonymousDefaultApiKey() {
  return isTruthyEnv(process.env.ALLOW_ANONYMOUS_DEFAULT_API_KEY);
}

export function serverDefaultAccessRequired() {
  return process.env.NODE_ENV === 'production' && !allowAnonymousDefaultApiKey();
}

export function hasServerAccessToken() {
  return !!process.env.SERVER_ACCESS_TOKEN?.trim();
}

export function isServerAccessTokenValid(value: string | null | undefined) {
  const expected = process.env.SERVER_ACCESS_TOKEN?.trim() || '';
  if (!expected || !value) return false;
  // Hash both sides to fixed length before timingSafeEqual so token byte
  // length is not leaked through an early length mismatch.
  const actualHash = createHash('sha256').update(value.trim()).digest();
  const expectedHash = createHash('sha256').update(expected).digest();
  return timingSafeEqual(actualHash, expectedHash);
}

export function assertServerDefaultAccess(value: string | null | undefined) {
  if (serverDefaultAccessAuthorized(value)) return;
  if (!hasServerAccessToken()) {
    throw new Error('服务端默认 API Key 已禁用，请配置 SERVER_ACCESS_TOKEN。');
  }
  throw new Error('缺少或无效的服务端访问令牌。');
}

export function serverDefaultAccessAuthorized(value: string | null | undefined) {
  return !serverDefaultAccessRequired() || isServerAccessTokenValid(value);
}
