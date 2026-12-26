'use client';

import React, { useEffect, useRef } from 'react';
import { useConfig } from '@/contexts/ConfigContext';
import { useChat } from '@/contexts/ChatContext';
import { useI18n } from '@/contexts/I18nContext';

// Keep expected step count, rhythm, and long-press threshold strictly on the
// server — this component only captures raw press durations and submits them
// silently after a brief idle pause.
const IDLE_SUBMIT_MS = 900;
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

  const clearIdleTimer = () => {
    if (idleTimerRef.current !== null) {
      window.clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
  };

  useEffect(() => {
    lockedRef.current = modelGateEnabled && !modelGateUnlocked;
    if (!lockedRef.current) {
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
      activePointerRef.current = null;
      pressesRef.current = [];
    }
  }, [modelGateEnabled, modelGateUnlocked]);

  useEffect(() => {
    mountedRef.current = true;
    const onWindowBlur = () => {
      activePointerRef.current = null;
    };
    window.addEventListener('blur', onWindowBlur);
    return () => {
      mountedRef.current = false;
      window.removeEventListener('blur', onWindowBlur);
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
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

  const handlePointerDown = (event: React.PointerEvent<HTMLSpanElement>) => {
    if (!lockedRef.current) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const now = performance.now();
    // Ignore concurrent pointers, but recover automatically if an earlier
    // press lost its pointerup (e.g. unsupported pointer capture).
    if (activePointerRef.current !== null && now - activePointerRef.current.downAt <= MAX_SINGLE_PRESS_MS) {
      return;
    }

    clearIdleTimer();
    activePointerRef.current = { id: event.pointerId, downAt: now };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is best-effort (unsupported in some synthetic events).
    }
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLSpanElement>) => {
    const active = activePointerRef.current;
    if (!active || active.id !== event.pointerId) return;
    activePointerRef.current = null;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // ignore
    }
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

  const handlePointerAbort = (event: React.PointerEvent<HTMLSpanElement>) => {
    const active = activePointerRef.current;
    if (!active || active.id !== event.pointerId) return;
    activePointerRef.current = null;
    if (pressesRef.current.length >= MIN_GESTURE_PRESSES) {
      scheduleSubmit();
    } else {
      pressesRef.current = [];
      clearIdleTimer();
    }
  };

  const handleContextMenu = (event: React.MouseEvent<HTMLSpanElement>) => {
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
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerAbort}
      onLostPointerCapture={handlePointerAbort}
      onContextMenu={handleContextMenu}
      style={{ WebkitTouchCallout: 'none' }}
      className="hit-x-8 hit-y-4 shrink-0 text-theme-dim select-none touch-none"
    >
      v2.0
    </span>
  );
}
