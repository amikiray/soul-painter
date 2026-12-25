'use client';

import React, { useEffect, useRef, useState } from 'react';
import { useConfig } from '@/contexts/ConfigContext';
import { useI18n } from '@/contexts/I18nContext';
import MenuSelect from '@/components/MenuSelect';
import {
  fieldsetClass,
  legendClass,
  labelClass,
  inputClass,
  hintClass,
  optionRowClass,
} from './styles';

// aria-pressed option rows replace checkbox inputs — the whole row is the
// toggle, the trailing square is the checkbox glyph (filled = on).
function OptionToggle({ label, pressed, onToggle }: { label: string; pressed: boolean; onToggle: () => void }) {
  return (
    <button type="button" aria-pressed={pressed} onClick={onToggle} className={`${optionRowClass} w-full`}>
      <span className="font-mono text-body-10 uppercase text-theme-muted">{label}</span>
      <span
        aria-hidden
        className={`size-18 shrink-0 rounded-2 ring-1 ${pressed ? 'bg-theme-fg ring-theme-fg' : 'ring-theme-fg/30'}`}
      />
    </button>
  );
}

function clampTimeout(value: string): number {
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) ? Math.max(10, Math.min(3600, parsed)) : 600;
}

export default function RuntimeSettings() {
  const { options, updateOption } = useConfig();
  const { t } = useI18n();
  const [timeoutDraft, setTimeoutDraft] = useState(String(options.timeout));
  const draftRef = useRef(timeoutDraft);
  const dirtyRef = useRef(false);
  const updateOptionRef = useRef(updateOption);

  useEffect(() => { updateOptionRef.current = updateOption; }, [updateOption]);
  useEffect(() => {
    // Sync external changes (e.g. cross-tab storage update) when not actively editing.
    if (!dirtyRef.current) {
      const next = String(options.timeout);
      draftRef.current = next;
      setTimeoutDraft(next);
    }
  }, [options.timeout]);

  // Commit any in-progress edit if Settings closes via Escape or backdrop click
  // (where Modal prevents blur before unmount).
  useEffect(() => () => {
    if (dirtyRef.current) {
      updateOptionRef.current('timeout', clampTimeout(draftRef.current));
    }
  }, []);

  const commitTimeout = (raw: string) => {
    dirtyRef.current = false;
    const clamped = clampTimeout(raw);
    const next = String(clamped);
    draftRef.current = next;
    setTimeoutDraft(next);
    updateOption('timeout', clamped);
  };

  return (
    <fieldset className={fieldsetClass}>
      <legend className={legendClass}>{t('runtimeSection')}</legend>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-12 items-start">
        <div className="space-y-12 px-8 py-8">
          <div className="min-h-58">
            <span className={labelClass}>{t('timeoutLabel')}</span>
            <input
              aria-label={t('timeoutLabel')}
              type="number"
              min={10}
              max={3600}
              value={timeoutDraft}
              onChange={(e) => {
                const raw = e.currentTarget.value;
                draftRef.current = raw;
                dirtyRef.current = true;
                setTimeoutDraft(raw);
                const parsed = parseInt(raw, 10);
                if (Number.isFinite(parsed) && parsed >= 10 && parsed <= 3600) {
                  updateOption('timeout', parsed);
                }
              }}
              onBlur={(e) => commitTimeout(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); }
              }}
              className={inputClass}
            />
            <p className={hintClass}>10-3600</p>
          </div>

          <div className="min-h-58">
            <span className={labelClass}>{t('contextLimit')}</span>
            <MenuSelect
              ariaLabel={t('contextLimit')}
              value={String(options.contextLimit)}
              groups={[{ options: [0, 1, 2, 3, 4, 5].map(v => ({ value: String(v), label: String(v) })) }]}
              onSelect={(v) => updateOption('contextLimit', Math.max(0, Math.min(5, parseInt(v, 10) || 0)))}
            />
            <p className={hintClass}>{t('contextLimitHint')}</p>
          </div>
        </div>

        <div className="space-y-12 px-8 py-8">
          <OptionToggle label={t('optStreaming')} pressed={options.streaming} onToggle={() => updateOption('streaming', !options.streaming)} />
          <OptionToggle label={t('optClearRefs')} pressed={options.clearOnSubmit} onToggle={() => updateOption('clearOnSubmit', !options.clearOnSubmit)} />
          <OptionToggle label={t('optPersistPrompt')} pressed={options.persistPrompt} onToggle={() => updateOption('persistPrompt', !options.persistPrompt)} />
        </div>
      </div>
    </fieldset>
  );
}
