'use client';

import React, { useState } from 'react';
import { useChat } from '@/contexts/ChatContext';
import { useI18n } from '@/contexts/I18nContext';
import { translateServerMessage, type MsgKey } from '@/lib/i18n';
import { resetChatAssetResolveCache } from '@/lib/chat-asset-client';
import { readSessionSyncAuth } from '@/lib/storage/chat-store';
import { CHAT_SYNC_AUTH_STORAGE_KEY, CHAT_SYNC_SESSION_AUTH_STORAGE_KEY } from '@/lib/constants';
import { useWindowDrag } from '@/hooks/useWindowDrag';
import Modal from './Modal';

interface LoginModalProps {
  open: boolean;
  onClose: () => void;
  onAuthChange?: (username: string) => void;
}

interface StoredSyncAuth {
  username: string;
  syncedAt?: number;
}

type LoginStatusKey =
  | 'loginStatusAutoSync'
  | 'loginStatusSlotFound'
  | 'loginStatusReady'
  | 'loginStatusFillForm'
  | 'loginStatusConnecting'
  | 'loginStatusWarning'
  | 'loginStatusComplete'
  | 'loginStatusQueued'
  | 'loginStatusAuthFailed'
  | 'loginStatusSyncFailed'
  | 'loginStatusSignedOut';

function readStoredAuth(): StoredSyncAuth | null {
  if (typeof window === 'undefined') return null;
  try {
    const parsed = JSON.parse(localStorage.getItem(CHAT_SYNC_AUTH_STORAGE_KEY) || 'null');
    if (!parsed || typeof parsed !== 'object') return null;
    const username = typeof parsed.username === 'string' ? parsed.username : '';
    if (!username) return null;
    return {
      username,
      syncedAt: typeof parsed.syncedAt === 'number' ? parsed.syncedAt : undefined,
    };
  } catch {
    return null;
  }
}

function readInitialSessionAuth(username: string): { secret: string; syncedAt?: number } | null {
  if (typeof window === 'undefined' || !username) return null;
  const auth = readSessionSyncAuth();
  if (!auth || auth.username.toLowerCase() !== username.toLowerCase()) return null;
  return { secret: auth.secret, syncedAt: auth.clientKnownUpdatedAt };
}

function formatSyncTime(value: number | undefined, lang: 'zh' | 'en', t: (key: MsgKey) => string) {
  if (!value) return t('loginNoData');
  try {
    return new Date(value).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US');
  } catch {
    return t('loginUnknown');
  }
}

function loginStatusColor(status: LoginStatusKey) {
  return status === 'loginStatusAuthFailed' || status === 'loginStatusSyncFailed' || status === 'loginStatusFillForm'
    ? 'text-error'
    : 'text-theme-fg';
}

function clearAssetSessionCookie() {
  // Cached resolves point at the old session's asset directory — without a
  // reset they 404 forever after the cookie rotates.
  resetChatAssetResolveCache();
  void fetch('/api/chat-assets', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'clear-session' }),
  }).catch(() => undefined);
}

