import { createHmac, randomBytes, timingSafeEqual as nodeTimingSafeEqual } from 'node:crypto';

export const MODEL_GATE_VERSION_TAPS = 3;
export const MODEL_GATE_ENABLED_COOKIE = 'model_gate_enabled';
export const MODEL_GATE_UNLOCKED_COOKIE = 'model_gate_unlocked';
export const MODEL_GATE_TAP_COOKIE = 'model_gate_taps';
export const MODEL_GATE_UNLOCK_MAX_AGE_SEC = 20 * 24 * 60 * 60;

export const MODEL_GATE_MESSAGES = [
  '模型今天在午睡，熟悉这里的人知道怎么把它叫醒。',
  '访问口令暂时失踪了，看看标题栏，也许它留了暗号。',
  '服务器说需要一点熟人确认，完成后再继续。',
  '模型把门轻轻带上了，先完成标题栏的小确认。',
  '今天的接入姿势不太传统，确认身份后再继续。',
  '模型正在装酷，完成熟人小动作后它才愿意上班。',
] as const;

export function getRandomModelGateMessage() {
  return MODEL_GATE_MESSAGES[Math.floor(Math.random() * MODEL_GATE_MESSAGES.length)] || MODEL_GATE_MESSAGES[0];
}

// Per-process fallback pinned on globalThis so separate Next.js route chunks
// share one signing secret when no env secret is configured.
const globalForModelGate = globalThis as typeof globalThis & {
  __soulPainterModelGateFallbackSecret?: string;
};

function getModelGateSecret(): string {
  const configured = (
    process.env.MODEL_GATE_SECRET
    || process.env.DEFAULT_API_KEY
    || process.env.DEFAULT_CHAT_API_KEY
    || process.env.DEFAULT_CLAUDE_API_KEY
    || ''
  ).trim();
  if (configured) return `model-gate:${configured}`;
  globalForModelGate.__soulPainterModelGateFallbackSecret ??= randomBytes(32).toString('hex');
  return `model-gate:${globalForModelGate.__soulPainterModelGateFallbackSecret}`;
}

function signModelGatePayload(payload: string): string {
  return createHmac('sha256', getModelGateSecret())
    .update(payload)
    .digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  if (!/^[a-f0-9]+$/i.test(a) || !/^[a-f0-9]+$/i.test(b) || a.length !== b.length) return false;
  return nodeTimingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

export async function createModelGateUnlockToken(now = Date.now()): Promise<string> {
  const issuedAt = Math.floor(now / 1000);
  const payload = `v1.${issuedAt}`;
  const signature = signModelGatePayload(payload);
  return `${payload}.${signature}`;
}

export async function verifyModelGateUnlockToken(
  token: string | undefined | null,
  now = Date.now(),
): Promise<boolean> {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return false;
  // Reject non-canonical numbers like `1e9` or `001700000000`.
  if (!/^[1-9]\d*$/.test(parts[1])) return false;

  const issuedAt = Number(parts[1]);
  if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0) return false;

  const age = Math.floor(now / 1000) - issuedAt;
  if (age < 0 || age > MODEL_GATE_UNLOCK_MAX_AGE_SEC) return false;

  const payload = `v1.${issuedAt}`;
  const expected = signModelGatePayload(payload);
  return safeEqualHex(expected, parts[2]);
}
