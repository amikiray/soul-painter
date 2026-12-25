'use client';

import React, { useState } from 'react';
import { useConfig } from '@/contexts/ConfigContext';
import { useI18n } from '@/contexts/I18nContext';
import { useImages } from '@/contexts/ImageContext';
import {
  BACKGROUND_OPTIONS,
  FORMAT_OPTIONS,
  MODERATION_OPTIONS,
  ORIGINAL_ASPECT_SIZE,
  QUALITY_OPTIONS,
  SIZE_PRESETS,
} from '@/lib/constants';
import { CUSTOM_SIZE_PATTERN, formatSizeDisplay } from '@/lib/size';
import { localizeSizeLabel } from '@/lib/i18n';

import MenuSelect, { type MenuSelectGroup } from '@/components/MenuSelect';
import {
  fieldsetClass,
  legendClass,
  labelClass,
  inputClass,
} from './styles';

export default function ImageParamSettings() {
  const { config, updateConfig } = useConfig();
  const { lang, t } = useI18n();
  const { images, selectedIndices } = useImages();
  const [customSize, setCustomSize] = useState(false);
  const [customSizeDraft, setCustomSizeDraft] = useState('');
  const [sizeInvalid, setSizeInvalid] = useState(false);
  const sizeIsPreset = SIZE_PRESETS.some(s => s.value === config.size);
  const showCustomSizeInput = customSize || !sizeIsPreset;
  const customSizeValue = customSize ? customSizeDraft : (sizeIsPreset ? '' : config.size);
  const activeImages = selectedIndices.size > 0
    ? images.filter((_, i) => selectedIndices.has(i))
    : [];
  const originalAspectLabel = formatSizeDisplay(ORIGINAL_ASPECT_SIZE, activeImages);
  const sizeGroups: MenuSelectGroup[] = [
    ...(['AUTO', '1K', '2K', '4K'] as const).map(group => ({
      label: group,
      options: SIZE_PRESETS.filter(s => s.group === group).map(s => ({
        value: s.value,
        label: s.value === ORIGINAL_ASPECT_SIZE ? localizeSizeLabel(lang, originalAspectLabel) : localizeSizeLabel(lang, s.label),
      })),
    })),
    { options: [{ value: '__custom__', label: t('customSize') }] },
  ];

  return (
    <fieldset className={`${fieldsetClass} lg:col-span-2`}>
              <legend className={legendClass}>{t('imageParams')}</legend>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-8">
                <div className="sm:col-span-2 lg:col-span-1">
                  <span className={labelClass}>{t('sizeLabel')}</span>
                  <MenuSelect
                    ariaLabel={t('sizeLabel')}
                    value={showCustomSizeInput ? '__custom__' : config.size}
                    groups={sizeGroups}
                    onSelect={(v) => {
                      if (v === '__custom__') {
                        setCustomSizeDraft(CUSTOM_SIZE_PATTERN.test(config.size) ? config.size : '');
                        setSizeInvalid(false);
                        setCustomSize(true);
                      } else {
                        setCustomSize(false);
                        setSizeInvalid(false);
                        updateConfig('size', v);
                      }
                    }}
                  />
                  {showCustomSizeInput && (
                    <input
                      type="text"
                      aria-label={t('customSizeAria')}
                      value={customSizeValue}
                      onChange={(e) => {
                        const raw = e.target.value;
                        setCustomSize(true);
                        setCustomSizeDraft(raw);
                        setSizeInvalid(false);
                        if (CUSTOM_SIZE_PATTERN.test(raw.trim())) {
                          updateConfig('size', raw.trim());
                        }
                      }}
                      onBlur={(e) => {
                        const trimmed = e.target.value.trim();
                        const valid = CUSTOM_SIZE_PATTERN.test(trimmed);
                        setSizeInvalid(!valid);
                        if (valid) updateConfig('size', trimmed);
                      }}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing) return;
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          const trimmed = e.currentTarget.value.trim();
                          const valid = CUSTOM_SIZE_PATTERN.test(trimmed);
                          setSizeInvalid(!valid);
                          if (valid) updateConfig('size', trimmed);
                          e.currentTarget.blur();
                        }
                      }}
                      placeholder="WxH"
                      title={sizeInvalid ? t('sizeFormatHint') : undefined}
                      aria-invalid={sizeInvalid || undefined}
                      className={`${inputClass} mt-4 ${sizeInvalid ? 'ring-error focus:ring-error' : ''}`}
                    />
                  )}
                </div>

                <div>
                  <span className={labelClass}>{t('countLabel')}</span>
                  <MenuSelect
                    ariaLabel={t('countAria')}
                    value={String(config.n)}
                    groups={[{ options: [1, 2, 3, 4, 5, 10, 20].map(v => ({ value: String(v), label: String(v) })) }]}
                    onSelect={(v) => updateConfig('n', parseInt(v, 10))}
                  />
                </div>

                <div>
                  <span className={labelClass}>{t('qualityLabel')}</span>
                  <MenuSelect
                    ariaLabel={t('qualityLabel')}
                    value={config.quality}
                    groups={[{ options: QUALITY_OPTIONS.map(q => ({ value: q, label: q })) }]}
                    onSelect={(v) => updateConfig('quality', v)}
                  />
                </div>

                <div>
                  <span className={labelClass}>{t('formatLabel')}</span>
                  <MenuSelect
                    ariaLabel={t('formatLabel')}
                    value={config.format}
                    groups={[{ options: FORMAT_OPTIONS.map(f => ({ value: f, label: f.toUpperCase() })) }]}
                    onSelect={(v) => updateConfig('format', v)}
                  />
                </div>

                <div>
                  <span className={labelClass}>{t('backgroundLabel')}</span>
                  <MenuSelect
                    ariaLabel={t('backgroundLabel')}
                    value={config.background}
                    groups={[{ options: BACKGROUND_OPTIONS.map(b => ({ value: b, label: b })) }]}
                    onSelect={(v) => updateConfig('background', v)}
                  />
                </div>

                <div>
                  <span className={labelClass}>{t('moderationLabel')}</span>
                  <MenuSelect
                    ariaLabel={t('moderationAria')}
                    value={config.moderation}
                    groups={[{ options: MODERATION_OPTIONS.map(m => ({ value: m, label: m })) }]}
                    onSelect={(v) => updateConfig('moderation', v)}
                  />
                </div>

                {(config.format === 'jpeg' || config.format === 'webp') && (
                  <div>
                    <span className={labelClass}>{t('compressionLabel')}</span>
                    <label className="flex h-32 items-center gap-8 bg-theme-bg px-8 font-mono text-body-14 text-theme-fg ring-1 ring-theme-fg/30">
                      <input
                        type="range"
                        aria-label={t('compressionLabel')}
                        min={0}
                        max={100}
                        value={config.compression}
                        onChange={(e) => updateConfig('compression', parseInt(e.target.value, 10))}
                        className="flex-1 accent-theme-fg"
                      />
                      <span className="w-28 text-right tabular-nums">{config.compression}</span>
                    </label>
                  </div>
                )}
              </div>
            </fieldset>
  );
}
