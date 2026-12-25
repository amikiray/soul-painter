'use client';

/* eslint-disable @next/next/no-img-element */

import React, { useEffect, useRef, useState } from 'react';
import { useImages } from '@/contexts/ImageContext';
import { useI18n } from '@/contexts/I18nContext';
import type { ImageRef } from '@/types';
import type { MsgKey } from '@/lib/i18n';
import { COMPOSER_FRAME_CLASS } from '@/lib/layout';
import { canvasHasStrokes } from '@/lib/mask';

type TFunc = (key: MsgKey, vars?: Record<string, string | number>) => string;

interface ImageGridProps {
  layout: 'strip' | 'sidebar';
}

// WeakMap keyed on HTMLCanvasElement auto-GCs when mask canvases are discarded.
const maskScanCache = new WeakMap<HTMLCanvasElement, boolean>();

function imageHasMaskStrokes(img: ImageRef): boolean {
  if (!img.maskCanvas) return false;
  if (img.maskHasStrokes !== undefined) return img.maskHasStrokes;
  const cached = maskScanCache.get(img.maskCanvas);
  if (cached !== undefined) return cached;
  const result = canvasHasStrokes(img.maskCanvas);
  maskScanCache.set(img.maskCanvas, result);
  return result;
}

const Placeholder = ({ className, label }: { className?: string; label: string }) => (
  <div className={`flex items-center justify-center border border-dashed border-theme-fg/30 ${className || ''}`}>
    <span className="animate-pulse font-mono text-body-10 uppercase text-theme-muted motion-reduce:animate-none">{label}</span>
  </div>
);

const COMPRESSED_BADGE_MS = 3000;
// Mask overlays are thumbnails — cap the backing store or a 3840×2160 mask
// canvas costs ~33MB apiece inside a 64px thumb.
const MASK_THUMB_MAX_DIM = 256;

function MaskThumbCanvas({ maskCanvas }: { maskCanvas: HTMLCanvasElement }) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || !maskCanvas.width || !maskCanvas.height) return;
    const scale = Math.min(1, MASK_THUMB_MAX_DIM / Math.max(maskCanvas.width, maskCanvas.height));
    el.width = Math.max(1, Math.round(maskCanvas.width * scale));
    el.height = Math.max(1, Math.round(maskCanvas.height * scale));
    const ctx = el.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, el.width, el.height);
    ctx.drawImage(maskCanvas, 0, 0, el.width, el.height);
  }, [maskCanvas]);

  return (
    <canvas
      ref={ref}
      className="pointer-events-none absolute inset-0 h-full w-full object-cover opacity-50"
    />
  );
}

// Thumbnails carry a nested Edit button, so the row itself cannot be a real
// <button> (invalid nested interactive). role=button + keydown keeps the
// keyboard contract.
function thumbKeyDown(onToggle: () => void) {
  return (event: React.KeyboardEvent) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onToggle();
    }
  };
}

function ThumbnailEditButton({
  index,
  onEdit,
  t,
}: {
  index: number;
  onEdit: (index: number) => void;
  t: TFunc;
}) {
  return (
    <button
      onClick={(e) => {
        e.stopPropagation();
        onEdit(index);
      }}
      className="absolute inset-x-0 bottom-0 flex h-22 cursor-pointer items-center justify-center border-t border-theme-fg/30 bg-theme-bg/80 font-mono text-body-10 uppercase text-theme-fg hover:bg-theme-fg hover:text-theme-bg"
      aria-label={t('editImageN', { n: index + 1 })}
    >
      {t('editThumb')}
    </button>
  );
}

