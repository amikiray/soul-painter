import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import type { ChatMessage, ChatReferenceImage, ChatSession, ChatSyncTombstone, ChatTurnSnapshot } from '@/contexts/ChatContext';
import type { ImageHit } from '@/types';
import { CHAT_MESSAGES_MAX, CHAT_SESSIONS_MAX } from '@/lib/constants';
import {
  isPlaceholderSession,
  normalizeStoredSessions,
  normalizeSyncTombstones,
  createEmptySession,
} from '@/lib/storage/chat-normalize';
import { prepareSessionsForStorage, type ChatSyncAuth } from '@/lib/storage/chat-store';
import { buildIncrementalSyncPayload, syncEntityStamp } from '@/lib/storage/chat-sync-delta';
import { clearLocalDataClearedMarker, isLocalDataCleared } from '@/lib/local-data-cleared';
import { resetChatAssetResolveCache } from '@/lib/chat-asset-client';

const CHAT_SYNC_CLOCK_SKEW_MS = 60_000;

export interface ChatSyncResponse {
  ok?: boolean;
  sessions?: unknown;
  activeSessionId?: string;
  tombstones?: unknown;
  updatedAt?: number;
  serverNow?: number;
  username?: string;
  assetMigrationWarning?: string;
  truncated?: boolean;
  quotaExceeded?: boolean;
  error?: string;
}

export interface ChatSyncSnapshot {
  sessions: ChatSession[];
  memorySessions: ChatSession[];
  activeSessionId: string;
  tombstones: ChatSyncTombstone[];
}

export interface ChatSyncResult {
  updatedAt: number;
  applied: boolean;
  username?: string;
  assetMigrationWarning?: string;
  truncated?: boolean;
  quotaExceeded?: boolean;
}

interface UseChatSyncParams {
  sessions: ChatSession[];
  activeSessionId: string;
  syncTombstones: ChatSyncTombstone[];
  localMutationRevisionRef: MutableRefObject<number>;
  setSessions: (sessions: ChatSession[]) => void;
  setSyncTombstones: (value: ChatSyncTombstone[] | ((prev: ChatSyncTombstone[]) => ChatSyncTombstone[])) => void;
  setActiveSessionId: (id: string) => void;
  setStatusText: (text: string) => void;
  setStatusType: (type: '' | 'ok' | 'err' | 'warn') => void;
}

function tombstoneKey(tombstone: ChatSyncTombstone) {
  return `${tombstone.type}:${tombstone.sessionId || ''}:${tombstone.id}`;
}

// The synced copy of a tombstoned entity carrying a newer stamp means the
// entity was recreated server-side after the delete — resurrection wins and
// the local tombstone is dropped.
function tombstoneResurrectedBy(tombstone: ChatSyncTombstone, incoming: ChatSession[]): boolean {
  const session = tombstone.type === 'session'
    ? incoming.find((s) => s.id === tombstone.id)
    : incoming.find((s) => s.id === tombstone.sessionId);
  if (!session) return false;
  if (tombstone.type === 'session') return syncEntityStamp(session) > tombstone.deletedAt;
  const message = session.messages.find((m) => m.id === tombstone.id);
  return !!message && syncEntityStamp(message) > tombstone.deletedAt;
}

export function mergeSyncTombstoneLists(
  local: ChatSyncTombstone[],
  incoming: ChatSyncTombstone[],
  incomingSessions?: ChatSession[],
  serverNow?: number,
): ChatSyncTombstone[] {
  const incomingByKey = new Map(incoming.map((t) => [tombstoneKey(t), t]));
  // When serverNow is available, bound skew against the server's clock so a
  // fast-clock client whose tombstone was clamped to serverNow+60s does not
  // stay syncDirty forever.
  const maxValidStamp = typeof serverNow === 'number' && Number.isFinite(serverNow)
    ? serverNow + CHAT_SYNC_CLOCK_SKEW_MS
    : Date.now();
  const retained = local
    .filter((t) => !incomingSessions || !tombstoneResurrectedBy(t, incomingSessions))
    .filter((t) => t.syncDirty === true || !incomingByKey.has(tombstoneKey(t)))
    .map((t) => {
      const echoed = incomingByKey.get(tombstoneKey(t));
      if (!echoed || t.syncDirty !== true) return t;
      return { ...t, syncDirty: t.deletedAt > echoed.deletedAt && t.deletedAt <= maxValidStamp };
    });
  const merged = normalizeSyncTombstones([...retained, ...incoming]);
  // Message tombstones under a session tombstone are subsumed — the session
  // delete removes them anyway, and the server never echoes them back (the
  // session is skipped in its echo), so they would re-push forever.
  const deletedSessionIds = new Set(
    merged.filter((t) => t.type === 'session').map((t) => t.id),
  );
  return merged.filter((t) => t.type !== 'message' || !t.sessionId || !deletedSessionIds.has(t.sessionId));
}

