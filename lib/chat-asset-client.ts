import { ImageHit } from '@/types';

const SAFE_REMOTE_IMAGE_URL = /^https?:\/\//i;
// Canonical local asset IDs are lowercase hex + lowercase ext (matches server ASSET_ID_PATTERN).
const SAFE_LOCAL_CHAT_ASSET_URL = /^\/api\/chat-assets\/[a-f0-9]{64}\.(png|jpe?g|webp|gif)$/;
const SAFE_IMAGE_DATA_URL = /^data:image\/(png|jpe?g|webp|gif);base64,/i;
const ASSET_RESOLVE_CACHE_MAX = 500;
// Failed uploads stay cached briefly so a dead endpoint is not re-POSTed on
// every 300ms persist pass; after the TTL the entry evicts and retries.
const ASSET_RESOLVE_FAILURE_TTL_MS = 60_000;
const ASSET_UPLOAD_TIMEOUT_MS = 30_000;
const assetResolveCache = new Map<string, Promise<string | null>>();

// Entries resolve to /api/chat-assets/<id> URLs under the CURRENT session
// cookie — after a rotation (logout, clear-session, failed-auth reset) they
// would 404 forever. Callers that rotate the session must reset the cache.
export function resetChatAssetResolveCache() {
  assetResolveCache.clear();
}

export function normalizeChatImageUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const url = value.trim();
  if (!url) return null;
  if (SAFE_LOCAL_CHAT_ASSET_URL.test(url) || SAFE_REMOTE_IMAGE_URL.test(url)) return url;
  return null;
}

export function normalizeChatImageDataUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const dataUrl = value.trim();
  if (!dataUrl || !SAFE_IMAGE_DATA_URL.test(dataUrl)) return null;
  return dataUrl;
}

export function normalizeChatImageHit(value: unknown): ImageHit | null {
  if (!value || typeof value !== 'object') return null;
  const image = value as ImageHit;
  const url = normalizeChatImageUrl(image.url);
  if (url) return { url };
  const dataUrl = normalizeChatImageDataUrl(image.dataUrl);
  if (dataUrl) return { dataUrl };
  return null;
}

export function toStoredChatImageHit(value: ImageHit): ImageHit | null {
  const url = normalizeChatImageUrl(value.url);
  return url && SAFE_LOCAL_CHAT_ASSET_URL.test(url) ? { url } : null;
}

async function postChatAsset(body: { image?: string; url?: string }, signal?: AbortSignal): Promise<string | null> {
  try {
    // A stalled socket must not wedge the conversion window forever — the
    // caller's cancel signal composes with a hard timeout.
    const timeout = AbortSignal.timeout(ASSET_UPLOAD_TIMEOUT_MS);
    const response = await fetch('/api/chat-assets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: signal && typeof AbortSignal.any === 'function'
        ? AbortSignal.any([signal, timeout])
        : signal || timeout,
    });
    if (!response.ok) return null;
    const data = await response.json().catch(() => null) as { url?: string } | null;
    const url = normalizeChatImageUrl(data?.url);
    return url && SAFE_LOCAL_CHAT_ASSET_URL.test(url) ? url : null;
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

function hashString(value: string) {
  let h1 = 2166136261;
  let h2 = 0x811c9dc5 ^ value.length;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 16777619);
    h2 = Math.imul(h2 ^ code, 2246822519);
  }
  return `${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}`;
}

function cacheResolve(key: string, resolve: () => Promise<string | null>): Promise<string | null> {
  const existing = assetResolveCache.get(key);
  if (existing) return existing;

  // Successful local URLs stay cached for the page lifetime; failed attempts
  // evict after a TTL so transient network errors can be retried.
  const pending = resolve();
  assetResolveCache.set(key, pending);
  if (assetResolveCache.size > ASSET_RESOLVE_CACHE_MAX) {
    const oldestKey = assetResolveCache.keys().next().value;
    if (oldestKey !== undefined) assetResolveCache.delete(oldestKey);
  }
  void pending.then((url) => {
    if (!url) {
      setTimeout(() => {
        // A newer entry may have landed under this key — only evict our own.
        if (assetResolveCache.get(key) === pending) assetResolveCache.delete(key);
      }, ASSET_RESOLVE_FAILURE_TTL_MS);
    }
  });
  return pending;
}

export async function uploadChatImage(dataUrl: string, signal?: AbortSignal): Promise<string | null> {
  const normalizedDataUrl = normalizeChatImageDataUrl(dataUrl);
  if (!normalizedDataUrl) return null;
  if (signal) return postChatAsset({ image: normalizedDataUrl }, signal);
  return cacheResolve(
    `data:${normalizedDataUrl.length}:${hashString(normalizedDataUrl)}`,
    () => postChatAsset({ image: normalizedDataUrl }),
  );
}

export async function imageHitToStoredUrl(image: ImageHit, signal?: AbortSignal): Promise<string | null> {
  const url = normalizeChatImageUrl(image.url);
  if (url) {
    if (SAFE_LOCAL_CHAT_ASSET_URL.test(url)) return url;
    if (signal) return postChatAsset({ url }, signal);
    return cacheResolve(`url:${url}`, () => postChatAsset({ url }));
  }

  const dataUrl = normalizeChatImageDataUrl(image.dataUrl);
  if (!dataUrl) return null;
  return uploadChatImage(dataUrl, signal);
}