function ImageThumbnail({
  img,
  index,
  isSelected,
  showCompressedBadge,
  layout,
  onToggle,
  onEdit,
  t,
}: {
  img: ImageRef;
  index: number;
  isSelected: boolean;
  showCompressedBadge: boolean;
  layout: 'strip' | 'sidebar';
  onToggle: (index: number) => void;
  onEdit: (index: number) => void;
  t: TFunc;
}) {
  const hasMask = imageHasMaskStrokes(img);
  const isSidebar = layout === 'sidebar';
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onToggle(index)}
      onKeyDown={thumbKeyDown(() => onToggle(index))}
      aria-pressed={isSelected}
      aria-label={t('refImageN', { n: index + 1 })}
      // Draw keyboard focus on a top-layer ::after pseudo-element so the
      // full-bleed opaque <img> never covers the inset focus ring.
      className={[
        'relative cursor-pointer overflow-hidden bg-theme-bg ring-1',
        'after:pointer-events-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-theme-fg',
        isSelected ? 'ring-theme-fg' : 'ring-theme-fg/30',
        isSidebar ? 'aspect-square w-full' : 'size-64 shrink-0',
      ].join(' ')}
    >
      <img
        src={img.objectUrl}
        alt=""
        className="h-full w-full object-cover"
        loading="lazy" decoding="async"
      />
      {hasMask && img.maskCanvas && <MaskThumbCanvas maskCanvas={img.maskCanvas} />}
      <span className="absolute left-2 top-2 flex h-12 items-center bg-theme-bg/80 px-2 text-body-10 text-theme-fg ring-1 ring-theme-fg/30">#{index + 1}</span>
      {isSelected && <span className="absolute right-2 top-2 size-10 bg-theme-fg" />}
      {showCompressedBadge && <span className="absolute right-2 top-16 flex h-12 items-center bg-theme-bg/80 px-2 text-body-10 text-theme-dim ring-1 ring-theme-fg/30">{t('compressedBadge')}</span>}
      {hasMask && <span className={`absolute left-2 flex items-center bg-theme-fg px-2 py-2 text-body-10 leading-none text-theme-bg ${isSelected ? 'bottom-24' : 'bottom-2'}`}>{t('maskBadge')}</span>}
      {isSelected && img.naturalWidth > 0 && <ThumbnailEditButton index={index} onEdit={onEdit} t={t} />}
    </div>
  );
}