// A synced image has no stable id — pair it with the local copy by value:
// the asset url for uploaded images, or the exact dataUrl for inline ones.
// Index-based pairing would graft a dataUrl onto an unrelated image whenever
// the server omitted an un-uploaded local entry and shifted the positions.
function imageMergeKey(image: ImageHit): string | null {
  if (image.url) return `u:${image.url}`;
  if (image.dataUrl) return `d:${image.dataUrl}`;
  return null;
}

function mergeSyncedImages(synced: ImageHit[], local: ImageHit[]): ImageHit[] {
  const pool = new Map<string, ImageHit[]>();
  for (const candidate of local) {
    const key = imageMergeKey(candidate);
    if (!key) continue;
    const bucket = pool.get(key);
    if (bucket) bucket.push(candidate);
    else pool.set(key, [candidate]);
  }
  const take = (key: string | null) => {
    if (!key) return undefined;
    const bucket = pool.get(key);
    const hit = bucket?.shift();
    if (bucket && bucket.length === 0) pool.delete(key);
    return hit;
  };

  const merged = synced.map((image) => {
    const localImage = take(imageMergeKey(image));
    if (!localImage) return image;
    return {
      ...image,
      dataUrl: image.dataUrl ?? localImage.dataUrl,
      url: image.url ?? localImage.url,
    };
  });
  // Un-uploaded local-only images (dataUrl, no url) never reached the server —
  // keep the ones not already matched, in their original relative order.
  for (const candidate of local) {
    if (candidate.url || !candidate.dataUrl) continue;
    if (take(imageMergeKey(candidate))) merged.push(candidate);
  }
  return merged;
}

function mergeSyncedRequest(synced: ChatTurnSnapshot | undefined, local: ChatTurnSnapshot | undefined) {
  if (!synced) return local;
  if (!local) return synced;
  const pool = new Map<string, ChatReferenceImage[]>();
  for (const reference of local.referenceImages) {
    const key = imageMergeKey(reference.image);
    if (!key) continue;
    const bucket = pool.get(key);
    if (bucket) bucket.push(reference);
    else pool.set(key, [reference]);
  }
  const take = (key: string | null) => {
    if (!key) return undefined;
    const bucket = pool.get(key);
    const hit = bucket?.shift();
    if (bucket && bucket.length === 0) pool.delete(key);
    return hit;
  };

  const referenceImages = synced.referenceImages.map((reference) => {
    const localReference = take(imageMergeKey(reference.image));
    if (!localReference) return reference;
    return {
      ...reference,
      image: { ...reference.image, dataUrl: reference.image.dataUrl ?? localReference.image.dataUrl },
      mask: reference.mask
        ? { ...reference.mask, dataUrl: reference.mask.dataUrl ?? localReference.mask?.dataUrl }
        : localReference.mask,
    };
  });
  for (const reference of local.referenceImages) {
    if (reference.image.url || !reference.image.dataUrl) continue;
    if (take(imageMergeKey(reference.image))) referenceImages.push(reference);
  }

  return {
    ...synced,
    referenceImages,
  };
}

