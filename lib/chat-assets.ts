import { copyFile, mkdir, opendir, readFile, rename, rm, stat, utimes, writeFile } from 'fs/promises';
import path from 'path';
import { createHash } from 'crypto';
import dns from 'dns/promises';
import net from 'net';
import { isChatAssetSessionId } from '@/lib/chat-asset-session-id';
import { ipIsPrivate } from '@/lib/ip-private';
import { fetchPinned, type ResolvedAddress } from '@/lib/pinned-fetch';

const CHAT_ASSET_DIR = path.join(process.cwd(), 'data', 'chat-assets');
const MAX_IMAGE_BYTES = getPositiveEnvInt('CHAT_ASSET_MAX_IMAGE_BYTES', 8 * 1024 * 1024);
const SESSION_MAX_BYTES = getPositiveEnvInt('CHAT_ASSET_SESSION_MAX_BYTES', 256 * 1024 * 1024);
const SESSION_MAX_FILES = getPositiveEnvInt('CHAT_ASSET_SESSION_MAX_FILES', 200);
const SESSION_MAX_AGE_MS = getPositiveEnvInt('CHAT_ASSET_SESSION_MAX_AGE_DAYS', 30) * 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
// Global disk budget across ALL session dirs: per-session quotas alone cannot
// stop an attacker rotating anonymous cookies to mint unbounded session dirs.
const CHAT_ASSETS_MAX_TOTAL_BYTES = getPositiveEnvInt('CHAT_ASSETS_MAX_TOTAL_BYTES', 1024 * 1024 * 1024);
// The running total is re-measured by walking the store at most this often;
// between refreshes it is kept accurate by write/delete deltas.
const STORE_TOTAL_REFRESH_MS = 60_000;
const REMOTE_FETCH_TIMEOUT_MS = getPositiveEnvInt('CHAT_ASSET_REMOTE_FETCH_TIMEOUT_MS', 15_000);
const REMOTE_FETCH_MAX_REDIRECTS = getPositiveEnvInt('CHAT_ASSET_REMOTE_FETCH_MAX_REDIRECTS', 3);
export const CHAT_ASSET_MAX_BODY_BYTES = getPositiveEnvInt(
  'CHAT_ASSET_MAX_BODY_BYTES',
  Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 16 * 1024,
);
export const CHAT_ASSET_CACHE_MAX_AGE_SECONDS = getPositiveEnvInt('CHAT_ASSET_CACHE_MAX_AGE_SECONDS', 60 * 60);
const ASSET_ID_PATTERN = /^[a-f0-9]{64}\.(png|jpg|jpeg|webp|gif)$/;
const SESSION_META_FILE = 'meta.json';
const SESSION_TOUCH_THROTTLE_MS = 60_000;
let lastCleanupStartedAt = 0;
let cleanupPromise: Promise<void> | null = null;
const lastTouchedBySession = new Map<string, number>();

const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const EXT_TO_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

export interface StoredChatAsset {
  id: string;
  url: string;
  mime: string;
  size: number;
}

export interface ChatAssetSource {
  dataUrl?: string;
  url?: string;
}

export interface ChatAssetCopyResult {
  copied: number;
  skipped: number;
  failed: Array<{ id: string; error: string }>;
}

interface SessionAssetFile {
  name: string;
  path: string;
  size: number;
  mtimeMs: number;
}

interface SessionMeta {
  sessionId: string;
  lastAccessedAt: number;
}

