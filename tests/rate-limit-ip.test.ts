import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkRateLimit, clientIp, isRateLimited } from '@/lib/rate-limit';

function requestWithHeaders(headers: Record<string, string>) {
  return { headers: new Headers(headers) };
}

describe('clientIp', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('ignores forwarded headers without a declared trusted proxy', () => {
    // Without TRUST_PROXY the headers are attacker-controlled: honoring them
    // would mint a fresh rate-limit bucket per request.
    vi.stubEnv('TRUST_PROXY', '');
    expect(clientIp(requestWithHeaders({
      'x-forwarded-for': '1.2.3.4',
      'x-real-ip': '5.6.7.8',
    }))).toBe('direct');
  });

  it('uses the rightmost X-Forwarded-For entry behind a trusted proxy', () => {
    // nginx appends the real client IP at the right end; earlier entries are
    // client-supplied and spoofable.
    vi.stubEnv('TRUST_PROXY', '1');
    expect(clientIp(requestWithHeaders({
      'x-forwarded-for': '9.9.9.9, 8.8.8.8, 1.2.3.4',
    }))).toBe('1.2.3.4');
  });

  it('accepts TRUST_PROXY=on and padded truthy values', () => {
    vi.stubEnv('TRUST_PROXY', ' on ');
    expect(clientIp(requestWithHeaders({ 'x-forwarded-for': '2.3.4.5' }))).toBe('2.3.4.5');
    vi.stubEnv('TRUST_PROXY', ' 1 ');
    expect(clientIp(requestWithHeaders({ 'x-forwarded-for': '3.4.5.6' }))).toBe('3.4.5.6');
  });

  it('falls back to X-Real-IP then a shared unknown bucket when trusted', () => {
    vi.stubEnv('TRUST_PROXY', 'true');
    expect(clientIp(requestWithHeaders({ 'x-real-ip': '10.0.0.1' }))).toBe('10.0.0.1');
    expect(clientIp(requestWithHeaders({}))).toBe('unknown');
  });

  it('normalizes IPv6 spellings into one bucket', () => {
    vi.stubEnv('TRUST_PROXY', '1');
    expect(clientIp(requestWithHeaders({ 'x-forwarded-for': '[::1]' }))).toBe('::1');
    expect(clientIp(requestWithHeaders({ 'x-forwarded-for': '::1' }))).toBe('::1');
  });
});

describe('rate-limit bucket TTL & LRU retention', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not evict live 1-hour buckets during 1-minute sweeps', () => {
    vi.useFakeTimers();
    const hourKey = 'test-hour-bucket-ttl';
    expect(checkRateLimit(hourKey, 1, 60 * 60 * 1000)).toBe(true);
    expect(checkRateLimit(hourKey, 1, 60 * 60 * 1000)).toBe(false);

    // Fill the table to the exact cap (1 + 9_999 = 10_000) with 1-minute keys,
    // then let them expire while hourKey still has 58 minutes remaining.
    for (let i = 0; i < 9_999; i += 1) {
      checkRateLimit(`flood-min:${i}`, 10, 60_000);
    }
    vi.advanceTimersByTime(2 * 60 * 1000);
    // Triggers sweepExpired (> 10_000 keys): expired 1-min buckets are pruned,
    // while the still-live 1-hour bucket survives.
    checkRateLimit('trigger-sweep', 10, 60_000);
    expect(isRateLimited(hourKey, 1, 60 * 60 * 1000)).toBe(true);
  });

  it('refreshes LRU recency on repeated hits so active rate-limited keys survive overflow', () => {
    vi.useFakeTimers();
    const attackerKey = 'test-active-attacker';
    expect(checkRateLimit(attackerKey, 1, 60_000)).toBe(true);
    for (let i = 0; i < 5_000; i += 1) {
      checkRateLimit(`idle-a:${i}`, 10, 60_000);
    }
    // Re-hit attackerKey — must move it to MRU end so overflow evicts idle-a:* first.
    expect(checkRateLimit(attackerKey, 1, 60_000)).toBe(false);
    for (let i = 0; i < 5_100; i += 1) {
      checkRateLimit(`idle-b:${i}`, 10, 60_000);
    }
    expect(isRateLimited(attackerKey, 1, 60_000)).toBe(true);
  });
});
