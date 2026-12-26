import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  classifyModelGatePresses,
  createModelGateUnlockToken,
  getModelGateFailLimit,
  getModelGateFailWindowMs,
  getModelGateLongPressMs,
  getModelGatePattern,
  getModelGateUnlockMaxAgeSec,
  MODEL_GATE_TAP_COOKIE,
  MODEL_GATE_UNLOCKED_COOKIE,
  parseModelGatePattern,
  verifyModelGateGesture,
  verifyModelGateUnlockToken,
} from '@/lib/model-gate';
import { GET as modelGateGet, POST as modelGatePost } from '@/app/api/model-gate/route';
import { POST as chatAssetsPost } from '@/app/api/chat-assets/route';
import { POST as runsPost } from '@/app/api/runs/route';

let ipCounter = 10;
function uniqueIp() {
  ipCounter += 1;
  return `198.51.100.${ipCounter}`;
}

function makeModelGateRequest(
  method: 'GET' | 'POST',
  options: {
    ip?: string;
    body?: unknown;
    cookies?: Record<string, string>;
  } = {},
) {
  const headers = new Headers();
  if (options.ip) headers.set('x-forwarded-for', options.ip);
  if (options.cookies && Object.keys(options.cookies).length > 0) {
    headers.set(
      'cookie',
      Object.entries(options.cookies).map(([k, v]) => `${k}=${v}`).join('; '),
    );
  }
  if (method === 'POST') {
    headers.set('content-type', 'application/json');
  }
  return new NextRequest('https://example.com/api/model-gate', {
    method,
    headers,
    body: method === 'POST' ? JSON.stringify(options.body ?? {}) : undefined,
  });
}

describe('model-gate gesture & token helpers', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('parses comma-delimited and compact S/L patterns and falls back on invalid values', () => {
    expect(parseModelGatePattern('S,S,L,S')).toBe('SSLS');
    expect(parseModelGatePattern(' s - l _ s ; l ')).toBe('SLSL');
    expect(parseModelGatePattern('ssll')).toBe('SSLL');
    expect(parseModelGatePattern('')).toBe('SSS');
    expect(parseModelGatePattern('SS')).toBe('SSS'); // too short (<3)
    expect(parseModelGatePattern('S'.repeat(17))).toBe('SSS'); // too long (>16)
    expect(parseModelGatePattern('S,X,L')).toBe('SSS'); // invalid token
  });

  it('clamps env threshold and unlock max-age safely', () => {
    vi.stubEnv('MODEL_GATE_LONG_PRESS_MS', '50');
    expect(getModelGateLongPressMs()).toBe(200);
    vi.stubEnv('MODEL_GATE_LONG_PRESS_MS', '600');
    expect(getModelGateLongPressMs()).toBe(600);
    vi.stubEnv('MODEL_GATE_LONG_PRESS_MS', '99999');
    expect(getModelGateLongPressMs()).toBe(2000);

    vi.stubEnv('MODEL_GATE_UNLOCK_MAX_AGE_DAYS', '0');
    expect(getModelGateUnlockMaxAgeSec()).toBe(1 * 24 * 60 * 60);
    vi.stubEnv('MODEL_GATE_UNLOCK_MAX_AGE_DAYS', '5');
    expect(getModelGateUnlockMaxAgeSec()).toBe(5 * 24 * 60 * 60);
    vi.stubEnv('MODEL_GATE_UNLOCK_MAX_AGE_DAYS', '99');
    expect(getModelGateUnlockMaxAgeSec()).toBe(30 * 24 * 60 * 60);

    vi.stubEnv('MODEL_GATE_FAIL_LIMIT', '0');
    expect(getModelGateFailLimit()).toBe(1);
    vi.stubEnv('MODEL_GATE_FAIL_LIMIT', '4');
    expect(getModelGateFailLimit()).toBe(4);
    vi.stubEnv('MODEL_GATE_FAIL_LIMIT', '99');
    expect(getModelGateFailLimit()).toBe(20);

    vi.stubEnv('MODEL_GATE_FAIL_WINDOW_MIN', '1');
    expect(getModelGateFailWindowMs()).toBe(5 * 60 * 1000);
    vi.stubEnv('MODEL_GATE_FAIL_WINDOW_MIN', '45');
    expect(getModelGateFailWindowMs()).toBe(45 * 60 * 1000);
  });

  it('classifies press durations and rejects malformed inputs', () => {
    expect(classifyModelGatePresses([80, 449, 450, 900], 450)).toBe('SSLL');
    expect(classifyModelGatePresses([])).toBeNull();
    expect(classifyModelGatePresses('SSLS')).toBeNull();
    expect(classifyModelGatePresses([0, 100, 100])).toBeNull();
    expect(classifyModelGatePresses([-10, 100, 100])).toBeNull();
    expect(classifyModelGatePresses([100, Number.NaN, 100])).toBeNull();
    expect(classifyModelGatePresses([100, 15_000, 100])).toBeNull();
    expect(classifyModelGatePresses(Array(17).fill(100))).toBeNull();
  });

  it('verifies gestures against server-only MODEL_GATE_PATTERN', () => {
    vi.stubEnv('MODEL_GATE_PATTERN', 'S,S,L,S,L');
    vi.stubEnv('MODEL_GATE_LONG_PRESS_MS', '400');
    expect(getModelGatePattern()).toBe('SSLSL');

    expect(verifyModelGateGesture([90, 120, 520, 80, 610])).toBe(true);
    expect(verifyModelGateGesture([90, 120, 399, 80, 610])).toBe(false);
    expect(verifyModelGateGesture([90, 120, 520, 80])).toBe(false);
    expect(verifyModelGateGesture([520, 120, 520, 80, 610])).toBe(false);
  });

  it('verifies unlock token TTL and rejects expired or tampered tokens', async () => {
    vi.stubEnv('MODEL_GATE_SECRET', 'unit-test-secret-1');
    vi.stubEnv('MODEL_GATE_UNLOCK_MAX_AGE_DAYS', '3');

    const issuedAtMs = 1_700_000_000_000;
    const token = await createModelGateUnlockToken(issuedAtMs);
    expect(await verifyModelGateUnlockToken(token, issuedAtMs + 60_000)).toBe(true);
    expect(await verifyModelGateUnlockToken(token, issuedAtMs + 4 * 24 * 60 * 60 * 1000)).toBe(false);
    expect(await verifyModelGateUnlockToken(`${token.slice(0, -1)}0`, issuedAtMs + 60_000)).toBe(false);
  });
});