// Per-message merge: an echoed message with a stamp at least as new as the
// local copy (or clamped from a fast local clock) acknowledges the local
// mutation and clears syncDirty.
function mergeSyncedMessages(
  local: ChatMessage[],
  incoming: ChatMessage[],
  maxValidStamp?: number,
): ChatMessage[] {
  const byId = new Map<string, ChatMessage>(local.map((message) => [message.id, message]));
  for (const synced of incoming) {
    const existing = byId.get(synced.id);
    if (!existing) {
      byId.set(synced.id, synced.syncDirty ? { ...synced, syncDirty: false } : synced);
      continue;
    }
    const existingStamp = syncEntityStamp(existing);
    const syncedStamp = syncEntityStamp(synced);
    const clampedByServer = maxValidStamp !== undefined && existingStamp > maxValidStamp;
    if (syncedStamp < existingStamp && !clampedByServer) continue;
    byId.set(synced.id, {
      ...synced,
      code: synced.code || existing.code,
      serverRunId: synced.serverRunId ?? existing.serverRunId,
      images: mergeSyncedImages(synced.images, existing.images),
      request: mergeSyncedRequest(synced.request, existing.request),
      syncDirty: false,
    });
  }
  return [...byId.values()]
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(-CHAT_MESSAGES_MAX);
}

export function mergeSyncedSessionList(
  local: ChatSession[],
  incoming: ChatSession[],
  tombstones: ChatSyncTombstone[],
  serverNow?: number,
): ChatSession[] {
  const incomingById = new Map<string, ChatSession>(incoming.map((s) => [s.id, s]));
  const maxValidStamp = typeof serverNow === 'number' && Number.isFinite(serverNow)
    ? serverNow + CHAT_SYNC_CLOCK_SKEW_MS
    : undefined;

  const sessionDeletes = new Set<string>();
  const messageDeletes = new Set<string>();
  for (const t of tombstones) {
    if (t.type === 'session') {
      const resurrected = incomingById.get(t.id);
      if (resurrected && syncEntityStamp(resurrected) > t.deletedAt) continue;
      sessionDeletes.add(t.id);
    } else if (t.sessionId) {
      const resurrected = incomingById.get(t.sessionId)?.messages.find((m) => m.id === t.id);
      if (resurrected && syncEntityStamp(resurrected) > t.deletedAt) continue;
      messageDeletes.add(`${t.sessionId}:${t.id}`);
    }
  }

  const byId = new Map<string, ChatSession>();
  for (const s of local) byId.set(s.id, s);
  for (const synced of incoming) {
    const existing = byId.get(synced.id);
    if (!existing) {
      byId.set(synced.id, {
        ...synced,
        syncDirty: false,
        messages: synced.messages
          .map((message) => (message.syncDirty ? { ...message, syncDirty: false } : message))
          .slice(-CHAT_MESSAGES_MAX),
      });
      continue;
    }
    const syncedStamp = syncEntityStamp(synced);
    const existingStamp = syncEntityStamp(existing);
    const clampedByServer = maxValidStamp !== undefined && existingStamp > maxValidStamp;
    const base = (syncedStamp > existingStamp || clampedByServer) ? synced : existing;
    // Manual title always beats non-manual title across devices even when a
    // newer message bumped the non-manual session's updatedAt.
    const preferSyncedTitle = synced.titleSource === 'manual' && existing.titleSource !== 'manual';
    const preferExistingTitle = existing.titleSource === 'manual' && synced.titleSource !== 'manual';
    byId.set(synced.id, {
      ...base,
      ...(preferSyncedTitle ? { title: synced.title, titleSource: 'manual' as const } : {}),
      ...(preferExistingTitle ? { title: existing.title, titleSource: 'manual' as const } : {}),
      updatedAt: clampedByServer ? synced.updatedAt : Math.max(synced.updatedAt, existing.updatedAt),
      syncDirty: !clampedByServer && syncedStamp < existingStamp && existing.syncDirty === true,
      messages: mergeSyncedMessages(existing.messages, synced.messages, maxValidStamp),
    });
  }

  const merged = Array.from(byId.values())
    .filter((s) => !sessionDeletes.has(s.id))
    .map((s) => ({
      ...s,
      messages: s.messages.filter((m) => !messageDeletes.has(`${s.id}:${m.id}`)),
    }))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, CHAT_SESSIONS_MAX);

  return merged.length > 0 ? merged : [createEmptySession()];
}

