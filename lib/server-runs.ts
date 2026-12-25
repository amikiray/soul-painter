import type { ChatMessage, ChatTurnSnapshot } from '@/contexts/ChatContext';
import type { Lang } from '@/lib/i18n';
import type { AppConfig, AppOptions, ImageHit } from '@/types';
import { SERVER_RUN_PENDING_STORAGE_KEY } from '@/lib/constants';

export type ServerRunStatus = 'queued' | 'running' | 'completed' | 'failed' | 'canceled';

export interface ServerRunResult {
  prompt: string;
  images: ImageHit[];
  text: string;
  thinking?: string;
  thinkingDone?: boolean;
  code: string;
  extra: string;
  debugRaw?: string;
  statusText?: string;
  statusType?: '' | 'ok' | 'err' | 'warn';
  generatedTitle?: string;
}

export interface ServerRunCreatePayload {
  id: string;
  accessToken: string;
  sessionId: string;
  userMessageId: string;
  botMessageId: string;
  prompt: string;
  config: AppConfig;
  options: AppOptions;
  request: ChatTurnSnapshot;
  // buildChatMessages only reads these four fields — senders may pass full
  // ChatMessages or the stripped shape (which avoids shipping in-memory
  // image dataUrls inside the submit body).
  historyMessages: Array<Pick<ChatMessage, 'role' | 'prompt' | 'text' | 'extra'>>;
  lang?: Lang;
}

export interface ServerRunRecord extends Omit<ServerRunCreatePayload, 'accessToken'> {
  accessTokenHash: string;
  status: ServerRunStatus;
  result?: ServerRunResult;
  error?: string;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  completedAt?: number;
}

export type ServerRunPublicRecord = Pick<
  ServerRunRecord,
  | 'id'
  | 'sessionId'
  | 'userMessageId'
  | 'botMessageId'
  | 'prompt'
  | 'request'
  | 'status'
  | 'result'
  | 'error'
  | 'createdAt'
  | 'updatedAt'
  | 'startedAt'
  | 'completedAt'
>;

export interface PendingServerRunRef {
  id: string;
  accessToken: string;
  sessionId: string;
  userMessageId: string;
  botMessageId: string;
  createdAt: number;
  /** First time the server reported this run as missing; reset when seen again. */
  missingSince?: number;
  /** Terminal run kept only to pick up a late generatedTitle patch —
   *  not an active run: un-cancelable, never paints a missing-record error. */
  titleOnly?: boolean;
  /** Deadline after which a titleOnly ref is dropped without error. */
  keepUntil?: number;
}

function isPendingServerRunRef(value: unknown): value is PendingServerRunRef {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<PendingServerRunRef>;
  return !!item.id && !!item.accessToken && !!item.sessionId && !!item.userMessageId && !!item.botMessageId;
}

export function createServerRunId() {
  if (typeof crypto !== 'undefined') {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    if (typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    }
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createServerRunAccessToken() {
  return `${createServerRunId()}.${createServerRunId()}`;
}

function stripImageHitDataUrl(image: ImageHit | undefined) {
  if (!image || typeof image !== 'object') return {};
  // Reference image data URLs can be several MB and are re-sent with every
  // poll/SSE payload; the client only needs the stored asset URL to restore.
  // Keep the full hit when no URL exists — {url: undefined} would serialize
  // to {} and break regeneration for refs that never got an asset URL.
  return image.url ? { url: image.url } : { ...image };
}

export function toPublicServerRun(run: ServerRunRecord): ServerRunPublicRecord {
  const request = run.request && Array.isArray(run.request.referenceImages)
    ? {
        ...run.request,
        referenceImages: run.request.referenceImages.map((reference) => {
          const next = { ...reference, image: stripImageHitDataUrl(reference?.image) };
          if (reference?.mask) next.mask = stripImageHitDataUrl(reference.mask);
          else delete next.mask;
          return next;
        }),
      }
    : run.request;
  return {
    id: run.id,
    sessionId: run.sessionId,
    userMessageId: run.userMessageId,
    botMessageId: run.botMessageId,
    prompt: run.prompt,
    request,
    status: run.status,
    result: run.result,
    error: run.error,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
  };
}

export function readPendingServerRuns(): PendingServerRunRef[] {
  if (typeof window === 'undefined') return [];
  try {
    const parsed = JSON.parse(localStorage.getItem(SERVER_RUN_PENDING_STORAGE_KEY) || '[]') as unknown;
    return Array.isArray(parsed) ? parsed.filter(isPendingServerRunRef).slice(-50) : [];
  } catch {
    return [];
  }
}

export function writePendingServerRuns(items: PendingServerRunRef[]) {
  if (typeof window === 'undefined') return;
  const deduped = new Map<string, PendingServerRunRef>();
  for (const item of items) deduped.set(item.id, item);
  try {
    localStorage.setItem(SERVER_RUN_PENDING_STORAGE_KEY, JSON.stringify([...deduped.values()].slice(-50)));
  } catch {
    // ignore
  }
}

export function addPendingServerRun(item: PendingServerRunRef) {
  writePendingServerRuns([...readPendingServerRuns(), { ...item, createdAt: item.createdAt || Date.now() }]);
}

export function removePendingServerRun(runId: string) {
  writePendingServerRuns(readPendingServerRuns().filter((item) => item.id !== runId));
}

export function updatePendingServerRun(id: string, patch: Partial<PendingServerRunRef>) {
  writePendingServerRuns(
    readPendingServerRuns().map((item) => (item.id === id ? { ...item, ...patch } : item)),
  );
}
