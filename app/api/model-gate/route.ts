import { NextRequest, NextResponse } from 'next/server';
import {
  createModelGateUnlockToken,
  getModelGateUnlockMaxAgeSec,
  getRandomModelGateMessage,
  MODEL_GATE_ENABLED_COOKIE,
  MODEL_GATE_TAP_COOKIE,
  MODEL_GATE_UNLOCKED_COOKIE,
  verifyModelGateGesture,
  verifyModelGateUnlockToken,
} from '@/lib/model-gate';
import { isModelGateEnabled } from '@/lib/model-gate-env';
import { shouldUseSecureCookie } from '@/lib/chat-asset-session';
import { readLimitedText } from '@/lib/limited-body';
import { checkRateLimit, clientIp, isRateLimited } from '@/lib/rate-limit';

// Node runtime: shouldUseSecureCookie lives with the other cookie helpers which
// use node:crypto and Prisma.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Outer HTTP flood caps per IP per minute.
const MODEL_GATE_GET_RATE_LIMIT = 60;
const MODEL_GATE_POST_RATE_LIMIT = 30;
const MODEL_GATE_RATE_WINDOW_MS = 60_000;

// Silent anti-brute-force lockout for failed gesture verifications.
const MODEL_GATE_FAIL_LIMIT = 5;
const MODEL_GATE_FAIL_WINDOW_MS = 30 * 60 * 1000;

function cookieOptions(request: NextRequest, maxAge = getModelGateUnlockMaxAgeSec()) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: shouldUseSecureCookie(request),
    path: '/',
    maxAge,
  };
}

function clearGateCookies(response: NextResponse, request: NextRequest) {
  response.cookies.set(MODEL_GATE_ENABLED_COOKIE, '', cookieOptions(request, 0));
  response.cookies.set(MODEL_GATE_TAP_COOKIE, '', cookieOptions(request, 0));
  response.cookies.set(MODEL_GATE_UNLOCKED_COOKIE, '', cookieOptions(request, 0));
}

function expireLegacyCookies(response: NextResponse, request: NextRequest) {
  if (request.cookies.has(MODEL_GATE_TAP_COOKIE)) {
    response.cookies.set(MODEL_GATE_TAP_COOKIE, '', cookieOptions(request, 0));
  }
  if (request.cookies.has(MODEL_GATE_ENABLED_COOKIE)) {
    response.cookies.set(MODEL_GATE_ENABLED_COOKIE, '', cookieOptions(request, 0));
  }
}

async function readGateState(request: NextRequest) {
  const enabled = isModelGateEnabled();
  const unlocked = enabled
    ? await verifyModelGateUnlockToken(request.cookies.get(MODEL_GATE_UNLOCKED_COOKIE)?.value)
    : false;
  return { enabled, unlocked };
}

export async function GET(request: NextRequest) {
  if (!checkRateLimit(`model-gate-get:${clientIp(request)}`, MODEL_GATE_GET_RATE_LIMIT, MODEL_GATE_RATE_WINDOW_MS)) {
    return NextResponse.json({ error: 'Too many requests' }, { status: 429 });
  }
  const current = await readGateState(request);
  const response = NextResponse.json({
    enabled: current.enabled,
    unlocked: current.unlocked,
    message: current.enabled && !current.unlocked ? getRandomModelGateMessage() : '',
  });
  if (!current.enabled) {
    clearGateCookies(response, request);
  } else {
    expireLegacyCookies(response, request);
    if (!current.unlocked && request.cookies.has(MODEL_GATE_UNLOCKED_COOKIE)) {
      response.cookies.set(MODEL_GATE_UNLOCKED_COOKIE, '', cookieOptions(request, 0));
    }
  }
  return response;
}

export async function POST(request: NextRequest) {
  const ip = clientIp(request);
  if (!checkRateLimit(`model-gate:${ip}`, MODEL_GATE_POST_RATE_LIMIT, MODEL_GATE_RATE_WINDOW_MS)) {
    return NextResponse.json({ error: 'Too many requests' }, { status: 429 });
  }
  const limited = await readLimitedText(request, 4096);
  let body = {} as Record<string, unknown>;
  if (!('tooLarge' in limited)) {
    try {
      const parsed = JSON.parse(limited.text || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      // Malformed JSON is treated as an empty action.
    }
  }
  const rawAction = body?.action;
  const action = rawAction === 'verify'
    ? 'verify'
    : rawAction === 'tap'
      ? 'tap'
      : rawAction === 'clear'
        ? 'clear'
        : 'state';
  const current = await readGateState(request);

  if (action === 'verify' || action === 'tap') {
    if (!current.enabled) {
      const response = NextResponse.json({ enabled: false, unlocked: false });
      clearGateCookies(response, request);
      return response;
    }

    if (current.unlocked) {
      const response = NextResponse.json({ enabled: true, unlocked: true });
      expireLegacyCookies(response, request);
      return response;
    }

    const failKey = `model-gate-fail:${ip}`;
    // Silent lockout: once an IP exceeds the failed-attempt budget, do not
    // verify further guesses and return the exact same shape as a miss.
    if (isRateLimited(failKey, MODEL_GATE_FAIL_LIMIT, MODEL_GATE_FAIL_WINDOW_MS)) {
      const response = NextResponse.json({ enabled: true, unlocked: false });
      expireLegacyCookies(response, request);
      return response;
    }

    const matched = action === 'verify' && verifyModelGateGesture(body.presses);
    if (matched) {
      const response = NextResponse.json({ enabled: true, unlocked: true });
      expireLegacyCookies(response, request);
      response.cookies.set(
        MODEL_GATE_UNLOCKED_COOKIE,
        await createModelGateUnlockToken(),
        cookieOptions(request),
      );
      return response;
    }

    checkRateLimit(failKey, MODEL_GATE_FAIL_LIMIT, MODEL_GATE_FAIL_WINDOW_MS);
    const response = NextResponse.json({ enabled: true, unlocked: false });
    expireLegacyCookies(response, request);
    return response;
  }

  if (action === 'clear') {
    const response = NextResponse.json({
      enabled: current.enabled,
      unlocked: false,
    });
    clearGateCookies(response, request);
    return response;
  }

  const response = NextResponse.json({
    enabled: current.enabled,
    unlocked: current.unlocked,
    message: current.enabled && !current.unlocked ? getRandomModelGateMessage() : '',
  });
  if (!current.enabled) {
    clearGateCookies(response, request);
  } else {
    expireLegacyCookies(response, request);
    if (!current.unlocked && request.cookies.has(MODEL_GATE_UNLOCKED_COOKIE)) {
      response.cookies.set(MODEL_GATE_UNLOCKED_COOKIE, '', cookieOptions(request, 0));
    }
  }
  return response;
}
