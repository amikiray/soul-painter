'use client';

import React, { createContext, useCallback, useContext, useEffect, useMemo, useSyncExternalStore } from 'react';
import { currentLang, LANG_STORAGE_KEY, setMemoryLang, t, type Lang, type MsgKey } from '@/lib/i18n';

interface I18nContextValue {
  lang: Lang;
  setLang: (lang: Lang) => void;
  t: (key: MsgKey, vars?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue>({
  lang: 'en',
  setLang: () => {},
  t: (key, vars) => t('en', key, vars),
});

// The language choice lives in localStorage, so it is modelled as an external
// store: both snapshots default to en and the client picks up a stored zh
// preference after hydration without a setState-in-effect pass.
const listeners = new Set<() => void>();

function subscribeLang(onChange: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null) {
      setMemoryLang(null);
      onChange();
    } else if (event.key === LANG_STORAGE_KEY) {
      if (event.newValue === null) setMemoryLang(null);
      onChange();
    }
  };
  listeners.add(onChange);
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener('storage', onStorage);
  };
}

function getLangSnapshot(): Lang {
  return currentLang();
}

function getLangServerSnapshot(): Lang {
  return 'en';
}

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const lang = useSyncExternalStore(subscribeLang, getLangSnapshot, getLangServerSnapshot);

  useEffect(() => {
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  }, [lang]);

  const setLang = useCallback((next: Lang) => {
    setMemoryLang(next);
    try {
      localStorage.setItem(LANG_STORAGE_KEY, next);
    } catch { /* storage blocked — memoryLang keeps the session choice */ }
    listeners.forEach((onChange) => onChange());
  }, []);

  const value = useMemo<I18nContextValue>(() => ({
    lang,
    setLang,
    t: (key, vars) => t(lang, key, vars),
  }), [lang, setLang]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n() {
  return useContext(I18nContext);
}
