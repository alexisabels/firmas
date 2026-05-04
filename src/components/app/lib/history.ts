import type { PdfConfig } from "./types";

interface PdfHistory {
  past: PdfConfig[];
  future: PdfConfig[];
  pending: PdfConfig | null;
  pendingTimer: ReturnType<typeof setTimeout> | null;
}

const HISTORY_LIMIT = 50;
const DEBOUNCE_MS = 300;

const histories = new Map<string, PdfHistory>();

function getOrCreate(pdfId: string): PdfHistory {
  let h = histories.get(pdfId);
  if (!h) {
    h = { past: [], future: [], pending: null, pendingTimer: null };
    histories.set(pdfId, h);
  }
  return h;
}

function flushPending(h: PdfHistory) {
  if (h.pendingTimer) {
    clearTimeout(h.pendingTimer);
    h.pendingTimer = null;
  }
  if (h.pending) {
    h.past.push(h.pending);
    if (h.past.length > HISTORY_LIMIT) h.past.shift();
    h.pending = null;
  }
}

/** Push a snapshot. If `debounce` is true, coalesces rapid changes. */
export function pushHistory(
  pdfId: string,
  prevConfig: PdfConfig,
  debounce: boolean
): void {
  const h = getOrCreate(pdfId);
  h.future = [];
  if (!debounce) {
    flushPending(h);
    h.past.push(prevConfig);
    if (h.past.length > HISTORY_LIMIT) h.past.shift();
    return;
  }
  if (h.pending === null) {
    h.pending = prevConfig;
  }
  if (h.pendingTimer) clearTimeout(h.pendingTimer);
  h.pendingTimer = setTimeout(() => flushPending(h), DEBOUNCE_MS);
}

/** Force-flush any pending debounced snapshot (call on drag end, etc). */
export function flushHistory(pdfId: string): void {
  const h = histories.get(pdfId);
  if (h) flushPending(h);
}

export function undo(pdfId: string, currentConfig: PdfConfig): PdfConfig | null {
  const h = histories.get(pdfId);
  if (!h) return null;
  flushPending(h);
  const prev = h.past.pop();
  if (!prev) return null;
  h.future.push(currentConfig);
  if (h.future.length > HISTORY_LIMIT) h.future.shift();
  return prev;
}

export function redo(pdfId: string, currentConfig: PdfConfig): PdfConfig | null {
  const h = histories.get(pdfId);
  if (!h) return null;
  flushPending(h);
  const next = h.future.pop();
  if (!next) return null;
  h.past.push(currentConfig);
  if (h.past.length > HISTORY_LIMIT) h.past.shift();
  return next;
}

export function clearHistory(pdfId: string): void {
  histories.delete(pdfId);
}

export function canUndo(pdfId: string): boolean {
  const h = histories.get(pdfId);
  return !!h && (h.past.length > 0 || h.pending !== null);
}

export function canRedo(pdfId: string): boolean {
  const h = histories.get(pdfId);
  return !!h && h.future.length > 0;
}
