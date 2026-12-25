import { NextRequest, NextResponse } from 'next/server';
import {
  getRandomModelGateMessage,
  MODEL_GATE_UNLOCKED_COOKIE,
  verifyModelGateUnlockToken,
} from './model-gate';
import { isModelGateEnabled } from './model-gate-env';
import { buildUpstreamUrl, normalizeUpstreamBaseUrl } from './upstream-url';
import { assertServerDefaultAccess, serverDefaultAccessAuthorized } from './server-access';
import { isSameUpstreamBaseUrl, resolveUpstreamBaseUrl } from './upstream-security';
import { fetchPinned, type ResolvedAddress } from './pinned-fetch';
import { readLimitedText } from './limited-body';
import { resolveServerDefaultCredentials } from './env';
import { checkRateLimit, clientIp } from './rate-limit';

export const TIMEOUT_SEC = 600;
export const MAX_BODY_SIZE = 32 * 1024 * 1024;

// Proxied upstream calls cost money: cap requests per IP per minute before any
// body is read. The `proxy:` bucket is shared across all proxy routes.
const PROXY_RATE_LIMIT = 30;
const PROXY_RATE_WINDOW_MS = 60_000;

export interface ValidatedRequest {
  apiKey: string;
  baseUrl: string;
  /** DNS-pinned addresses from SSRF validation; empty for trusted base URLs. */
  addresses: ResolvedAddress[];
}

type UpstreamAuthMode = 'bearer' | 'anthropic';

interface UpstreamProxyOptions {
  authMode?: UpstreamAuthMode;
  contentType?: string;
  /** Whether the caller consumes the response as an event stream; keepalive
   *  comment lines are only emitted when true (they would corrupt JSON bodies). */
  sseExpected?: boolean;
  addresses?: ResolvedAddress[];
}

type RequestKind = 'image' | 'chat' | 'claude';

function isAllowedCorsOrigin(origin: string) {
  if (!origin) return false;
  return new Set(
    (process.env.ALLOWED_ORIGINS || '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean),
  ).has(origin);
}

/** Attach CORS headers uniformly to any proxy response (errors and streams). */
export function withCorsHeaders<T extends Response>(response: T, origin: string): T {
  if (isAllowedCorsOrigin(origin)) {
    response.headers.set('Access-Control-Allow-Origin', origin);
    response.headers.set('Access-Control-Allow-Credentials', 'true');
    response.headers.set('Vary', 'Origin');
  }
  return response;
}

export function proxyErrorResponse(origin: string, message: string, status: number, code?: string) {
  return withCorsHeaders(
    NextResponse.json(
      { error: code ? { code, message } : { message } },
      { status },
    ),
    origin,
  );
}

export function checkProxyRateLimit(request: NextRequest): NextResponse | null {
  if (!checkRateLimit(`proxy:${clientIp(request)}`, PROXY_RATE_LIMIT, PROXY_RATE_WINDOW_MS)) {
    return proxyErrorResponse(request.headers.get('origin') || '', '请求过于频繁，请稍后再试', 429);
  }
  return null;
}

export function corsPreflightResponse(request: NextRequest) {
  const origin = request.headers.get('origin') || '';
  if (!isAllowedCorsOrigin(origin)) {
    return NextResponse.json({ error: { message: 'Origin 不在允许列表中。' } }, { status: 403 });
  }
  return new NextResponse(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-API-Key, X-Base-URL, X-Chat-API-Format, X-Server-Access-Token',
      'Access-Control-Max-Age': '600',
      Vary: 'Origin',
    },
  });
}

/** Validate API key, base URL, and body size. Returns validated values or an error Response.
 *  Chat requests can use OpenAI-compatible or Claude-specific defaults. */
