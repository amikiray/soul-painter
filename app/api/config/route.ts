import { NextRequest, NextResponse } from 'next/server';
import { isModelGateEnabled } from '@/lib/model-gate-env';
import { getServerModelConfig } from '@/lib/server-model-config';
import { hasServerAccessToken, serverDefaultAccessRequired } from '@/lib/server-access';
import { checkRateLimit, clientIp } from '@/lib/rate-limit';
import { resolveServerDefaultCredentials } from '@/lib/env';

export const dynamic = 'force-dynamic';

// Config reads per IP per minute — this endpoint is polled by every client.
const CONFIG_RATE_LIMIT = 120;
const CONFIG_RATE_WINDOW_MS = 60_000;

export async function GET(request: NextRequest) {
  if (!checkRateLimit(`config:${clientIp(request)}`, CONFIG_RATE_LIMIT, CONFIG_RATE_WINDOW_MS)) {
    return NextResponse.json({ error: 'Too many requests' }, { status: 429 });
  }
  const imageCreds = resolveServerDefaultCredentials('image');
  const chatCreds = resolveServerDefaultCredentials('chat');
  const claudeCreds = resolveServerDefaultCredentials('claude');
  return NextResponse.json({
    ...getServerModelConfig(),
    // The default*BaseUrl fields only expose normalized operator-provided env
    // values — credentials/query tokens are stripped by normalizeUpstreamBaseUrl.
    defaultBaseUrl: imageCreds.url,
    hasDefaultKey: !!imageCreds.apiKey,
    defaultChatBaseUrl: chatCreds.url,
    hasDefaultChatKey: !!chatCreds.apiKey,
    defaultClaudeBaseUrl: claudeCreds.url,
    hasDefaultClaudeKey: !!claudeCreds.apiKey,
    serverAccessRequired: serverDefaultAccessRequired(),
    serverAccessConfigured: hasServerAccessToken(),
    modelGateEnabled: isModelGateEnabled(),
  }, {
    headers: { 'Cache-Control': 'no-store' },
  });
}
