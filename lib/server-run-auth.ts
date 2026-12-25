import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextRequest } from 'next/server';
import type { ServerRunRecord } from '@/lib/server-runs';

export function hashRunAccessToken(runId: string, token: string): string {
  return createHash('sha256').update(`${runId}\0${token}`).digest('hex');
}

function safeEqual(value: string, expected: string): boolean {
  const valueBuffer = Buffer.from(value);
  const expectedBuffer = Buffer.from(expected);
  return valueBuffer.length === expectedBuffer.length && timingSafeEqual(valueBuffer, expectedBuffer);
}

export function isAuthorizedRun(run: ServerRunRecord, token: string): boolean {
  return !!token && safeEqual(hashRunAccessToken(run.id, token), run.accessTokenHash);
}

export function assertRunAuthorized(request: NextRequest, run: ServerRunRecord): boolean {
  const token = request.headers.get('x-run-access-token') || '';
  return isAuthorizedRun(run, token);
}
