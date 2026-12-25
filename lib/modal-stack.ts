'use client';

interface ModalLayer {
  id: string;
  close: () => void;
  panel?: HTMLElement | null;
  modal: boolean;
}

const modalStack: ModalLayer[] = [];
let escListenerAttached = false;

function handleKeyDown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.isComposing) return;
  const top = modalStack[modalStack.length - 1];
  if (!top) return;
  event.preventDefault();
  top.close();
}

function ensureEscListener() {
  if (escListenerAttached || typeof document === 'undefined') return;
  document.addEventListener('keydown', handleKeyDown);
  escListenerAttached = true;
}

// Push a layer onto the stack; returns the unregister function.
// Only the topmost layer receives Escape. `modal: false` marks non-modal
// floating panels (like ~/debug) that respond to Escape without blocking
// global hotkeys, drag-and-drop, or modal focus restoration.
export function registerModalLayer(
  id: string,
  close: () => void,
  panel?: HTMLElement | null,
  options?: { modal?: boolean },
): () => void {
  ensureEscListener();
  const layer: ModalLayer = { id, close, panel, modal: options?.modal !== false };
  modalStack.push(layer);
  return () => {
    const index = modalStack.indexOf(layer);
    if (index >= 0) modalStack.splice(index, 1);
  };
}

// Move focus to the panel of the topmost open modal layer (used when a nested
// modal closes while a lower modal is still open).
export function focusTopModalLayer() {
  for (let i = modalStack.length - 1; i >= 0; i -= 1) {
    const panel = modalStack[i]?.panel;
    if (panel && panel.isConnected) {
      if (!panel.contains(document.activeElement)) {
        panel.focus({ preventScroll: true });
      }
      return;
    }
  }
}

export function modalLayerCount(): number {
  let count = 0;
  for (const layer of modalStack) {
    if (layer.modal) count += 1;
  }
  return count;
}