export async function validateRequest(request: NextRequest, kind: RequestKind = 'image'): Promise<ValidatedRequest | NextResponse> {
  const origin = request.headers.get('origin') || '';
  const modelGateUnlocked = await verifyModelGateUnlockToken(request.cookies.get(MODEL_GATE_UNLOCKED_COOKIE)?.value);
  if (isModelGateEnabled() && !modelGateUnlocked) {
    return proxyErrorResponse(origin, getRandomModelGateMessage(), 418, 'model_gate_locked');
  }

  const contentLength = parseInt(request.headers.get('content-length') || '0', 10);
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_SIZE) {
    return proxyErrorResponse(origin, `请求体 ${(contentLength / 1024 / 1024).toFixed(1)}MB 超过上限 32MB`, 413);
  }

  const { url: urlEnv, apiKey: keyEnv } = resolveServerDefaultCredentials(kind);

  const suppliedApiKey = (request.headers.get('x-api-key') || '').trim();
  const requestedBaseUrl = request.headers.get('x-base-url') || '';
  const serverAccessToken = request.headers.get('x-server-access-token');
  const baseUrl = normalizeUpstreamBaseUrl(requestedBaseUrl || urlEnv);
  if (!baseUrl) {
    return proxyErrorResponse(origin, 'Base URL 无效或未配置。仅允许 http/https 协议。', 400);
  }
  const usesServerDefault = !suppliedApiKey;
  if (usesServerDefault && !isSameUpstreamBaseUrl(baseUrl, urlEnv)) {
    return proxyErrorResponse(origin, '自定义 Base URL 必须同时提供 API Key。', 401);
  }
  if (usesServerDefault) {
    try {
      assertServerDefaultAccess(serverAccessToken);
    } catch (error) {
      return proxyErrorResponse(origin, (error as Error).message, 401);
    }
  }

  const apiKey = suppliedApiKey || keyEnv;
  if (!apiKey) {
    const envName = kind === 'claude'
      ? 'DEFAULT_CLAUDE_API_KEY、DEFAULT_CHAT_API_KEY 或 DEFAULT_API_KEY'
      : kind === 'chat'
        ? 'DEFAULT_CHAT_API_KEY 或 DEFAULT_API_KEY'
        : 'DEFAULT_API_KEY';
    return proxyErrorResponse(origin, `未配置 API Key。请在设置中填写，或在服务端 .env 中设置 ${envName}。`, 401);
  }

  let addresses: ResolvedAddress[] = [];
  try {
    const trustedBaseUrls = serverDefaultAccessAuthorized(serverAccessToken) ? [urlEnv] : [];
    addresses = (await resolveUpstreamBaseUrl(baseUrl, trustedBaseUrls)).addresses;
  } catch (error) {
    return proxyErrorResponse(origin, (error as Error).message, 400);
  }

  return { apiKey, baseUrl, addresses };
}