function isMissingPathError(error: unknown) {
  const code = error && typeof error === 'object' && 'code' in error
    ? String((error as { code?: unknown }).code || '')
    : '';
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function getPositiveEnvInt(name: string, fallback: number) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function matchesImageMagicBytes(bytes: Uint8Array, mime: string): boolean {
  if (mime === 'image/png') {
    return bytes.length >= 8
      && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
      && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  }
  if (mime === 'image/jpeg') {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mime === 'image/gif') {
    return bytes.length >= 6
      && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
      && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61;
  }
  if (mime === 'image/webp') {
    return bytes.length >= 12
      && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
      && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
  }
  return false;
}

function dataUrlToBytes(dataUrl: string): { bytes: Uint8Array; mime: string } {
  const match = dataUrl.match(/^data:([^;,]+)(;base64)?,([\s\S]*)$/);
  if (!match) throw new Error('图片数据无效');

  const rawMime = match[1].toLowerCase();
  const mime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
  const isBase64 = !!match[2];
  const data = (match[3] || '').replace(/\s+/g, '');
  let buffer: Buffer;
  try {
    buffer = isBase64
      ? Buffer.from(data, 'base64')
      : Buffer.from(decodeURIComponent(data));
  } catch {
    throw new Error('图片数据无效');
  }
  return { bytes: new Uint8Array(buffer), mime };
}

function isPrivateIp(ip: string) {
  // Delegated to lib/ip-private.ts: byte-level parsing catches expanded IPv6
  // forms (v4-mapped/v4-compatible, 6to4, Teredo, NAT64) that prefix string
  // checks miss.
  return ipIsPrivate(ip);
}

export interface PublicRemoteImageUrl {
  url: URL;
  /** Validated addresses the fetch must pin to (prevents DNS-rebinding TOCTOU). */
  addresses: ResolvedAddress[];
}

async function lookupWithDeadline(
  hostname: string,
  deadline: number,
  signal?: AbortSignal,
): Promise<ResolvedAddress[]> {
  if (signal?.aborted) throw new Error('任务已取消');
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('图片 URL 获取超时');
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;
  try {
    return await Promise.race([
      dns.lookup(hostname, { all: true, verbatim: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('图片 URL 获取超时')), remaining);
        if (signal) {
          onAbort = () => reject(new Error('任务已取消'));
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export async function assertPublicRemoteUrl(
  rawUrl: string,
  deadline = Date.now() + REMOTE_FETCH_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<PublicRemoteImageUrl> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('图片 URL 无效');
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('不支持的图片 URL 协议');
  }
  if (url.username || url.password) {
    throw new Error('图片 URL 不允许携带凭据');
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
    throw new Error('图片 URL 主机不允许访问');
  }

  const literalFamily = net.isIP(hostname);
  if (literalFamily) {
    if (isPrivateIp(hostname)) throw new Error('图片 URL 主机不允许访问');
    return { url, addresses: [{ address: hostname, family: literalFamily }] };
  }

  const addresses = await lookupWithDeadline(hostname, deadline, signal);
  if (addresses.length === 0 || addresses.some((address) => isPrivateIp(address.address))) {
    throw new Error('图片 URL 主机不允许访问');
  }

  return { url, addresses };
}

async function readResponseBytes(response: Response): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('图片响应为空');

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_IMAGE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error('图片过大');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function fetchRemoteImageBytes(
  rawUrl: string,
  signal?: AbortSignal,
  redirects = 0,
  deadline = Date.now() + REMOTE_FETCH_TIMEOUT_MS,
): Promise<{ bytes: Uint8Array; mime: string }> {
  if (signal?.aborted) throw new Error('任务已取消');
  const { url, addresses } = await assertPublicRemoteUrl(rawUrl, deadline, signal);
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('图片 URL 获取超时');
  if (signal?.aborted) throw new Error('任务已取消');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), remaining);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const response = await fetchPinned(url, {
      redirect: 'manual',
      signal: controller.signal,
      headers: { Accept: 'image/png,image/jpeg,image/webp,image/gif' },
    }, addresses);

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => undefined);
      if (redirects >= REMOTE_FETCH_MAX_REDIRECTS) throw new Error('图片重定向次数过多');
      if (!location) throw new Error('图片重定向无效');
      return fetchRemoteImageBytes(new URL(location, url).toString(), signal, redirects + 1, deadline);
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error('图片 URL 获取失败');
    }

    const rawMime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const mime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
    if (!MIME_TO_EXT[mime]) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error('不支持的图片类型');
    }

    const contentLength = Number(response.headers.get('content-length') || 0);
    if (contentLength > MAX_IMAGE_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error('图片过大');
    }

    return { bytes: await readResponseBytes(response), mime };
  } catch (error) {
    if (signal?.aborted) throw new Error('任务已取消');
    if ((error as Error).name === 'AbortError') throw new Error('图片 URL 获取超时');
    throw error;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onAbort);
  }
}

export function isValidChatAssetId(assetId: string) {
  return ASSET_ID_PATTERN.test(assetId);
}

function assetPath(sessionId: string, assetId: string) {
  if (!isChatAssetSessionId(sessionId)) throw new Error('Invalid asset session');
  if (!isValidChatAssetId(assetId)) throw new Error('Invalid asset id');
  return path.join(CHAT_ASSET_DIR, sessionId, assetId);
}