export function resolveSyncedActiveSessionId(
  sessions: ChatSession[],
  incomingActiveSessionId: string | undefined,
  currentActiveSessionId: string,
): string {
  if (incomingActiveSessionId && sessions.some((s) => s.id === incomingActiveSessionId)) {
    return incomingActiveSessionId;
  }
  // The server dropped/never knew the incoming active id — keep the local one
  // if it still exists, only then fall back to the first merged session.
  if (sessions.some((s) => s.id === currentActiveSessionId)) return currentActiveSessionId;
  return sessions[0]?.id || '';
}

export function useChatSync({
  sessions,
  activeSessionId,
  syncTombstones,
  localMutationRevisionRef,
  setSessions,
  setSyncTombstones,
  setActiveSessionId,
  setStatusText,
  setStatusType,
}: UseChatSyncParams) {
  // Always read latest state from refs across async sync boundaries so an
  // in-flight fetch never merges against stale closures.
  const sessionsRef = useRef(sessions);
  const activeSessionIdRef = useRef(activeSessionId);
  const syncTombstonesRef = useRef(syncTombstones);
  const inFlightSyncRef = useRef<Promise<ChatSyncResult> | null>(null);
  const lastSyncedUsernameRef = useRef('');

  useEffect(() => {
    sessionsRef.current = sessions;
    activeSessionIdRef.current = activeSessionId;
    syncTombstonesRef.current = syncTombstones;
  }, [sessions, activeSessionId, syncTombstones]);

  const getSyncSnapshot = useCallback(async (): Promise<ChatSyncSnapshot> => {
    const currentSessions = sessionsRef.current.slice(0, CHAT_SESSIONS_MAX);
    // Always exclude blank scratch placeholder sessions from cloud sync so
    // clicking "New Chat" doesn't pollute SQLite across devices.
    const sessionsForSync = currentSessions.filter((session) => !isPlaceholderSession(session));
    const { storedSessions, memorySessions } = await prepareSessionsForStorage(sessionsForSync);
    const activeId = activeSessionIdRef.current;
    const activeIsSynced = sessionsForSync.some((session) => session.id === activeId);
    return {
      sessions: storedSessions,
      memorySessions,
      activeSessionId: activeIsSynced ? activeId : '',
      tombstones: syncTombstonesRef.current,
    };
  }, []);

  const applySyncedSessions = useCallback((
    value: unknown,
    nextActiveSessionId?: string,
    tombstones?: unknown,
    applyOptions?: { silent?: boolean; serverNow?: number; preparedMemorySessions?: ChatSession[] },
  ) => {
    // Do not cap before merge/tombstone/sort — mergeSyncedSessionList enforces
    // CHAT_SESSIONS_MAX after reconciling all incoming sessions.
    const incomingSessions = normalizeStoredSessions(value, Infinity);
    const incomingTombstones = normalizeSyncTombstones(tombstones);

    // Merge preparedMemorySessions per message ID (images/request only) so
    // uploaded dataUrls pair by url identity without dropping trailing live
    // pending bot bubbles that prepareSessionsForStorage omitted.
    const preparedBySessionId = new Map(
      (applyOptions?.preparedMemorySessions ?? []).map((session) => [
        session.id,
        new Map(session.messages.map((message) => [message.id, message])),
      ]),
    );
    const currentSessions = sessionsRef.current.map((session) => {
      const preparedMessages = preparedBySessionId.get(session.id);
      if (!preparedMessages) return session;
      return {
        ...session,
        messages: session.messages.map((message) => {
          const prepared = preparedMessages.get(message.id);
          return prepared
            ? { ...message, images: prepared.images, request: prepared.request }
            : message;
        }),
      };
    });

    const mergedTombstones = mergeSyncTombstoneLists(
      syncTombstonesRef.current,
      incomingTombstones,
      incomingSessions,
      applyOptions?.serverNow,
    );
    setSyncTombstones(mergedTombstones);

    const nextSessions = mergeSyncedSessionList(
      currentSessions,
      incomingSessions,
      mergedTombstones,
      applyOptions?.serverNow,
    );
    setSessions(nextSessions);
    setActiveSessionId(resolveSyncedActiveSessionId(nextSessions, nextActiveSessionId, activeSessionIdRef.current));

    if (!applyOptions?.silent) {
      setStatusText('聊天记录已同步');
      setStatusType('ok');
    }
  }, [setSessions, setSyncTombstones, setActiveSessionId, setStatusText, setStatusType]);

  const syncChatHistory = useCallback(async (
    auth: ChatSyncAuth,
    syncOptions?: { silent?: boolean }
  ): Promise<ChatSyncResult> => {
    const run = async (): Promise<ChatSyncResult> => {
      const username = auth.username.trim();
      const secret = auth.secret;
      const clientKnownUpdatedAt = auth.clientKnownUpdatedAt || 0;

      if (!username || secret.length < 4) throw new Error('请输入玩家名和至少 4 位同步密钥');
      const requestRevision = localMutationRevisionRef.current;
      const snapshot = await getSyncSnapshot();

      const incremental = buildIncrementalSyncPayload(
        snapshot.sessions,
        snapshot.tombstones,
        clientKnownUpdatedAt,
      );

      const response = await fetch('/api/chat-sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username,
          secret,
          clientKnownUpdatedAt,
          sessions: incremental.sessions,
          activeSessionId: snapshot.activeSessionId,
          tombstones: incremental.tombstones,
        }),
      });
      const data = await response.json().catch(() => ({} as ChatSyncResponse)) as ChatSyncResponse;
      if (!response.ok || !data.ok) {
        const error = new Error(data.error || 'SYNC FAILED') as Error & { status?: number };
        error.status = response.status;
        throw error;
      }

      // A background silent auto-sync completing after clearAll() must NEVER
      // lift the cleared marker or resurrect wiped sessions.
      if (syncOptions?.silent && isLocalDataCleared()) {
        return { updatedAt: clientKnownUpdatedAt, applied: false, username: data.username || username };
      }
      if (!syncOptions?.silent) {
        clearLocalDataClearedMarker();
      }

      const resolvedUsername = (data.username || username).toLowerCase();
      if (
        (lastSyncedUsernameRef.current && lastSyncedUsernameRef.current !== resolvedUsername)
        || clientKnownUpdatedAt === 0
        || data.assetMigrationWarning
      ) {
        // Account switch, fresh login cookie rotation, or partial migration:
        // flush cached /api/chat-assets/<id> resolves so they re-verify under
        // the current session cookie instead of returning stale 404s.
        resetChatAssetResolveCache();
      }
      lastSyncedUsernameRef.current = resolvedUsername;

      if (localMutationRevisionRef.current !== requestRevision) {
        return {
          updatedAt: clientKnownUpdatedAt,
          applied: false,
          username: data.username || username,
          truncated: data.truncated,
          quotaExceeded: data.quotaExceeded,
        };
      }
      applySyncedSessions(data.sessions, data.activeSessionId, data.tombstones, {
        ...syncOptions,
        serverNow: data.serverNow,
        preparedMemorySessions: snapshot.memorySessions,
      });
      return {
        updatedAt: data.updatedAt ?? Date.now(),
        applied: true,
        username: data.username || username,
        assetMigrationWarning: data.assetMigrationWarning,
        truncated: data.truncated,
        quotaExceeded: data.quotaExceeded,
      };
    };

    // Single-flight overlapping syncs (e.g. manual login racing auto-sync).
    const previous = inFlightSyncRef.current;
    const current = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(run);
    inFlightSyncRef.current = current;
    try {
      return await current;
    } finally {
      if (inFlightSyncRef.current === current) inFlightSyncRef.current = null;
    }
  }, [getSyncSnapshot, applySyncedSessions, localMutationRevisionRef]);

  return {
    getSyncSnapshot,
    applySyncedSessions,
    syncChatHistory,
  };
}
