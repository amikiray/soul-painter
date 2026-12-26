import { NextRequest, NextResponse } from 'next/server';
import {
  CHAT_ASSET_MAX_BODY_BYTES,
  ChatAssetStoreFullError,
  clearChatAssets,
  resolveChatAsset,
} from '@/lib/chat-assets';
import {
  clearChatAssetSession,
  getAnonymousChatAssetSessionId,
  getChatAssetSession,
  setChatAssetSession,
} from '@/lib/chat-asset-session';
import { CHAT_ASSET_SESSION_COOKIE } from '@/lib/constants';
import { readLimitedText } from '@/lib/limited-body';
import {
  getRandomModelGateMessage,
  MODEL_GATE_UNLOCKED_COOKIE,
  verifyModelGateUnlockToken,
} from '@/lib/model-gate';
import { isModelGateEnabled } from '@/lib/model-gate-env';
import { checkRateLimit, clientIp } from '@/lib/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const CHAT_ASSET_RATE_LIMIT = 120;
const CHAT_ASSET_RATE_WINDOW_MS = 60_000;
// Anonymous session mints per IP per hour — bounds cookie-rotation abuse that
// would otherwise create unbounded per-session disk quotas.
const CHAT_ASSET_SESSION_MINT_LIMIT = 60;
const CHAT_ASSET_SESSION_MINT_WINDOW_MS = 60 * 60 * 1000;
// Session deletes per IP per minute.
const CHAT_ASSET_DELETE_LIMIT = 30;
const CHAT_ASSET_DELETE_WINDOW_MS = 60_000;
// Locked callers may only send tiny control actions (clear-session) so they
// cannot force Node to buffer multi-megabyte uploads before receiving 418.
const LOCKED_CONTROL_MAX_BODY_BYTES = 4096;

function tooLargeResponse() {
  return NextResponse.json({ error: 'Image request is too large' }, { status: 413 });
}

function modelGateLockedResponse() {
  return NextResponse.json(
    { error: getRandomModelGateMessage(), code: 'model_gate_locked' },
    { status: 418 },
  );
}

export async function POST(request: NextRequest) {
  const ip = clientIp(request);
  if (!checkRateLimit(`chat-assets:${ip}`, CHAT_ASSET_RATE_LIMIT, CHAT_ASSET_RATE_WINDOW_MS)) {
    return NextResponse.json({ error: 'Too many requests' }, { status: 429 });
  }

  try {
    const presentedCookie = request.cookies.get(CHAT_ASSET_SESSION_COOKIE)?.value || '';
    let preResolvedUserSession: Awaited<ReturnType<typeof getChatAssetSession>> | null = null;
    let lockedAnonymous = false;
    if (isModelGateEnabled()) {
      const modelGateUnlocked = await verifyModelGateUnlockToken(
        request.cookies.get(MODEL_GATE_UNLOCKED_COOKIE)?.value,
      );
      if (!modelGateUnlocked) {
        // Authenticated cloud-sync (`usr_*`) sessions stay allowed; only verify
        // when the presented cookie actually carries the `usr_` prefix so
        // unauthenticated callers never mint an anonymous session here.
        if (presentedCookie.startsWith('usr_')) {
          const candidate = await getChatAssetSession(request);
          if (candidate.id.startsWith('usr_')) {
            preResolvedUserSession = candidate;
          }
        }
        lockedAnonymous = !preResolvedUserSession;
      }
    }

    const limited = await readLimitedText(
      request,
      lockedAnonymous ? LOCKED_CONTROL_MAX_BODY_BYTES : CHAT_ASSET_MAX_BODY_BYTES,
    );
    if ('tooLarge' in limited) {
      return lockedAnonymous ? modelGateLockedResponse() : tooLargeResponse();
    }
    let body: Record<string, unknown> = {};
    try {
      const parsed = limited.text ? JSON.parse(limited.text) : {};
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      body = {};
    }

    if (body.action === 'clear-session') {
      const response = NextResponse.json({ ok: true });
      clearChatAssetSession(response, request);
      return response;
    }

    if (lockedAnonymous) {
      return modelGateLockedResponse();
    }

    const image = typeof body.image === 'string' ? body.image : '';
    const url = typeof body.url === 'string' ? body.url : '';
    const session = preResolvedUserSession ?? await getChatAssetSession(request);
    // When the presented cookie is absent or fails validation, a fresh
    // anonymous session was just minted — cap mints per IP so dropping the
    // cookie cannot rotate into unbounded fresh session dirs. Existing
    // (valid) sessions are unaffected: their cookie echoes back unchanged.
    if (presentedCookie !== session.cookieValue
      && !checkRateLimit(`asset-session:${ip}`, CHAT_ASSET_SESSION_MINT_LIMIT, CHAT_ASSET_SESSION_MINT_WINDOW_MS)) {
      return NextResponse.json({ error: 'Too many sessions' }, { status: 429 });
    }
    try {
      const asset = await resolveChatAsset(session.id, image ? { dataUrl: image } : { url });
      const response = NextResponse.json(asset);
      setChatAssetSession(response, session, request);
      return response;
    } catch (error) {
      // Attach the session to error responses too — otherwise every failed
      // upload mints a fresh anonymous session, burning the mint quota and
      // orphaning the user's assets behind a cookie they never received.
      const status = error instanceof ChatAssetStoreFullError ? 429 : 400;
      const response = NextResponse.json(
        { error: (error as Error).message || 'Failed to save chat asset' },
        { status },
      );
      setChatAssetSession(response, session, request);
      return response;
    }
  } catch (error) {
    if (error instanceof ChatAssetStoreFullError) {
      return NextResponse.json({ error: error.message }, { status: 429 });
    }
    return NextResponse.json(
      { error: (error as Error).message || 'Failed to save chat asset' },
      { status: 400 },
    );
  }
}

export async function DELETE(request: NextRequest) {
  if (!checkRateLimit(`asset-del:${clientIp(request)}`, CHAT_ASSET_DELETE_LIMIT, CHAT_ASSET_DELETE_WINDOW_MS)) {
    return NextResponse.json({ error: 'Too many requests' }, { status: 429 });
  }
  // Only delete on-disk files for an existing anonymous session: logged-in
  // `usr_*` directories back cloud-synced chats across devices, so "Clear
  // local data" must clear the browser cookie without wiping shared cloud images.
  const anonymousId = getAnonymousChatAssetSessionId(request);
  if (anonymousId) {
    await clearChatAssets(anonymousId);
  }
  const response = NextResponse.json({ ok: true });
  clearChatAssetSession(response, request);
  return response;
}