async function proxyUpstreamBodyStream(
  baseUrl: string,
  apiKey: string,
  path: string,
  body: BodyInit,
  origin: string,
  requestSignal?: AbortSignal,
  options: UpstreamProxyOptions = {},
): Promise<Response> {
  const url = buildUpstreamUrl(baseUrl, path);
  console.log(`[proxy-stream] POST ${url}`);

  const encoder = new TextEncoder();
  const upstreamController = new AbortController();
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let keepalive: ReturnType<typeof setInterval> | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let readerDone = false;
  let cleaned = false;

  const stopKeepalive = () => {
    if (keepalive) {
      clearInterval(keepalive);
      keepalive = null;
    }
  };

  const abortUpstream = () => upstreamController.abort();

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    stopKeepalive();
    if (timeoutId) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    requestSignal?.removeEventListener('abort', abortUpstream);
    if (reader) {
      const activeReader = reader;
      reader = null;
      if (!readerDone) {
        void activeReader.cancel().catch(() => undefined).finally(() => {
          try { activeReader.releaseLock(); } catch { /* already released */ }
        });
      } else {
        try { activeReader.releaseLock(); } catch { /* already released */ }
      }
    }
  };

  const emitProxyError = (ctrl: ReadableStreamDefaultController<Uint8Array>, status: number, message: string) => {
    try {
      const payload = JSON.stringify({ error: true, status, message });
      ctrl.enqueue(encoder.encode(options.sseExpected ? `data: ${payload}\n\n` : payload));
      ctrl.close();
    } catch { /* already closed */ }
  };

  // Pull-driven stream: start() establishes the upstream response while
  // pull() reads one chunk at a time so downstream backpressure propagates to
  // the upstream socket, and cancel() aborts the upstream request immediately.
  const stream = new ReadableStream<Uint8Array>({
    async start(ctrl) {
      if (requestSignal?.aborted) {
        cleanup();
        ctrl.close();
        return;
      }

      timeoutId = setTimeout(() => upstreamController.abort(), TIMEOUT_SEC * 1000);
      requestSignal?.addEventListener('abort', abortUpstream, { once: true });

      if (options.sseExpected) {
        keepalive = setInterval(() => {
          try { ctrl.enqueue(encoder.encode(': keepalive\n\n')); } catch { stopKeepalive(); }
        }, 25_000);
        try { ctrl.enqueue(encoder.encode(': keepalive\n\n')); } catch { stopKeepalive(); }
      }

      try {
        const headers: HeadersInit = options.authMode === 'anthropic'
          ? {
              'x-api-key': apiKey,
              'anthropic-version': '2023-06-01',
            }
          : {
              'Authorization': `Bearer ${apiKey}`,
            };
        if (options.contentType) headers['Content-Type'] = options.contentType;

        const res = await fetchPinned(url, {
          method: 'POST',
          headers,
          body,
          signal: upstreamController.signal,
          redirect: 'error',
        }, options.addresses ?? []);

        if (!res.ok || !res.body) {
          stopKeepalive();
          const limited = await readLimitedText(res, 64 * 1024).catch(() => ({ text: '' }) as const);
          const text = 'tooLarge' in limited ? '(upstream error body too large)' : limited.text;
          emitProxyError(ctrl, res.status, text);
          cleanup();
          return;
        }

        if (cleaned || requestSignal?.aborted) {
          await res.body.cancel().catch(() => undefined);
          cleanup();
          try { ctrl.close(); } catch { /* already closed */ }
          return;
        }

        reader = res.body.getReader();
      } catch (err: unknown) {
        if (cleaned || requestSignal?.aborted) {
          cleanup();
          try { ctrl.close(); } catch { /* already closed */ }
          return;
        }
        const msg = err instanceof Error && err.name === 'AbortError'
          ? `上游请求超时 (${TIMEOUT_SEC}s)`
          : `代理连接失败: ${(err as Error).message}`;
        emitProxyError(ctrl, 502, msg);
        cleanup();
      }
    },

    async pull(ctrl) {
      if (!reader) return;
      if (cleaned || requestSignal?.aborted) {
        cleanup();
        try { ctrl.close(); } catch { /* already closed */ }
        return;
      }
      try {
        const { done, value } = await reader.read();
        if (done) {
          readerDone = true;
          cleanup();
          try { ctrl.close(); } catch { /* already closed */ }
          return;
        }
        // First upstream byte received; keepalive is only needed while waiting.
        stopKeepalive();
        if (cleaned || requestSignal?.aborted) {
          cleanup();
          try { ctrl.close(); } catch { /* already closed */ }
          return;
        }
        ctrl.enqueue(value);
      } catch (err: unknown) {
        if (cleaned || requestSignal?.aborted) {
          cleanup();
          try { ctrl.close(); } catch { /* already closed */ }
          return;
        }
        const msg = err instanceof Error && err.name === 'AbortError'
          ? `上游请求超时 (${TIMEOUT_SEC}s)`
          : `代理连接失败: ${(err as Error).message}`;
        emitProxyError(ctrl, 502, msg);
        cleanup();
      }
    },

    cancel() {
      upstreamController.abort();
      cleanup();
    },
  });

  const responseHeaders: Record<string, string> = {
    'Content-Type': options.sseExpected ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8',
    'Cache-Control': 'no-cache',
  };
  if (options.sseExpected) {
    responseHeaders['X-Accel-Buffering'] = 'no';
  }

  return withCorsHeaders(new Response(stream, {
    status: 200,
    headers: responseHeaders,
  }), origin);
}

/** Proxy a JSON request body as a streaming response with keepalive. */
export async function proxyUpstreamStream(
  baseUrl: string,
  apiKey: string,
  path: string,
  body: string,
  origin: string,
  requestSignal?: AbortSignal,
  options: Omit<UpstreamProxyOptions, 'contentType'> = {},
): Promise<Response> {
  return proxyUpstreamBodyStream(
    baseUrl,
    apiKey,
    path,
    body,
    origin,
    requestSignal,
    {
      ...options,
      contentType: 'application/json',
    },
  );
}

/** Proxy multipart form data without overriding the generated boundary. */
export async function proxyUpstreamFormDataStream(
  baseUrl: string,
  apiKey: string,
  path: string,
  body: FormData,
  origin: string,
  requestSignal?: AbortSignal,
  options: Pick<UpstreamProxyOptions, 'sseExpected' | 'addresses'> = {},
): Promise<Response> {
  return proxyUpstreamBodyStream(baseUrl, apiKey, path, body, origin, requestSignal, options);
}
