'use client';

import React, { useEffect, useRef } from 'react';
import { useConfig } from '@/contexts/ConfigContext';
import { useChat } from '@/contexts/ChatContext';
import { useI18n } from '@/contexts/I18nContext';

// Keep expected step count, rhythm, and long-press threshold strictly on the
// server — this component only captures raw press durations and submits them
// silently after a brief idle pause.
const IDLE_SUBMIT_MS = 650;
const MIN_GESTURE_PRESSES = 2;
const MAX_GESTURE_PRESSES = 16;
const MAX_SINGLE_PRESS_MS = 10_000;

export default function VersionTap() {
  const { modelGateEnabled, modelGateUnlocked, setModelGateUnlocked } = useConfig();
  const { setStatus } = useChat();
  const { t } = useI18n();
  const activePointerRef = useRef<{ id: number; downAt: number } | null>(null);
  const pressesRef = useRef<number[]>([]);
  const idleTimerRef = useRef<number | null>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const lockedRef = useRef(modelGateEnabled && !modelGateUnlocked);
  const cleanupWindowListenersRef = useRef<(() => void) | null>(null);

  const clearIdleTimer = () => {
    if (idleTimerRef.current !== null) {
      window.clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
  };

  const detachWindowListeners = () => {
    if (cleanupWindowListenersRef.current) {
      cleanupWindowListenersRef.current();
      cleanupWindowListenersRef.current = null;
    }
  };

  useEffect(() => {
    lockedRef.current = modelGateEnabled && !modelGateUnlocked;
    if (!lockedRef.current) {
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
      if (cleanupWindowListenersRef.current) {
        cleanupWindowListenersRef.current();
        cleanupWindowListenersRef.current = null;
      }
      activePointerRef.current = null;
      pressesRef.current = [];
    }
  }, [modelGateEnabled, modelGateUnlocked]);

  useEffect(() => {
    mountedRef.current = true;
    const onWindowBlur = () => {
      if (activePointerRef.current !== null) {
        activePointerRef.current = null;
        if (cleanupWindowListenersRef.current) {
          cleanupWindowListenersRef.current();
          cleanupWindowListenersRef.current = null;
        }
        // Discard interrupted gesture instead of submitting a truncated prefix.
        pressesRef.current = [];
        if (idleTimerRef.current !== null) {
          window.clearTimeout(idleTimerRef.current);
          idleTimerRef.current = null;
        }
      }
    };
    window.addEventListener('blur', onWindowBlur);
    return () => {
      mountedRef.current = false;
      window.removeEventListener('blur', onWindowBlur);
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
      if (cleanupWindowListenersRef.current) {
        cleanupWindowListenersRef.current();
        cleanupWindowListenersRef.current = null;
      }
      activePointerRef.current = null;
      pressesRef.current = [];
    };
  }, []);

  const submitGesture = async () => {
    clearIdleTimer();
    if (!lockedRef.current) {
      pressesRef.current = [];
      return;
    }
    if (pressesRef.current.length < MIN_GESTURE_PRESSES) {
      pressesRef.current = [];
      return;
    }
    if (submittingRef.current) return;

    const presses = pressesRef.current.slice(0, MAX_GESTURE_PRESSES);
    pressesRef.current = [];
    submittingRef.current = true;

    try {
      const response = await fetch('/api/model-gate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'verify', presses }),
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) return;
      const data = await response.json().catch(() => null) as { unlocked?: boolean } | null;
      if (mountedRef.current && data?.unlocked) {
        lockedRef.current = false;
        setModelGateUnlocked(true);
        setStatus(t('modelUnlocked'), 'ok');
      }
    } catch {
      // Fail silently — never reveal unlock mechanics or network status on a miss.
    } finally {
      submittingRef.current = false;
      if (
        mountedRef.current
        && lockedRef.current
        && !activePointerRef.current
        && pressesRef.current.length >= MIN_GESTURE_PRESSES
        && idleTimerRef.current === null
      ) {
        idleTimerRef.current = window.setTimeout(() => {
          void submitGesture();
        }, IDLE_SUBMIT_MS);
      }
    }
  };

  const scheduleSubmit = () => {
    clearIdleTimer();
    idleTimerRef.current = window.setTimeout(() => {
      void submitGesture();
    }, IDLE_SUBMIT_MS);
  };

  const finishPress = (pointerId: number) => {
    const active = activePointerRef.current;
    if (!active || active.id !== pointerId) return;
    activePointerRef.current = null;
    detachWindowListeners();
    if (!lockedRef.current) {
      pressesRef.current = [];
      return;
    }

    const durationMs = Math.max(1, Math.round(performance.now() - active.downAt));
    pressesRef.current.push(durationMs);

    if (pressesRef.current.length >= MAX_GESTURE_PRESSES) {
      void submitGesture();
    } else {
      scheduleSubmit();
    }
  };

  const abortPress = (pointerId: number) => {
    const active = activePointerRef.current;
    if (!active || active.id !== pointerId) return;
    activePointerRef.current = null;
    detachWindowListeners();
    // Never auto-submit a truncated gesture on cancel: it would only burn a
    // failed-attempt slot.
    pressesRef.current = [];
    clearIdleTimer();
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLSpanElement>) => {
    if (!lockedRef.current) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const now = performance.now();
    // Ignore concurrent pointers, but recover automatically if an earlier
    // press somehow lost its pointerup.
    if (activePointerRef.current !== null && now - activePointerRef.current.downAt <= MAX_SINGLE_PRESS_MS) {
      return;
    }

    // Prevent double/triple-click text selection and native drag-start on
    // desktop mice, which would otherwise cancel long presses.
    event.preventDefault();
    clearIdleTimer();
    detachWindowListeners();

    const pointerId = event.pointerId;
    activePointerRef.current = { id: pointerId, downAt: now };

    const onWindowPointerUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== pointerId) return;
      finishPress(pointerId);
    };
    const onWindowPointerCancel = (cancelEvent: PointerEvent) => {
      if (cancelEvent.pointerId !== pointerId) return;
      abortPress(pointerId);
    };
    window.addEventListener('pointerup', onWindowPointerUp, true);
    window.addEventListener('pointercancel', onWindowPointerCancel, true);
    cleanupWindowListenersRef.current = () => {
      window.removeEventListener('pointerup', onWindowPointerUp, true);
      window.removeEventListener('pointercancel', onWindowPointerCancel, true);
    };
  };

  const handleContextMenu = (event: React.MouseEvent<HTMLSpanElement>) => {
    if (lockedRef.current) {
      event.preventDefault();
    }
  };

  const handleDragStart = (event: React.DragEvent<HTMLSpanElement>) => {
    if (lockedRef.current) {
      event.preventDefault();
    }
  };

  if (!modelGateEnabled || modelGateUnlocked) {
    return <span className="shrink-0 text-theme-dim">v2.0</span>;
  }

  return (
    <span
      onPointerDown={handlePointerDown}
      onContextMenu={handleContextMenu}
      onDragStart={handleDragStart}
      draggable={false}
      style={{ WebkitTouchCallout: 'none' }}
      className="hit-x-8 hit-y-4 shrink-0 text-theme-dim select-none touch-none"
    >
      v2.0
    </span>
  );
}