export default function ImageGrid({ layout }: ImageGridProps) {
  const { images, openEditor, removeImage, selectedIndices, toggleSelect, pendingCount } = useImages();
  const { t } = useI18n();
  const [collapsed, setCollapsed] = useState(false);
  const [compressedBadgeUrls, setCompressedBadgeUrls] = useState<Set<string>>(new Set());
  const seenCompressedUrlsRef = useRef<Set<string>>(new Set());
  const compressedBadgeTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  useEffect(() => {
    const activeUrls = new Set(images.map((img) => img.objectUrl));

    for (const [url, timer] of compressedBadgeTimersRef.current) {
      if (!activeUrls.has(url)) {
        clearTimeout(timer);
        compressedBadgeTimersRef.current.delete(url);
      }
    }

    for (const url of seenCompressedUrlsRef.current) {
      if (!activeUrls.has(url)) seenCompressedUrlsRef.current.delete(url);
    }

    const newBadgeUrls: string[] = [];
    images.forEach((img) => {
      if (!img.compressed || !img.objectUrl || seenCompressedUrlsRef.current.has(img.objectUrl)) return;
      seenCompressedUrlsRef.current.add(img.objectUrl);
      newBadgeUrls.push(img.objectUrl);

      const timer = setTimeout(() => {
        setCompressedBadgeUrls((prev) => {
          if (!prev.has(img.objectUrl)) return prev;
          const next = new Set(prev);
          next.delete(img.objectUrl);
          return next;
        });
        compressedBadgeTimersRef.current.delete(img.objectUrl);
      }, COMPRESSED_BADGE_MS);

      compressedBadgeTimersRef.current.set(img.objectUrl, timer);
    });

    setCompressedBadgeUrls((prev) => {
      let changed = false;
      const next = new Set(prev);

      for (const url of next) {
        if (!activeUrls.has(url)) {
          next.delete(url);
          changed = true;
        }
      }

      newBadgeUrls.forEach((url) => {
        if (!next.has(url)) {
          next.add(url);
          changed = true;
        }
      });

      return changed ? next : prev;
    });
  }, [images]);

  useEffect(() => {
    const badgeTimers = compressedBadgeTimersRef.current;
    return () => {
      badgeTimers.forEach((timer) => clearTimeout(timer));
      badgeTimers.clear();
    };
  }, []);

  if (images.length === 0 && pendingCount === 0) return null;

  const selectedCount = selectedIndices.size;
  const deleteSelected = () => {
    const indices = [...selectedIndices].sort((a, b) => b - a);
    indices.forEach((idx) => removeImage(idx));
  };

  if (layout === 'sidebar') {
    return (
      <div className="flex h-full w-256 shrink-0 flex-col border-l border-theme-fg/30 bg-theme-bg font-mono">
        {/* window title bar */}
        <div className="flex h-26 shrink-0 items-center justify-between gap-4 border-b border-theme-fg/30 px-8">
          <span className="truncate">
            ~/refs
            {selectedCount > 0 && <span className="ml-4 text-theme-muted">{t('selectedCount', { n: selectedCount })}</span>}
          </span>
          <button
            onClick={deleteSelected}
            className="hit-y-4 cursor-pointer text-body-10 uppercase text-error disabled:cursor-not-allowed disabled:opacity-40"
            disabled={selectedCount === 0}
          >
            {t('deleteSelected')}
          </button>
        </div>

        <div className="scroll-fade-y flex-1 overflow-y-auto p-8">
          <div className="grid grid-cols-2 gap-4">
            {images.map((img, i) => (
              <ImageThumbnail
                key={img.objectUrl || `image-${i}`}
                img={img}
                index={i}
                isSelected={selectedIndices.has(i)}
                showCompressedBadge={compressedBadgeUrls.has(img.objectUrl)}
                layout="sidebar"
                onToggle={toggleSelect}
                onEdit={openEditor}
                t={t}
              />
            ))}
            {pendingCount > 0 && Array.from({ length: pendingCount }).map((_, i) => (
              <Placeholder key={`ph-${i}`} className="aspect-square" label={t('processing')} />
            ))}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={`${COMPOSER_FRAME_CLASS} border-t border-theme-fg/30 pb-8 font-mono`}>
      <div className="flex items-center justify-between gap-8 py-6">
        <span className="flex items-center gap-8">
          <button
            onClick={() => setCollapsed(!collapsed)}
            className="hit-y-4 cursor-pointer text-body-10 uppercase text-theme-fg"
            aria-expanded={!collapsed}
          >
            {collapsed ? '~/refs ▸' : '~/refs ▾'}
          </button>
          {selectedCount > 0 && (
            <span className="text-body-10 uppercase text-theme-muted">{t('selectedCount', { n: selectedCount })}</span>
          )}
        </span>
        <span className="flex items-center gap-8">
          <button onClick={deleteSelected} className="hit-y-4 cursor-pointer text-body-10 uppercase text-error disabled:cursor-not-allowed disabled:opacity-40" disabled={selectedCount === 0}>{t('deleteSelected')}</button>
        </span>
      </div>

      {!collapsed && (
        <div className="scroll-fade-x -mx-2 flex items-center gap-6 overflow-x-auto px-2 py-4">
          {images.map((img, i) => (
            <ImageThumbnail
              key={img.objectUrl || `image-${i}`}
              img={img}
              index={i}
              isSelected={selectedIndices.has(i)}
              showCompressedBadge={compressedBadgeUrls.has(img.objectUrl)}
              layout="strip"
              onToggle={toggleSelect}
              onEdit={openEditor}
              t={t}
            />
          ))}
          {pendingCount > 0 && Array.from({ length: pendingCount }).map((_, i) => (
            <Placeholder key={`mph-${i}`} className="size-64 shrink-0" label={t('processing')} />
          ))}
        </div>
      )}
    </div>
  );
}
