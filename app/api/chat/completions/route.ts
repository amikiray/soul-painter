import { NextRequest, NextResponse } from 'next/server';
import {
  checkProxyRateLimit,
  corsPreflightResponse,
  MAX_BODY_SIZE,
  proxyErrorResponse,
  proxyUpstreamStream,
  validateRequest,
} from '@/lib/server-proxy';
import { readLimitedText } from '@/lib/limited-body';
import { toClaudeMessagesBody } from '@/lib/claude-messages';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const OPTIONS = corsPreflightResponse;

type ChatApiFormat = 'openai' | 'claude';

function getChatApiFormat(request: NextRequest): ChatApiFormat {
  return request.headers.get('x-chat-api-format') === 'claude' ? 'claude' : 'openai';
}

export async function POST(request: NextRequest) {
  const rateLimited = checkProxyRateLimit(request);
  if (rateLimited) return rateLimited;

  const format = getChatApiFormat(request);
  const validated = await validateRequest(request, format === 'claude' ? 'claude' : 'chat');
  if (validated instanceof NextResponse) return validated;

  const origin = request.headers.get('origin') || '';
  try {
    const limited = await readLimitedText(request, MAX_BODY_SIZE);
    if ('tooLarge' in limited) {
      return proxyErrorResponse(origin, '请求体超过上限 32MB', 413);
    }
    let body: unknown;
    try {
      body = limited.text ? JSON.parse(limited.text) : {};
    } catch {
      return proxyErrorResponse(origin, '请求 JSON 格式错误', 400);
    }
    const recordBody = body && typeof body === 'object' && !Array.isArray(body)
      ? body as Record<string, unknown>
      : {};
    const upstreamPath = format === 'claude' ? '/messages' : '/chat/completions';
    const upstreamBody = format === 'claude'
      ? toClaudeMessagesBody(recordBody)
      : body;

    return await proxyUpstreamStream(
      validated.baseUrl, validated.apiKey,
      upstreamPath, JSON.stringify(upstreamBody), origin,
      request.signal,
      {
        addresses: validated.addresses,
        sseExpected: recordBody.stream === true,
        ...(format === 'claude' ? { authMode: 'anthropic' as const } : {}),
      },
    );
  } catch (err: unknown) {
    return proxyErrorResponse(origin, (err as Error).message || '代理请求失败', 502);
  }
}