function sessionDir(sessionId: string) {
  if (!isChatAssetSessionId(sessionId)) throw new Error('Invalid asset session');
  return path.join(CHAT_ASSET_DIR, sessionId);
}

function sessionMetaPath(sessionId: string) {
  return path.join(sessionDir(sessionId), SESSION_META_FILE);
}

async function readSessionMeta(sessionId: string): Promise<SessionMeta | null> {
  try {
    const meta = JSON.parse(await readFile(sessionMetaPath(sessionId), 'utf8')) as Partial<SessionMeta>;
    if (meta.sessionId !== sessionId || typeof meta.lastAccessedAt !== 'number') return null;
    return { sessionId, lastAccessedAt: meta.lastAccessedAt };
  } catch {
    return null;
  }
}

export async function touchChatAssetSession(
  sessionId: string,
  now = Date.now(),
  options: { createDir?: boolean; force?: boolean } = {},
) {
  const { createDir = true, force = false } = options;
  const prevTouched = lastTouchedBySession.get(sessionId) ?? 0;
  if (!force && !createDir && now - prevTouched < SESSION_TOUCH_THROTTLE_MS) return;

  const dir = sessionDir(sessionId);
  if (createDir) {
    await mkdir(dir, { recursive: true });
  }
  const metaPath = sessionMetaPath(sessionId);
  // Atomic tmp+rename prevents concurrent readers/cleanup from seeing a
  // truncated meta.json and falling back to stale dir mtime.
  const tmpPath = `${metaPath}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  try {
    await writeFile(tmpPath, JSON.stringify({ sessionId, lastAccessedAt: now }));
    await rename(tmpPath, metaPath);
    if (lastTouchedBySession.size > 2000) lastTouchedBySession.clear();
    lastTouchedBySession.set(sessionId, now);
  } finally {
    await rm(tmpPath, { force: true }).catch(() => undefined);
  }
}

async function listSessionAssets(
  sessionId: string,
  options: { strictOpen?: boolean } = {},
): Promise<SessionAssetFile[]> {
  const dir = sessionDir(sessionId);
  const files: SessionAssetFile[] = [];
  let handle;
  try {
    handle = await opendir(dir);
  } catch (error) {
    if (options.strictOpen && !isMissingPathError(error)) throw error;
    return [];
  }

  for await (const entry of handle) {
    if (!entry.isFile() || !isValidChatAssetId(entry.name)) continue;
    const filePath = path.join(dir, entry.name);
    try {
      const fileStat = await stat(filePath);
      files.push({
        name: entry.name,
        path: filePath,
        size: fileStat.size,
        mtimeMs: fileStat.mtimeMs,
      });
    } catch {
      // Ignore files that disappeared between directory listing and stat.
    }
  }
  return files;
}

async function enforceSessionAssetLimits(sessionId: string, protectedAssetId?: string) {
  const files = await listSessionAssets(sessionId);
  let totalSize = files.reduce((sum, file) => sum + file.size, 0);
  let totalFiles = files.length;

  if (totalSize <= SESSION_MAX_BYTES && totalFiles <= SESSION_MAX_FILES) return;

  const evictionQueue = files
    .filter((file) => file.name !== protectedAssetId)
    .sort((a, b) => a.mtimeMs - b.mtimeMs);

  while ((totalSize > SESSION_MAX_BYTES || totalFiles > SESSION_MAX_FILES) && evictionQueue.length > 0) {
    const file = evictionQueue.shift()!;
    try {
      await rm(file.path, { force: true });
      totalSize -= file.size;
      totalFiles -= 1;
      noteStoredBytesDelta(-file.size);
    } catch {
      // Best effort cleanup; the next save will try again.
    }
  }
}

async function cleanupExpiredChatAssetSessions() {
  let handle;
  try {
    handle = await opendir(CHAT_ASSET_DIR);
  } catch {
    return;
  }

  const expiresBefore = Date.now() - SESSION_MAX_AGE_MS;
  let removedAny = false;
  for await (const entry of handle) {
    if (!entry.isDirectory() || !isChatAssetSessionId(entry.name)) continue;
    const dir = path.join(CHAT_ASSET_DIR, entry.name);
    try {
      const meta = await readSessionMeta(entry.name);
      const fallbackStat = meta ? null : await stat(dir);
      const lastAccessedAt = meta?.lastAccessedAt || fallbackStat?.mtimeMs || 0;
      if (lastAccessedAt < expiresBefore) {
        await rm(dir, { recursive: true, force: true });
        removedAny = true;
      }
    } catch {
      // Best effort cleanup; ignore directories that disappear mid-scan.
    }
  }
  // Whole dirs were removed; force the next budget & eviction checks to re-measure.
  if (removedAny) invalidateStoreCaches();
}

function scheduleExpiredChatAssetCleanup() {
  const now = Date.now();
  if (cleanupPromise || now - lastCleanupStartedAt < CLEANUP_INTERVAL_MS) return;
  lastCleanupStartedAt = now;
  cleanupPromise = cleanupExpiredChatAssetSessions()
    .catch(() => undefined)
    .finally(() => {
      cleanupPromise = null;
    });
}

/** Thrown when the cross-session store budget is exhausted; routes map this
 *  507-style failure to a retryable 429 response. */
export class ChatAssetStoreFullError extends Error {
  constructor() {
    super('Chat asset storage is full, please retry later');
    this.name = 'ChatAssetStoreFullError';
  }
}

let storeBytesCache: { bytes: number; measuredAt: number } | null = null;
let storeBytesMeasure: Promise<number> | null = null;
let budgetLock: Promise<void> = Promise.resolve();

function invalidateStoreCaches() {
  storeBytesCache = null;
  sessionDirSummaryCache = null;
}

/** Keep the cached total accurate between full re-measurements. */
function noteStoredBytesDelta(delta: number) {
  if (storeBytesCache) storeBytesCache.bytes = Math.max(0, storeBytesCache.bytes + delta);
}

async function measureStoreBytes(): Promise<number> {
  let total = 0;
  let handle;
  try {
    handle = await opendir(CHAT_ASSET_DIR);
  } catch {
    return 0;
  }
  for await (const entry of handle) {
    if (!entry.isDirectory() || !isChatAssetSessionId(entry.name)) continue;
    const dir = path.join(CHAT_ASSET_DIR, entry.name);
    let inner;
    try {
      inner = await opendir(dir);
    } catch {
      continue;
    }
    for await (const file of inner) {
      if (!file.isFile()) continue;
      try {
        total += (await stat(path.join(dir, file.name))).size;
      } catch {
        // File disappeared mid-scan; the total stays approximately correct.
      }
    }
  }
  return total;
}

async function totalStoredBytes(): Promise<number> {
  if (storeBytesCache && Date.now() - storeBytesCache.measuredAt < STORE_TOTAL_REFRESH_MS) {
    return storeBytesCache.bytes;
  }
  // Single-flight the directory walk so concurrent saves share one scan.
  storeBytesMeasure ??= measureStoreBytes()
    .then((bytes) => {
      storeBytesCache = { bytes, measuredAt: Date.now() };
      return bytes;
    })
    .finally(() => {
      storeBytesMeasure = null;
    });
  return storeBytesMeasure;
}

interface SessionDirSummary {
  sessionId: string;
  lastAccessedAt: number;
  bytes: number;
}

// While the store is over budget every upload would otherwise re-walk every
// session dir (listSessionAssets + readSessionMeta per dir). A short-lived
// single-flight result keeps eviction roughly current without rescanning.
let sessionDirSummaryCache: { summaries: SessionDirSummary[]; measuredAt: number } | null = null;
let sessionDirSummaryMeasure: Promise<SessionDirSummary[]> | null = null;
const SESSION_SUMMARY_REFRESH_MS = 10_000;

async function measureSessionDirSummaries(): Promise<SessionDirSummary[]> {
  let handle;
  try {
    handle = await opendir(CHAT_ASSET_DIR);
  } catch {
    return [];
  }
  const summaries: SessionDirSummary[] = [];
  for await (const entry of handle) {
    if (!entry.isDirectory() || !isChatAssetSessionId(entry.name)) continue;
    try {
      const files = await listSessionAssets(entry.name);
      const meta = await readSessionMeta(entry.name);
      let lastAccessedAt = meta?.lastAccessedAt || 0;
      if (!lastAccessedAt) {
        lastAccessedAt = (await stat(path.join(CHAT_ASSET_DIR, entry.name))).mtimeMs;
      }
      summaries.push({
        sessionId: entry.name,
        lastAccessedAt,
        bytes: files.reduce((sum, file) => sum + file.size, 0),
      });
    } catch {
      // Directory disappeared mid-scan; skip it.
    }
  }
  return summaries.sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
}

/** Session dirs sorted oldest-idle first — the same ordering the expired
 *  session cleanup applies via lastAccessedAt. */
function listSessionDirSummaries(): Promise<SessionDirSummary[]> {
  if (sessionDirSummaryCache && Date.now() - sessionDirSummaryCache.measuredAt < SESSION_SUMMARY_REFRESH_MS) {
    return Promise.resolve(sessionDirSummaryCache.summaries);
  }
  sessionDirSummaryMeasure ??= measureSessionDirSummaries()
    .then((summaries) => {
      sessionDirSummaryCache = { summaries, measuredAt: Date.now() };
      return summaries;
    })
    .finally(() => {
      sessionDirSummaryMeasure = null;
    });
  return sessionDirSummaryMeasure;
}

/** Enforce the global store budget before a write: serialized so concurrent
 *  uploads cannot evict and double-subtract the same idle session dir. */
async function enforceGlobalStoreBudget(protectedSessionId: string): Promise<void> {
  const prev = budgetLock;
  let release!: () => void;
  budgetLock = new Promise<void>((resolve) => { release = resolve; });
  await prev;
  try {
    let total = await totalStoredBytes();
    if (total <= CHAT_ASSETS_MAX_TOTAL_BYTES) return;

    const evictFromSummaries = async (summaries: SessionDirSummary[]) => {
      for (const summary of summaries) {
        if (total <= CHAT_ASSETS_MAX_TOTAL_BYTES) break;
        if (summary.sessionId === protectedSessionId) continue;
        const targetDir = path.join(CHAT_ASSET_DIR, summary.sessionId);
        try {
          await stat(targetDir);
          await rm(targetDir, { recursive: true, force: true });
        } catch {
          // Dir already gone or rm failed — drop stale cache entry without
          // subtracting phantom bytes.
          if (sessionDirSummaryCache) {
            sessionDirSummaryCache.summaries = sessionDirSummaryCache.summaries
              .filter((item) => item.sessionId !== summary.sessionId);
          }
          continue;
        }
        lastTouchedBySession.delete(summary.sessionId);
        total = Math.max(0, total - summary.bytes);
        noteStoredBytesDelta(-summary.bytes);
        if (sessionDirSummaryCache) {
          sessionDirSummaryCache.summaries = sessionDirSummaryCache.summaries
            .filter((item) => item.sessionId !== summary.sessionId);
        }
      }
    };

    const usedCached = Boolean(
      sessionDirSummaryCache && Date.now() - sessionDirSummaryCache.measuredAt < SESSION_SUMMARY_REFRESH_MS,
    );
    await evictFromSummaries(await listSessionDirSummaries());
    if (total > CHAT_ASSETS_MAX_TOTAL_BYTES && usedCached) {
      // Cached summaries may be missing recently-grown evictable sessions —
      // re-measure once before rejecting with ChatAssetStoreFullError.
      invalidateStoreCaches();
      total = await totalStoredBytes();
      if (total > CHAT_ASSETS_MAX_TOTAL_BYTES) {
        await evictFromSummaries(await listSessionDirSummaries());
      }
    }
    if (total > CHAT_ASSETS_MAX_TOTAL_BYTES) throw new ChatAssetStoreFullError();
  } finally {
    release();
  }
}

export async function clearChatAssets(sessionId: string) {
  await rm(sessionDir(sessionId), { recursive: true, force: true });
  lastTouchedBySession.delete(sessionId);
  // Whole-dir removal: force the next budget & eviction checks to re-measure.
  invalidateStoreCaches();
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error || 'Unknown error');
}

export async function copyChatAssetsBetweenSessions(
  sourceSessionId: string,
  targetSessionId: string,
): Promise<ChatAssetCopyResult> {
  const result: ChatAssetCopyResult = { copied: 0, skipped: 0, failed: [] };
  if (sourceSessionId === targetSessionId) return result;

  const files = await listSessionAssets(sourceSessionId, { strictOpen: true });
  if (files.length === 0) return result;

  await mkdir(sessionDir(targetSessionId), { recursive: true });
  for (const file of files) {
    const targetPath = assetPath(targetSessionId, file.name);
    try {
      await stat(targetPath);
      result.skipped += 1;
      continue;
    } catch {
      // Missing target is expected; copying below handles real failures.
    }

    const tmpPath = `${targetPath}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
    try {
      await copyFile(file.path, tmpPath);
      await rename(tmpPath, targetPath);
      result.copied += 1;
      noteStoredBytesDelta(file.size);
    } catch (error) {
      result.failed.push({ id: file.name, error: errorMessage(error) });
    } finally {
      await rm(tmpPath, { force: true }).catch(() => undefined);
    }
  }

  if (result.copied > 0 || result.skipped > 0) {
    await touchChatAssetSession(targetSessionId);
    await enforceSessionAssetLimits(targetSessionId);
    // The copy duplicated bytes, so the global budget is re-checked after the
    // copy (before would risk evicting the source session mid-migration).
    await enforceGlobalStoreBudget(targetSessionId);
    scheduleExpiredChatAssetCleanup();
  }

  return result;
}

