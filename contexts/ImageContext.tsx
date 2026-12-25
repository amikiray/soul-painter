'use client';

import React, { createContext, useContext, useState, useCallback, useMemo, useEffect, useRef } from 'react';
import { ImageRef } from '@/types';
import { compressIfNeeded } from '@/lib/compress';
import { canvasHasStrokes } from '@/lib/mask';

interface ImageContextValue {
  images: ImageRef[];
  editingIndex: number;
  selectedIndices: Set<number>;
  compressing: boolean;
  pendingCount: number;
  addFiles: (fileList: FileList | File[]) => Promise<void>;
  removeImage: (i: number) => void;
  openEditor: (i: number) => void;
  closeEditor: () => void;
  clearAll: () => void;
  toggleSelect: (i: number) => void;
  hasImages: boolean;
  persistMask: (canvas: HTMLCanvasElement) => void;
}

interface ImageState {
  images: ImageRef[];
  selectedIndices: Set<number>;
  editingIndex: number;
}

const EMPTY_STATE: ImageState = {
  images: [],
  selectedIndices: new Set(),
  editingIndex: -1,
};

const ImageContext = createContext<ImageContextValue | undefined>(undefined);

export function ImageProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<ImageState>(EMPTY_STATE);
  const [pendingCount, setPendingCount] = useState(0);
  const [compressingCount, setCompressingCount] = useState(0);
  const stateRef = useRef<ImageState>(state);
  const committedUrlsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  // Bumped by clearAll so an in-flight addFiles batch landing afterwards is
  // discarded instead of resurrecting cleared refs.
  const addEpochRef = useRef(0);
  const compressing = compressingCount > 0;

  // Revoke departed objectUrls post-commit so multi-remove loops, rapid
  // double-clicks, and clearAll racing addFiles never leak or revoke live URLs.
  useEffect(() => {
    stateRef.current = state;
    const currentUrls = new Set(state.images.map((img) => img.objectUrl).filter(Boolean));
    for (const url of committedUrlsRef.current) {
      if (!currentUrls.has(url)) URL.revokeObjectURL(url);
    }
    committedUrlsRef.current = currentUrls;
  }, [state]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const url of committedUrlsRef.current) URL.revokeObjectURL(url);
      committedUrlsRef.current.clear();
    };
  }, []);

  const addFiles = useCallback(async (fileList: FileList | File[]) => {
    const candidates = Array.from(fileList).filter(
      (f: File) => f && f.type && f.type.startsWith('image/')
    );
    if (candidates.length === 0) return;

    setPendingCount((count) => count + candidates.length);
    setCompressingCount((count) => count + 1);
    try {
      // Per-file isolation: one corrupt/unreadable file must not silently
      // drop the whole batch.
      const epoch = addEpochRef.current;
      const results = await Promise.allSettled(candidates.map(compressIfNeeded));
      const succeeded = results.flatMap((result, index) => {
        if (result.status === 'fulfilled') return [result.value];
        console.warn(`图片处理失败，已丢弃文件 ${candidates[index]?.name ?? index}`, result.reason);
        return [];
      });
      if (succeeded.length === 0 || !mountedRef.current || addEpochRef.current !== epoch) return;

      const newImages: ImageRef[] = [];
      try {
        for (const { file, originalSize, compressed, naturalWidth, naturalHeight } of succeeded) {
          newImages.push({
            file,
            objectUrl: URL.createObjectURL(file),
            naturalWidth,
            naturalHeight,
            maskCanvas: null,
            compressed,
            originalSize,
          });
        }
      } catch (error) {
        // A mid-loop createObjectURL failure must not leak earlier URLs.
        for (const img of newImages) URL.revokeObjectURL(img.objectUrl);
        throw error;
      }

      if (!mountedRef.current || addEpochRef.current !== epoch) {
        for (const img of newImages) URL.revokeObjectURL(img.objectUrl);
        return;
      }

      // Single atomic state update keeps images and selectedIndices strictly in sync
      // even when removeImage and addFiles land in the same render batch.
      setState((prev) => {
        const startIndex = prev.images.length;
        const nextSelected = new Set(prev.selectedIndices);
        for (let i = startIndex; i < startIndex + newImages.length; i += 1) {
          nextSelected.add(i);
        }
        return {
          images: [...prev.images, ...newImages],
          selectedIndices: nextSelected,
          editingIndex: prev.editingIndex,
        };
      });
    } catch (error) {
      console.warn('图片处理失败，已丢弃本批次文件', error);
    } finally {
      if (mountedRef.current) {
        setPendingCount((count) => Math.max(0, count - candidates.length));
        setCompressingCount((count) => Math.max(0, count - 1));
      }
    }
  }, []);

  const toggleSelect = useCallback((i: number) => {
    setState((prev) => {
      if (i < 0 || i >= prev.images.length) return prev;
      const nextSelected = new Set(prev.selectedIndices);
      if (nextSelected.has(i)) nextSelected.delete(i);
      else nextSelected.add(i);
      return { ...prev, selectedIndices: nextSelected };
    });
  }, []);

  const removeImage = useCallback((i: number) => {
    setState((prev) => {
      if (i < 0 || i >= prev.images.length) return prev;
      const nextImages = [...prev.images];
      nextImages.splice(i, 1);
      const nextSelected = new Set<number>();
      for (const idx of prev.selectedIndices) {
        if (idx === i) continue;
        nextSelected.add(idx > i ? idx - 1 : idx);
      }
      const nextEditing = prev.editingIndex === i
        ? -1
        : prev.editingIndex > i
          ? prev.editingIndex - 1
          : prev.editingIndex;
      return {
        images: nextImages,
        selectedIndices: nextSelected,
        editingIndex: nextEditing,
      };
    });
  }, []);

  const openEditor = useCallback((i: number) => {
    setState((prev) => {
      if (i < 0 || i >= prev.images.length) return prev;
      // Undecodable refs (corrupt file, unsupported codec) carry
      // naturalWidth=0 — painting a mask over them can never produce a
      // coherent edit region.
      if (!prev.images[i]?.naturalWidth) return prev;
      return { ...prev, editingIndex: i };
    });
  }, []);

  const closeEditor = useCallback(() => {
    setState((prev) => (prev.editingIndex === -1 ? prev : { ...prev, editingIndex: -1 }));
  }, []);

  const clearAll = useCallback(() => {
    addEpochRef.current += 1;
    setState(EMPTY_STATE);
  }, []);

  const persistMask = useCallback((canvas: HTMLCanvasElement) => {
    const current = stateRef.current;
    const idx = current.editingIndex;
    if (idx < 0) return;
    const img = current.images[idx];
    if (!img) return;
    if (!img.naturalWidth) {
      console.warn('persistMask: 图片缺少 naturalWidth，已丢弃本次蒙版');
      closeEditor();
      return;
    }
    const out = document.createElement('canvas');
    out.width = img.naturalWidth;
    out.height = img.naturalHeight;
    const ctx = out.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(canvas, 0, 0, out.width, out.height);
    const hasStrokes = canvasHasStrokes(out);
    setState((prev) => {
      const target = prev.images[idx];
      if (!target) return prev;
      const updated = [...prev.images];
      updated[idx] = { ...target, maskCanvas: hasStrokes ? out : null, maskHasStrokes: hasStrokes };
      return { ...prev, images: updated };
    });
  }, [closeEditor]);

  const hasImages = state.images.length > 0 || pendingCount > 0;

  const value = useMemo(() => ({
    images: state.images,
    editingIndex: state.editingIndex,
    selectedIndices: state.selectedIndices,
    compressing,
    pendingCount,
    addFiles,
    removeImage,
    openEditor,
    closeEditor,
    clearAll,
    toggleSelect,
    hasImages,
    persistMask,
  }), [
    state,
    compressing,
    pendingCount,
    addFiles,
    removeImage,
    openEditor,
    closeEditor,
    clearAll,
    toggleSelect,
    hasImages,
    persistMask,
  ]);

  return <ImageContext.Provider value={value}>{children}</ImageContext.Provider>;
}

export function useImages() {
  const ctx = useContext(ImageContext);
  if (!ctx) throw new Error('useImages must be used within ImageProvider');
  return ctx;
}