describe('/api/model-gate route security', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('blocks legacy forged model_gate_taps cookie + action=tap bypass and expires legacy cookie', async () => {
    vi.stubEnv('TRUST_PROXY', '1');
    vi.stubEnv('MODEL_GATE_ENABLED', 'true');
    vi.stubEnv('MODEL_GATE_SECRET', 'route-test-secret');
    vi.stubEnv('MODEL_GATE_PATTERN', 'S,S,L,S');

    const ip = uniqueIp();
    const res = await modelGatePost(makeModelGateRequest('POST', {
      ip,
      body: { action: 'tap' },
      cookies: { [MODEL_GATE_TAP_COOKIE]: '2' },
    }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: true, unlocked: false });
    expect(res.cookies.get(MODEL_GATE_UNLOCKED_COOKIE)).toBeUndefined();
    expect(res.cookies.get(MODEL_GATE_TAP_COOKIE)?.maxAge).toBe(0);
  });

  it('unlocks on matching press rhythm and verifies signed cookie on GET', async () => {
    vi.stubEnv('TRUST_PROXY', '1');
    vi.stubEnv('MODEL_GATE_ENABLED', 'true');
    vi.stubEnv('MODEL_GATE_SECRET', 'route-test-secret');
    vi.stubEnv('MODEL_GATE_PATTERN', 'S,L,S,L');
    vi.stubEnv('MODEL_GATE_LONG_PRESS_MS', '450');

    const ip = uniqueIp();
    const res = await modelGatePost(makeModelGateRequest('POST', {
      ip,
      body: { action: 'verify', presses: [100, 550, 90, 700] },
    }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: true, unlocked: true });
    const cookie = res.cookies.get(MODEL_GATE_UNLOCKED_COOKIE);
    expect(cookie?.value).toBeTruthy();
    expect(cookie?.httpOnly).toBe(true);

    const getRes = await modelGateGet(makeModelGateRequest('GET', {
      ip,
      cookies: { [MODEL_GATE_UNLOCKED_COOKIE]: cookie!.value },
    }));
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({ enabled: true, unlocked: true, message: '' });
  });

  it('silently locks out an IP after 3 failed guesses even when the 4th guess is correct', async () => {
    vi.stubEnv('TRUST_PROXY', '1');
    vi.stubEnv('MODEL_GATE_ENABLED', 'true');
    vi.stubEnv('MODEL_GATE_SECRET', 'route-test-secret');
    vi.stubEnv('MODEL_GATE_PATTERN', 'S,S,L,S');

    const ip = uniqueIp();
    for (let i = 0; i < 3; i += 1) {
      const miss = await modelGatePost(makeModelGateRequest('POST', {
        ip,
        body: { action: 'verify', presses: [80, 80, 80, 80] },
      }));
      expect(miss.status).toBe(200);
      expect(await miss.json()).toEqual({ enabled: true, unlocked: false });
      expect(miss.cookies.get(MODEL_GATE_UNLOCKED_COOKIE)).toBeUndefined();
    }

    // 4th attempt uses the true secret pattern — must stay silently rejected.
    const lockedAttempt = await modelGatePost(makeModelGateRequest('POST', {
      ip,
      body: { action: 'verify', presses: [80, 80, 600, 80] },
    }));
    expect(lockedAttempt.status).toBe(200);
    expect(await lockedAttempt.json()).toEqual({ enabled: true, unlocked: false });
    expect(lockedAttempt.cookies.get(MODEL_GATE_UNLOCKED_COOKIE)).toBeUndefined();
  });

  it('clears gate cookies on action=clear', async () => {
    vi.stubEnv('TRUST_PROXY', '1');
    vi.stubEnv('MODEL_GATE_ENABLED', 'true');
    vi.stubEnv('MODEL_GATE_SECRET', 'route-test-secret');

    const token = await createModelGateUnlockToken();
    const res = await modelGatePost(makeModelGateRequest('POST', {
      ip: uniqueIp(),
      body: { action: 'clear' },
      cookies: { [MODEL_GATE_UNLOCKED_COOKIE]: token },
    }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ enabled: true, unlocked: false });
    expect(res.cookies.get(MODEL_GATE_UNLOCKED_COOKIE)?.maxAge).toBe(0);
  });
});