export async function saveChatAsset(sessionId: string, bytes: Uint8Array, mime: string): Promise<StoredChatAsset> {
  const normalizedMime = mime.toLowerCase() === 'image/jpg' ? 'image/jpeg' : mime.toLowerCase();
  const ext = MIME_TO_EXT[normalizedMime];
  if (!ext) throw new Error('不支持的图片类型');
  if (bytes.byteLength <= 0 || bytes.byteLength > MAX_IMAGE_BYTES) {
    throw new Error('图片过大');
  }
  if (!matchesImageMagicBytes(bytes, normalizedMime)) {
    throw new Error('不支持的图片类型');
  }

  // Global budget runs before any write so cookie-rotated anonymous sessions
  // cannot grow the store without bound.
  await enforceGlobalStoreBudget(sessionId);

  const hash = createHash('sha256').update(bytes).digest('hex');
  const id = `${hash}.${ext}`;
  const filePath = assetPath(sessionId, id);

  await touchChatAssetSession(sessionId, Date.now(), { createDir: true, force: true });
  let existed = false;
  try {
    await stat(filePath);
    existed = true;
    const now = new Date();
    await utimes(filePath, now, now).catch(() => undefined);
  } catch {
    // Atomic publish — a GET racing a first write must not read (and then
    // cache for an hour) a truncated file. tmp+rename matches
    // server-run-store's pattern.
    const tmpPath = `${filePath}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
    try {
      await writeFile(tmpPath, bytes);
      await rename(tmpPath, filePath);
    } catch (error) {
      if (isMissingPathError(error)) {
        // A concurrent eviction rm'ed the session dir between mkdir and
        // write — recreate and retry once.
        await mkdir(sessionDir(sessionId), { recursive: true });
        await writeFile(tmpPath, bytes);
        await rename(tmpPath, filePath);
      } else {
        throw error;
      }
    } finally {
      await rm(tmpPath, { force: true }).catch(() => undefined);
    }
    noteStoredBytesDelta(bytes.byteLength);
  }
  if (!existed) {
    await enforceSessionAssetLimits(sessionId, id);
  }
  scheduleExpiredChatAssetCleanup();

  return {
    id,
    url: `/api/chat-assets/${id}`,
    mime: normalizedMime,
    size: bytes.byteLength,
  };
}

export async function resolveChatAsset(sessionId: string, source: ChatAssetSource): Promise<StoredChatAsset> {
  if (source.dataUrl) {
    const { bytes, mime } = dataUrlToBytes(source.dataUrl);
    return saveChatAsset(sessionId, bytes, mime);
  }

  if (source.url) {
    // Budget before fetch: a full store fails anyway — don't pay an outbound
    // fetch, and don't let requests force outbound fetches pre-quota.
    await enforceGlobalStoreBudget(sessionId);
    const { bytes, mime } = await fetchRemoteImageBytes(source.url);
    return saveChatAsset(sessionId, bytes, mime);
  }

  throw new Error('未提供图片来源');
}

export async function readChatAsset(sessionId: string, assetId: string) {
  const filePath = assetPath(sessionId, assetId);
  const bytes = await readFile(filePath);
  // mtime drives per-session LRU eviction — a read must refresh it or an
  // actively-viewed old image gets evicted ahead of newer unread files.
  const now = new Date();
  await utimes(filePath, now, now).catch(() => undefined);
  // Do not recreate deleted session dirs or fail an image read if meta write fails.
  await touchChatAssetSession(sessionId, now.getTime(), { createDir: false }).catch(() => undefined);
  const ext = path.extname(assetId).slice(1).toLowerCase();
  const mime = EXT_TO_MIME[ext] || 'application/octet-stream';
  return { bytes, mime };
}
