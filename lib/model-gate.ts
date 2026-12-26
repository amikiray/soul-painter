import { createHash, createHmac, randomBytes, timingSafeEqual as nodeTimingSafeEqual } from 'node:crypto';

export const MODEL_GATE_ENABLED_COOKIE = 'model_gate_enabled';
export const MODEL_GATE_UNLOCKED_COOKIE = 'model_gate_unlocked';
// Legacy cookie name kept only so the route can expire it on existing browsers.
export const MODEL_GATE_TAP_COOKIE = 'model_gate_taps';

const DEFAULT_MODEL_GATE_PATTERN = 'SSS';
const MIN_PATTERN_LENGTH = 3;
export const MODEL_GATE_MAX_PRESSES = 16;
const DEFAULT_LONG_PRESS_MS = 450;
const MIN_LONG_PRESS_MS = 200;
const MAX_LONG_PRESS_MS = 2_000;
const MAX_SINGLE_PRESS_MS = 10_000;
const DEFAULT_UNLOCK_MAX_AGE_DAYS = 7;
const MIN_UNLOCK_MAX_AGE_DAYS = 1;
const MAX_UNLOCK_MAX_AGE_DAYS = 30;
const DEFAULT_FAIL_LIMIT = 3;
const MIN_FAIL_LIMIT = 1;
const MAX_FAIL_LIMIT = 20;
const DEFAULT_FAIL_WINDOW_MIN = 60;
const MIN_FAIL_WINDOW_MIN = 5;
const MAX_FAIL_WINDOW_MIN = 1440;
export const MODEL_GATE_UNLOCK_MAX_AGE_SEC = DEFAULT_UNLOCK_MAX_AGE_DAYS * 24 * 60 * 60;

export const MODEL_GATE_MESSAGES = [
  '模型今天在午睡，熟悉这里的人知道怎么把它叫醒。',
  '服务当前处于休眠状态，请先完成访问确认。',
  '服务器说需要一点熟人确认，完成后再继续。',
  '模型把门轻轻带上了，确认身份后再来。',
  '今天的接入姿势不太传统，确认身份后再继续。',
  '模型正在装酷，完成熟人确认后它才愿意上班。',
] as const;

export function getRandomModelGateMessage() {
  return MODEL_GATE_MESSAGES[Math.floor(Math.random() * MODEL_GATE_MESSAGES.length)] || MODEL_GATE_MESSAGES[0];
}

function clampEnvInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt((raw || '').trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function getModelGateUnlockMaxAgeSec(): number {
  const days = clampEnvInt(
    process.env.MODEL_GATE_UNLOCK_MAX_AGE_DAYS,
    DEFAULT_UNLOCK_MAX_AGE_DAYS,
    MIN_UNLOCK_MAX_AGE_DAYS,
    MAX_UNLOCK_MAX_AGE_DAYS,
  );
  return days * 24 * 60 * 60;
}

export function getModelGateLongPressMs(): number {
  return clampEnvInt(
    process.env.MODEL_GATE_LONG_PRESS_MS,
    DEFAULT_LONG_PRESS_MS,
    MIN_LONG_PRESS_MS,
    MAX_LONG_PRESS_MS,
  );
}

export function getModelGateFailLimit(): number {
  return clampEnvInt(
    process.env.MODEL_GATE_FAIL_LIMIT,
    DEFAULT_FAIL_LIMIT,
    MIN_FAIL_LIMIT,
    MAX_FAIL_LIMIT,
  );
}

export function getModelGateFailWindowMs(): number {
  const minutes = clampEnvInt(
    process.env.MODEL_GATE_FAIL_WINDOW_MIN,
    DEFAULT_FAIL_WINDOW_MIN,
    MIN_FAIL_WINDOW_MIN,
    MAX_FAIL_WINDOW_MIN,
  );
  return minutes * 60 * 1000;
}

/** Parse MODEL_GATE_PATTERN (e.g. "S,S,L,S" or "SSLS") into canonical uppercase steps. */
export function parseModelGatePattern(raw: string | undefined): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return DEFAULT_MODEL_GATE_PATTERN;
  const compact = trimmed.replace(/[\s,;_-]+/g, '').toUpperCase();
  if (!/^[SL]+$/.test(compact)) return DEFAULT_MODEL_GATE_PATTERN;
  if (compact.length < MIN_PATTERN_LENGTH || compact.length > MODEL_GATE_MAX_PRESSES) {
    return DEFAULT_MODEL_GATE_PATTERN;
  }
  return compact;
}

export function getModelGatePattern(): string {
  return parseModelGatePattern(process.env.MODEL_GATE_PATTERN);
}

/** Classify a raw client press-duration array (ms) into an S/L sequence. */
export function classifyModelGatePresses(
  presses: unknown,
  longPressMs = getModelGateLongPressMs(),
): string | null {
  if (!Array.isArray(presses)) return null;
  if (presses.length === 0 || presses.length > MODEL_GATE_MAX_PRESSES) return null;

  let sequence = '';
  for (const duration of presses) {
    if (typeof duration !== 'number' || !Number.isFinite(duration)) return null;
    if (duration < 1 || duration > MAX_SINGLE_PRESS_MS) return null;
    sequence += duration >= longPressMs ? 'L' : 'S';
  }
  return sequence;
}

/** Constant-time check against the server-only MODEL_GATE_PATTERN. */
export function verifyModelGateGesture(presses: unknown): boolean {
  const candidate = classifyModelGatePresses(presses);
  if (!candidate) return false;
  const expected = getModelGatePattern();
  // Hash both strings to fixed length so timingSafeEqual reveals neither
  // pattern length nor matching prefix length.
  const actualHash = createHash('sha256').update(candidate).digest();
  const expectedHash = createHash('sha256').update(expected).digest();
  return nodeTimingSafeEqual(actualHash, expectedHash);
}

// Per-process fallback pinned on globalThis so separate Next.js route chunks
// share one signing secret when no env secret is configured.
const globalForModelGate = globalThis as typeof globalThis & {
  __soulPainterModelGateFallbackSecret?: string;
};

function getModelGateSecret(): string {
  const configured = (
    process.env.MODEL_GATE_SECRET
    || process.env.SERVER_ACCESS_TOKEN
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
  if (age < 0 || age > getModelGateUnlockMaxAgeSec()) return false;

  const payload = `v1.${issuedAt}`;
  const expected = signModelGatePayload(payload);
  return safeEqualHex(expected, parts[2]);
}