describe('/api/chat-assets model-gate protection', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('blocks anonymous image uploads when model gate is locked while allowing clear-session', async () => {
    vi.stubEnv('TRUST_PROXY', '1');
    vi.stubEnv('MODEL_GATE_ENABLED', 'true');
    vi.stubEnv('MODEL_GATE_SECRET', 'asset-gate-test-secret');

    const ip = uniqueIp();
    const blockedReq = new NextRequest('https://example.com/api/chat-assets', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': ip,
      },
      body: JSON.stringify({ url: 'https://example.com/test.png' }),
    });
    const blockedRes = await chatAssetsPost(blockedReq);
    expect(blockedRes.status).toBe(418);
    expect(await blockedRes.json()).toMatchObject({ code: 'model_gate_locked' });

    const clearReq = new NextRequest('https://example.com/api/chat-assets', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': ip,
      },
      body: JSON.stringify({ action: 'clear-session' }),
    });
    const clearRes = await chatAssetsPost(clearReq);
    expect(clearRes.status).toBe(200);
    expect(await clearRes.json()).toEqual({ ok: true });

    // Oversized locked upload must be rejected immediately with 418 under the
    // tiny control-action body cap (not buffered up to 11MB).
    const hugeReq = new NextRequest('https://example.com/api/chat-assets', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': ip,
      },
      body: JSON.stringify({ image: `data:image/png;base64,${'A'.repeat(10_000)}` }),
    });
    const hugeRes = await chatAssetsPost(hugeReq);
    expect(hugeRes.status).toBe(418);
    expect(await hugeRes.json()).toMatchObject({ code: 'model_gate_locked' });
  });
});

describe('/api/runs model-gate pre-body cap', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('caps locked bodies and blocks non-query payloads with 418 while allowing status queries', async () => {
    vi.stubEnv('TRUST_PROXY', '1');
    vi.stubEnv('MODEL_GATE_ENABLED', 'true');
    vi.stubEnv('MODEL_GATE_SECRET', 'runs-gate-test-secret');

    const ip = uniqueIp();
    const oversizedReq = new NextRequest('https://example.com/api/runs', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': ip,
      },
      body: JSON.stringify({ pad: 'x'.repeat(70_000) }),
    });
    const oversizedRes = await runsPost(oversizedReq);
    expect(oversizedRes.status).toBe(418);
    expect(await oversizedRes.json()).toMatchObject({ error: { code: 'model_gate_locked' } });

    const queryReq = new NextRequest('https://example.com/api/runs', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': ip,
      },
      body: JSON.stringify({ action: 'query', items: [] }),
    });
    const queryRes = await runsPost(queryReq);
    expect(queryRes.status).toBe(200);
    expect(await queryRes.json()).toEqual({ ok: true, runs: [] });
  });
});
