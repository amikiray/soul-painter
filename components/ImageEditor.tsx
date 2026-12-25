'use client';

/* eslint-disable @next/next/no-img-element */

import React, { useRef, useEffect, useState, useCallback } from 'react';
import { useImages } from '@/contexts/ImageContext';
import { useI18n } from '@/contexts/I18nContext';
import { useWindowDrag } from '@/hooks/useWindowDrag';
import Modal from './Modal';

interface ImageEditorProps {
  onClose: () => void;
}

export default function ImageEditor({ onClose }: ImageEditorProps) {
  const { images, editingIndex, persistMask, closeEditor } = useImages();
  const { t } = useI18n();
  const [tool, setTool] = useState<'brush' | 'eraser'>('brush');
  const [brushSize, setBrushSize] = useState(32);
  const { dragStyle, onTitlePointerDown } = useWindowDrag();

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null);
  const initializedRef = useRef(false);
  const isDrawing = useRef(false);
  const lastPoint = useRef<{ x: number; y: number } | null>(null);
  const toolRef = useRef<'brush' | 'eraser'>('brush');
  const brushSizeRef = useRef(32);

  useEffect(() => {
    toolRef.current = tool;
  }, [tool]);

  useEffect(() => {
    brushSizeRef.current = brushSize;
  }, [brushSize]);

  const image = editingIndex >= 0 ? images[editingIndex] : null;

  // The canvas element survives an image switch — drop the initialized flag
  // so the next setup doesn't snapshot the previous image's strokes.
  useEffect(() => {
    initializedRef.current = false;
  }, [image]);

  const setupCanvas = useCallback(() => {
    const canvas = canvasRef.current;
    const img = imgRef.current;
    if (!canvas || !img || !image) return false;

    const w = img.clientWidth;
    const h = img.clientHeight;
    if (w === 0 || h === 0) return false;

    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);

    // Re-assigning width/height resets the bitmap — when the size didn't
    // actually change that would just wipe in-progress strokes.
    if (initializedRef.current && canvas.width === targetW && canvas.height === targetH) {
      return true;
    }

    // Preserve in-progress strokes when the canvas is re-created (resize).
    // Only snapshot once the canvas was initialized — before that it holds
    // the blank 300×150 default, which would shadow image.maskCanvas.
    let snapshot: HTMLCanvasElement | null = null;
    if (initializedRef.current && canvas.width > 0 && canvas.height > 0) {
      snapshot = document.createElement('canvas');
      snapshot.width = canvas.width;
      snapshot.height = canvas.height;
      snapshot.getContext('2d')?.drawImage(canvas, 0, 0);
    }

    canvas.width = targetW;
    canvas.height = targetH;
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;

    const ctx = canvas.getContext('2d');
    if (!ctx) return false;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    if (snapshot) {
      ctx.drawImage(snapshot, 0, 0, w, h);
    } else if (image.maskCanvas) {
      ctx.drawImage(image.maskCanvas, 0, 0, w, h);
    }

    ctxRef.current = ctx;
    initializedRef.current = true;
    return true;
  }, [image]);

  useEffect(() => {
    if (!image) return;
    const img = imgRef.current;
    if (!img) return;
    let rafId = 0;

    const handleLoad = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        setupCanvas();
      });
    };

    if (img.complete) {
      handleLoad();
      return () => { if (rafId) cancelAnimationFrame(rafId); };
    }
    img.addEventListener('load', handleLoad);
    return () => {
      img.removeEventListener('load', handleLoad);
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [image, setupCanvas]);

  // Keep the overlay canvas aligned with the image across resizes/zoom.
  useEffect(() => {
    const img = imgRef.current;
    if (!img || typeof ResizeObserver === 'undefined') return;
    let rafId = 0;
    const observer = new ResizeObserver(() => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        setupCanvas();
      });
    });
    observer.observe(img);
    return () => {
      observer.disconnect();
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [image, setupCanvas]);

  const getPos = useCallback((e: MouseEvent | TouchEvent) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const p = 'touches' in e ? e.touches[0] : e;
    if (!p) return null;
    const rect = canvas.getBoundingClientRect();
    return { x: p.clientX - rect.left, y: p.clientY - rect.top };
  }, []);

  // Eraser MUST draw fully opaque: under destination-out the destination
  // alpha is multiplied by (1 - srcAlpha), so a 0.55-alpha eraser only
  // removes 55% per stamp — an "erased" pixel keeps α>0 and still exports
  // as an edit hole in maskCanvasToImageHit.
  const drawStroke = useCallback((x: number, y: number) => {
    const ctx = ctxRef.current;
    if (!ctx) return;
    const erasing = toolRef.current === 'eraser';
    ctx.globalCompositeOperation = erasing ? 'destination-out' : 'source-over';
    ctx.fillStyle = erasing ? 'rgba(0,0,0,1)' : 'rgba(255, 85, 85, 0.55)';
    ctx.beginPath();
    ctx.arc(x, y, brushSizeRef.current / 2, 0, Math.PI * 2);
    ctx.fill();
  }, []);

  const drawLine = useCallback((x0: number, y0: number, x1: number, y1: number) => {
    const ctx = ctxRef.current;
    if (!ctx) return;
    const erasing = toolRef.current === 'eraser';
    ctx.globalCompositeOperation = erasing ? 'destination-out' : 'source-over';
    ctx.strokeStyle = erasing ? 'rgba(0,0,0,1)' : 'rgba(255, 85, 85, 0.55)';
    ctx.lineWidth = brushSizeRef.current;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const startDraw = (e: MouseEvent | TouchEvent) => {
      if (e instanceof MouseEvent && e.button !== 0) return;
      const pos = getPos(e);
      if (!pos) return;
      e.preventDefault();
      isDrawing.current = true;
      lastPoint.current = pos;
      drawStroke(pos.x, pos.y);
    };

    const moveDraw = (e: MouseEvent | TouchEvent) => {
      if (!isDrawing.current) return;
      // mouseup outside the window never reaches us — if the primary button
      // is already up on the next mousemove, end the stroke instead of
      // painting without a pressed button.
      if ('buttons' in e && (e.buttons & 1) === 0) {
        endDraw();
        return;
      }
      const pos = getPos(e);
      if (!pos) return;
      e.preventDefault();
      const last = lastPoint.current ?? pos;
      // lineCap='round' already rounds stroke joints; calling drawStroke here
      // too would double-compound semi-transparent alpha at every sample point.
      drawLine(last.x, last.y, pos.x, pos.y);
      lastPoint.current = pos;
    };

    const endDraw = () => {
      isDrawing.current = false;
      lastPoint.current = null;
    };

    const blockContextMenu = (e: Event) => e.preventDefault();

    canvas.addEventListener('mousedown', startDraw);
    canvas.addEventListener('contextmenu', blockContextMenu);
    window.addEventListener('mousemove', moveDraw);
    window.addEventListener('mouseup', endDraw);
    canvas.addEventListener('touchstart', startDraw, { passive: false });
    window.addEventListener('touchmove', moveDraw, { passive: false });
    window.addEventListener('touchend', endDraw);
    window.addEventListener('touchcancel', endDraw);
    window.addEventListener('blur', endDraw);

    return () => {
      canvas.removeEventListener('mousedown', startDraw);
      canvas.removeEventListener('contextmenu', blockContextMenu);
      window.removeEventListener('mousemove', moveDraw);
      window.removeEventListener('mouseup', endDraw);
      canvas.removeEventListener('touchstart', startDraw);
      window.removeEventListener('touchmove', moveDraw);
      window.removeEventListener('touchend', endDraw);
      window.removeEventListener('touchcancel', endDraw);
      window.removeEventListener('blur', endDraw);
    };
  }, [getPos, drawStroke, drawLine]);

  const handleClear = () => {
    const ctx = ctxRef.current;
    const canvas = canvasRef.current;
    if (!ctx || !canvas) return;
    // ctx carries a scale(dpr) transform — clear in raw device pixels or the
    // clear region would overshoot by the dpr factor.
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.restore();
  };

  const handleDone = () => {
    const canvas = canvasRef.current;
    // Guard on initializedRef so clicking Save before img.load + rAF completes
    // never overwrites an existing mask with the blank default 300x150 canvas.
    if (canvas && initializedRef.current) {
      persistMask(canvas);
    }
    closeEditor();
    onClose();
  };

  const handleCancel = () => {
    closeEditor();
    onClose();
  };

  if (!image) return null;

  const imageSizeLabel = image.naturalWidth && image.naturalHeight
    ? ` · ${image.naturalWidth}×${image.naturalHeight}`
    : '';

  return (
    <Modal
      id={`image-editor-${editingIndex}`}
      onClose={handleCancel}
      ariaLabel={t('editImageN', { n: editingIndex + 1 })}
      backdropClassName="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-8"
      panelClassName="relative flex max-h-full w-full max-w-lg flex-col bg-theme-bg font-mono text-body-14 text-theme-fg ring-1 ring-theme-fg/30"
      panelStyle={dragStyle}
      closeOnBackdropClick={false}
    >
        {/* window title bar — drag handle */}
        <div
          className="flex h-26 shrink-0 cursor-grab touch-none items-center justify-between gap-4 border-b border-theme-fg/30 px-8"
          onPointerDown={onTitlePointerDown}
            title={t('dragMoveReset')}
        >
          <span className="truncate">~/refs/{editingIndex + 1}/mask{imageSizeLabel}</span>
          <button
            onClick={handleCancel}
            onPointerDown={(event) => event.stopPropagation()}
            className="hit-x-4 hit-y-4 flex size-16 shrink-0 cursor-pointer items-center justify-center rounded-full border border-transparent bg-theme-fg text-theme-bg hover:border-theme-fg hover:bg-transparent hover:text-theme-fg"
            aria-label={t('cancelEdit')}
          >
            <svg viewBox="0 0 24 24" className="size-full shrink-0" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-8">
          <div className="flex justify-center bg-theme-bg p-4">
            <div className="relative inline-block">
              <img
                ref={imgRef}
                src={image.objectUrl}
                alt={t('editingImageAlt')}
                className="block max-h-340 max-w-full select-none"
                loading="lazy" decoding="async"
                draggable={false}
              />
              <canvas
                ref={canvasRef}
                className="absolute left-0 top-0 cursor-crosshair touch-none"
              />
            </div>
          </div>

          <div className="mt-12 flex flex-wrap items-center gap-8">
            {/* Segmented tool toggle */}
            <div className="flex shrink-0 ring-1 ring-theme-fg/30" role="radiogroup" aria-label={t('editTools')}>
              <button
                onClick={() => setTool('brush')}
                role="radio"
                aria-checked={tool === 'brush'}
                className={`cursor-pointer px-10 py-4 text-body-10 uppercase ${tool === 'brush' ? 'bg-theme-fg text-theme-bg' : 'text-theme-dim hover:bg-theme-fg/10 hover:text-theme-fg'}`}
              >{t('brush')}</button>
              <button
                onClick={() => setTool('eraser')}
                role="radio"
                aria-checked={tool === 'eraser'}
                className={`cursor-pointer px-10 py-4 text-body-10 uppercase ${tool === 'eraser' ? 'bg-theme-fg text-theme-bg' : 'text-theme-dim hover:bg-theme-fg/10 hover:text-theme-fg'}`}
              >{t('erase')}</button>
            </div>

            {/* Brush size slider */}
            <div className="flex min-w-0 flex-1 items-center gap-4 text-body-10 text-theme-dim">
              <input
                type="range"
                min={8}
                max={100}
                aria-label={t('brushSize')}
                value={brushSize}
                onChange={(e) => setBrushSize(parseInt(e.target.value, 10))}
                className="min-w-60 flex-1 accent-theme-fg"
              />
              <span className="w-24 shrink-0 text-right tabular-nums">{brushSize}</span>
            </div>

            {/* Actions */}
            <button onClick={handleClear} className="shrink-0 cursor-pointer px-10 py-4 text-body-10 uppercase ring-1 ring-theme-fg/30 hover:bg-theme-fg/10">
              {t('clearMask')}
            </button>
            <button onClick={handleCancel} className="shrink-0 cursor-pointer px-10 py-4 text-body-10 uppercase ring-1 ring-theme-fg/30 hover:bg-theme-fg/10">
              {t('cancel')}
            </button>
            <button onClick={handleDone} className="shrink-0 cursor-pointer border border-transparent bg-theme-fg px-12 py-4 text-body-10 uppercase text-theme-bg hover:border-theme-fg hover:bg-transparent hover:text-theme-fg">
              {t('save')}
            </button>
          </div>
        </div>
    </Modal>
  );
}