export default function LoginModal({ open, onClose, onAuthChange }: LoginModalProps) {
  const { syncChatHistory, setStatus } = useChat();
  const { lang, t } = useI18n();
  const { dragStyle, onTitlePointerDown } = useWindowDrag();
  const [initialAuth] = useState(readStoredAuth);
  const [initialSessionAuth] = useState(() => readInitialSessionAuth(initialAuth?.username || ''));
  const [username, setUsername] = useState(initialAuth?.username || '');
  const [secret, setSecret] = useState(initialSessionAuth?.secret || '');
  const [syncedAt, setSyncedAt] = useState<number | undefined>(initialSessionAuth?.syncedAt || initialAuth?.syncedAt);
  const [statusKey, setStatusKey] = useState<LoginStatusKey>(
    initialSessionAuth ? 'loginStatusAutoSync' : initialAuth ? 'loginStatusSlotFound' : 'loginStatusReady',
  );
  const [syncing, setSyncing] = useState(false);

  if (!open) return null;

  const syncHistory = async () => {
    const cleanUsername = username.trim();
    const cleanSecret = secret.trim();
    if (!cleanUsername || cleanSecret.length < 4) {
      setStatusKey('loginStatusFillForm');
      return;
    }

    setSyncing(true);
    setStatusKey('loginStatusConnecting');
    try {
      // The stored cursor only applies to the account it was synced under —
      // compare case-insensitively so mixed-case legacy usernames don't reset.
      const storedUsername = readStoredAuth()?.username;
      const clientKnownUpdatedAt = storedUsername?.toLowerCase() === cleanUsername.toLowerCase()
        ? syncedAt || 0
        : 0;
      const result = await syncChatHistory({ username: cleanUsername, secret: cleanSecret, clientKnownUpdatedAt });
      const nextSyncedAt = result.applied ? result.updatedAt ?? Date.now() : syncedAt;
      const syncedUsername = result.username || cleanUsername;
      if (result.applied) {
        try {
          localStorage.setItem(CHAT_SYNC_AUTH_STORAGE_KEY, JSON.stringify({
            username: syncedUsername,
            syncedAt: nextSyncedAt,
          }));
        } catch { /* ignore restricted storage */ }
      }
      try {
        sessionStorage.setItem(CHAT_SYNC_SESSION_AUTH_STORAGE_KEY, JSON.stringify({
          username: syncedUsername,
          secret: cleanSecret,
          ...(result.applied ? { syncedAt: nextSyncedAt } : {}),
        }));
      } catch { /* ignore restricted storage */ }
      if (result.applied) setSyncedAt(nextSyncedAt);
      onAuthChange?.(syncedUsername);
      setStatusKey(
        result.assetMigrationWarning
          ? 'loginStatusWarning'
          : result.applied ? 'loginStatusComplete' : 'loginStatusQueued',
      );
      setStatus(
        result.assetMigrationWarning
          ? translateServerMessage(lang, result.assetMigrationWarning)
          : result.applied ? t('syncDone') : t('syncUpdating'),
        result.assetMigrationWarning || !result.applied ? 'warn' : 'ok',
      );
    } catch (error) {
      const syncError = error as Error & { status?: number };
      const text = syncError.message || 'SYNC FAILED';
      const authRejected = syncError.status === 401 || syncError.status === 409;
      if (authRejected) {
        clearAssetSessionCookie();
        try { localStorage.removeItem(CHAT_SYNC_AUTH_STORAGE_KEY); } catch { /* ignore */ }
        try { sessionStorage.removeItem(CHAT_SYNC_SESSION_AUTH_STORAGE_KEY); } catch { /* ignore */ }
        setSyncedAt(undefined);
        onAuthChange?.('');
      }
      setStatusKey(authRejected ? 'loginStatusAuthFailed' : 'loginStatusSyncFailed');
      setStatus(translateServerMessage(lang, text), 'err');
    } finally {
      setSyncing(false);
    }
  };

  const logout = () => {
    clearAssetSessionCookie();
    try { localStorage.removeItem(CHAT_SYNC_AUTH_STORAGE_KEY); } catch { /* ignore */ }
    try { sessionStorage.removeItem(CHAT_SYNC_SESSION_AUTH_STORAGE_KEY); } catch { /* ignore */ }
    setSecret('');
    setSyncedAt(undefined);
    onAuthChange?.('');
    setStatusKey('loginStatusSignedOut');
    setStatus(t('loggedOut'), 'warn');
  };

  return (
    <Modal
      id="login"
      onClose={onClose}
      ariaLabel={t('syncLoginTitle')}
      backdropClassName="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-12 backdrop-blur-xs"
      panelClassName="flex max-h-full w-full max-w-md flex-col bg-theme-bg font-mono text-body-14 text-theme-fg ring-1 ring-theme-fg/30"
      panelStyle={dragStyle}
    >
      {/* window title bar — drag handle */}
      <div
        className="flex h-26 shrink-0 cursor-grab touch-none items-center justify-between gap-4 border-b border-theme-fg/30 px-8"
        onPointerDown={onTitlePointerDown}
        title={t('dragMoveReset')}
      >
        <span className="truncate">~/sync</span>
        <button
          type="button"
          onClick={onClose}
          onPointerDown={(event) => event.stopPropagation()}
          className="hit-x-4 hit-y-4 flex size-16 shrink-0 cursor-pointer items-center justify-center rounded-full border border-transparent bg-theme-fg text-theme-bg hover:border-theme-fg hover:bg-transparent hover:text-theme-fg"
          aria-label={t('closeLogin')}
        >
          <svg viewBox="0 0 24 24" className="size-full shrink-0" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
        </button>
      </div>

      <form
        className="min-h-0 flex-1 space-y-16 overflow-y-auto p-12"
        onKeyDown={(event) => {
          // Block implicit form submission while an IME composition is active.
          if (event.nativeEvent.isComposing && event.key === 'Enter') event.preventDefault();
        }}
        onSubmit={(event) => {
          event.preventDefault();
          void syncHistory();
        }}
      >
          <div className={`bg-theme-fg/10 p-8 ring-1 ring-theme-fg/30 ${loginStatusColor(statusKey)}`}>
            <div className="px-8 py-4 font-mono text-body-10 uppercase ring-1 ring-theme-fg/50">
              <div>{t('loginHeaderReady')}</div>
              <div className="truncate">{t('loginStatusLabel')}: {t(statusKey)}</div>
            </div>
          </div>
          <p className="text-body-10 text-theme-dim">
            {t('loginIntro')}
          </p>

          <div className="space-y-12">
            <label className="block">
              <span className="mb-4 block text-body-10 uppercase text-theme-muted">{t('nameLabel')}</span>
              <input
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                disabled={syncing}
                autoComplete="username"
                className="h-32 w-full bg-theme-bg px-8 text-body-14 text-theme-fg outline-none ring-1 ring-theme-fg/30 placeholder:text-theme-muted focus:ring-theme-fg disabled:opacity-60"
                placeholder={t('namePh')}
              />
            </label>

            <label className="block">
              <span className="mb-4 block text-body-10 uppercase text-theme-muted">{t('secretLabel')}</span>
              <input
                value={secret}
                onChange={(event) => setSecret(event.target.value)}
                disabled={syncing}
                type="password"
                autoComplete="current-password"
                className="h-32 w-full bg-theme-bg px-8 text-body-14 text-theme-fg outline-none ring-1 ring-theme-fg/30 placeholder:text-theme-muted focus:ring-theme-fg disabled:opacity-60"
                placeholder={t('secretPh')}
              />
            </label>
          </div>

          <div className="flex items-center justify-between gap-8 border-y border-theme-fg/30 py-8 text-body-10 uppercase">
            <span className="text-theme-muted">{t('loginLastSync')}</span>
            <span className="text-theme-fg">{formatSyncTime(syncedAt, lang, t)}</span>
          </div>

          <div className="grid grid-cols-2 gap-8">
            <button
              type="button"
              onClick={logout}
              disabled={syncing}
              className="h-32 cursor-pointer text-body-10 uppercase text-theme-dim ring-1 ring-theme-fg/30 hover:bg-theme-fg/10 hover:text-theme-fg disabled:cursor-wait disabled:opacity-60"
            >
              {t('logout')}
            </button>
            <button
              type="submit"
              disabled={syncing}
              className="h-32 cursor-pointer border border-transparent bg-theme-fg text-body-10 uppercase text-theme-bg hover:border-theme-fg hover:bg-transparent hover:text-theme-fg disabled:cursor-wait disabled:opacity-60"
            >
              {syncing ? t('syncing') : t('loginAndSync')}
            </button>
          </div>
          <p className="text-body-10 text-theme-muted">
            {t('logoutNote')}
          </p>
      </form>
    </Modal>
  );
}
