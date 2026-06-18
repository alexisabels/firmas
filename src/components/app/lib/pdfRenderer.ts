import * as pdfjs from "pdfjs-dist";
import type {
  PDFDocumentProxy,
  PDFPageProxy,
  RenderTask
} from "pdfjs-dist/types/src/display/api";
// @ts-ignore  – Vite resolves the worker URL
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { clearAnchorCache } from "./textAnchors";

let workerConfigured = false;
function ensureWorker() {
  if (workerConfigured) return;
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl as string;
  workerConfigured = true;
}

const docCache = new Map<string, Promise<PDFDocumentProxy>>();

export class EncryptedPdfError extends Error {
  constructor() {
    super("encrypted");
    this.name = "EncryptedPdfError";
  }
}

export class CorruptPdfError extends Error {
  constructor() {
    super("corrupt");
    this.name = "CorruptPdfError";
  }
}

/**
 * Open a PDF.js document for the given byte buffer. Cached by id so repeat
 * renders of the same PDF are cheap.
 */
export function getPdfDocument(
  id: string,
  data: ArrayBuffer
): Promise<PDFDocumentProxy> {
  ensureWorker();
  let p = docCache.get(id);
  if (!p) {
    // Re-opening a previously disposed id: clear the destroyed sentinel so
    // new prefetch jobs aren't aborted before they start.
    destroyedDocIds.delete(id);
    // pdf.js mutates the buffer; pass a copy so the original ArrayBuffer
    // stays usable for pdf-lib later.
    const copy = data.slice(0);
    p = pdfjs
      .getDocument({
        data: new Uint8Array(copy),
        // Defence-in-depth against malicious PDFs: pdf.js has its own
        // sandbox but we don't need any of it for read-only rendering.
        // - isEvalSupported: false  → no eval-based font shaping
        // - disableAutoFetch/Stream → buffer is already in memory anyway
        isEvalSupported: false,
        disableAutoFetch: true,
        disableStream: true
      })
      .promise.catch((err: unknown) => {
        docCache.delete(id);
        const name = (err as { name?: string })?.name || "";
        const msg = (err as { message?: string })?.message || "";
        if (name === "PasswordException" || /password/i.test(msg)) {
          throw new EncryptedPdfError();
        }
        throw new CorruptPdfError();
      });
    docCache.set(id, p);
  }
  return p;
}

// Sentinels so async work that's already in flight when a doc is destroyed
// can bail out (instead of trying to render against a destroyed page proxy).
const destroyedDocIds = new Set<string>();

export function disposePdfDocument(id: string): void {
  destroyedDocIds.add(id);
  const p = docCache.get(id);
  if (p) {
    p.then((doc) => doc.destroy()).catch(() => {});
    docCache.delete(id);
  }
  thumbCache.delete(id);
  clearAnchorCache(id);
  // Drop any cached page renders belonging to this PDF.
  for (const key of Array.from(pageCache.keys())) {
    if (key.startsWith(id + ":")) {
      const e = pageCache.get(key);
      if (e?.bitmap) {
        try {
          e.bitmap.close();
        } catch {
          /* */
        }
      }
      pageCache.delete(key);
    }
  }
  // Clear in-flight prefetch tickets for this doc so the idle callback can
  // re-detect the destroyed sentinel without thinking another job's running.
  for (const key of Array.from(prefetchInFlight)) {
    if (key.startsWith(id + ":")) prefetchInFlight.delete(key);
  }
  loadedPagesByDoc.delete(id);
}

export function disposeAllPdfDocuments(): void {
  for (const [id] of docCache) disposePdfDocument(id);
}

// ----- First-page thumbnails for the PDF list (queued, concurrency 2) -----
const thumbCache = new Map<string, Promise<string>>();
const thumbQueue: Array<() => Promise<void>> = [];
let thumbActive = 0;
const THUMB_CONCURRENCY = 2;

function pumpThumbQueue() {
  while (thumbActive < THUMB_CONCURRENCY && thumbQueue.length > 0) {
    const job = thumbQueue.shift();
    if (!job) break;
    thumbActive++;
    job().finally(() => {
      thumbActive--;
      pumpThumbQueue();
    });
  }
}

export function getPdfThumbnail(
  pdfId: string,
  data: ArrayBuffer,
  targetWidthPx = 64
): Promise<string> {
  let p = thumbCache.get(pdfId);
  if (p) return p;
  p = new Promise<string>((resolve, reject) => {
    thumbQueue.push(async () => {
      try {
        const doc = await getPdfDocument(pdfId, data);
        const page = await doc.getPage(1);
        const baseViewport = page.getViewport({ scale: 1 });
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const cssScale = targetWidthPx / baseViewport.width;
        const renderViewport = page.getViewport({ scale: cssScale * dpr });
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(renderViewport.width);
        canvas.height = Math.round(renderViewport.height);
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("no 2d context");
        await page.render({
          canvasContext: ctx,
          viewport: renderViewport,
          canvas
        }).promise;
        resolve(canvas.toDataURL("image/png"));
      } catch (err) {
        thumbCache.delete(pdfId);
        reject(err);
      }
    });
    pumpThumbQueue();
  });
  thumbCache.set(pdfId, p);
  return p;
}

export interface PdfMeta {
  pageCount: number;
  firstPageWidth: number;
  firstPageHeight: number;
  encrypted: boolean;
  mixedOrientations: boolean;
  hasRotatedPages: boolean;
  alreadySigned: boolean;
}

/**
 * Heuristic: PDFs containing a digital (PAdES/CAdES) signature have a
 * `/Type /Sig` dictionary plus a `/ByteRange` array referenced from the
 * trailer. Re-saving with pdf-lib breaks that signature, so detect it
 * upfront from the trailing 64 KB (signatures live in the incremental
 * update appended at the end of the file).
 */
function detectExistingSignature(data: ArrayBuffer): boolean {
  const tailLen = Math.min(data.byteLength, 65536);
  if (tailLen === 0) return false;
  const tail = new Uint8Array(data, data.byteLength - tailLen, tailLen);
  // ASCII-only scan — PDF dictionary tokens are 7-bit. Looking for either
  // the explicit `/Type /Sig` (PAdES) or the `/ByteRange [` array, which
  // only appears for signed PDFs.
  let s = "";
  for (let i = 0; i < tail.length; i++) s += String.fromCharCode(tail[i]);
  if (/\/ByteRange\s*\[/.test(s)) return true;
  if (/\/Type\s*\/Sig\b/.test(s)) return true;
  return false;
}

/**
 * Inspect a buffer briefly to learn page count, first-page dims, whether
 * different pages have different aspect ratios (landscape mixed in), and
 * whether any sampled page has a non-zero intrinsic /Rotate.
 */
export async function probePdf(id: string, data: ArrayBuffer): Promise<PdfMeta> {
  const doc = await getPdfDocument(id, data);
  const pageCount = doc.numPages;
  const first = await doc.getPage(1);
  const fv = first.getViewport({ scale: 1 });
  const firstLandscape = fv.width > fv.height;
  let mixed = false;
  let rotated = (first as unknown as { rotate?: number }).rotate
    ? ((first as unknown as { rotate: number }).rotate % 360) !== 0
    : false;
  const checkUpTo = Math.min(pageCount, 8);
  for (let i = 2; i <= checkUpTo; i++) {
    const p = await doc.getPage(i);
    const v = p.getViewport({ scale: 1 });
    const landscape = v.width > v.height;
    if (landscape !== firstLandscape) mixed = true;
    const r = (p as unknown as { rotate?: number }).rotate ?? 0;
    if ((r % 360) !== 0) rotated = true;
    if (mixed && rotated) break;
  }
  return {
    pageCount,
    firstPageWidth: fv.width,
    firstPageHeight: fv.height,
    encrypted: false,
    mixedOrientations: mixed,
    hasRotatedPages: rotated,
    alreadySigned: detectExistingSignature(data)
  };
}

/**
 * Render a PDF page to a canvas. Returns the page so the caller can read
 * dimensions if needed. Cancels any prior render task for the same visible
 * canvas.
 *
 * Performance:
 * - LRU bitmap cache keyed by (pdfId, page, scaleBucket) — back-and-forth
 *   paging or revisiting after zoom snaps are near-instant.
 * - Off-screen render then synchronous resize+blit on the visible canvas
 *   so the browser commits one frame — no white flash between old and new.
 */
const activeRenders = new WeakMap<HTMLCanvasElement, RenderTask>();

interface CachedPage {
  bitmap: ImageBitmap;
  width: number; // bitmap pixel width (with dpr)
  height: number;
  cssWidth: number;
  cssHeight: number;
}
const pageCache = new Map<string, CachedPage>();
const PAGE_CACHE_MAX = 16;

function scaleBucket(scale: number): number {
  // 5% buckets: a 2-3% in-between is invisible to the eye but lets nearby
  // zoom levels share a render.
  return Math.round(scale * 20) / 20;
}

function touchCache(key: string, entry: CachedPage) {
  pageCache.delete(key);
  pageCache.set(key, entry);
  while (pageCache.size > PAGE_CACHE_MAX) {
    const oldestKey = pageCache.keys().next().value as string | undefined;
    if (!oldestKey) break;
    const old = pageCache.get(oldestKey);
    if (old?.bitmap) {
      try {
        old.bitmap.close();
      } catch {
        /* */
      }
    }
    pageCache.delete(oldestKey);
  }
}

function blitToVisible(canvas: HTMLCanvasElement, entry: CachedPage) {
  canvas.width = entry.width;
  canvas.height = entry.height;
  canvas.style.width = `${entry.cssWidth}px`;
  canvas.style.height = `${entry.cssHeight}px`;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.drawImage(entry.bitmap, 0, 0);
}

// Per-doc set of page numbers we've ever loaded (rendered or prefetched).
// Used to call PDFPageProxy.cleanup() on pages that fall outside the current
// ±2 window — clears the page's font/operator-list state without dropping
// the bitmap from our LRU cache, so revisits at the same scale stay fast
// while long-haul navigation doesn't bloat memory.
const loadedPagesByDoc = new Map<string, Set<number>>();

const PAGE_KEEP_RADIUS = 2;

function trackLoadedPage(pdfId: string | undefined, pageNumber: number) {
  if (!pdfId) return;
  let set = loadedPagesByDoc.get(pdfId);
  if (!set) {
    set = new Set();
    loadedPagesByDoc.set(pdfId, set);
  }
  set.add(pageNumber);
}

function cleanupDistantPages(
  doc: PDFDocumentProxy,
  pdfId: string | undefined,
  currentPage: number
) {
  if (!pdfId) return;
  const loaded = loadedPagesByDoc.get(pdfId);
  if (!loaded) return;
  for (const n of Array.from(loaded)) {
    if (Math.abs(n - currentPage) <= PAGE_KEEP_RADIUS) continue;
    // getPage() returns synchronously from the doc-level cache once the page
    // is loaded. We don't await — if the page is still loading, skip; we'll
    // catch it next render. cleanup() is idempotent and only frees fonts /
    // operator lists, not the page proxy itself.
    doc.getPage(n).then((p) => {
      try {
        p.cleanup();
      } catch {
        /* */
      }
    }).catch(() => {});
    loaded.delete(n);
  }
}

export interface RenderResult {
  page: PDFPageProxy;
  /** CSS width actually applied to the visible canvas (may differ from
   * pageWidth*scale by a sub-pixel due to rounding, or by the bucket size
   * on a cache hit). Use this — not the requested scale — to position
   * overlays so they stay glued to the canvas. */
  cssWidth: number;
  cssHeight: number;
}

export async function renderPdfPage(
  doc: PDFDocumentProxy,
  pageNumber: number,
  canvas: HTMLCanvasElement,
  scale: number,
  pdfId?: string
): Promise<RenderResult> {
  const page = await doc.getPage(pageNumber);
  trackLoadedPage(pdfId, pageNumber);
  // Free font/op-list state on pages outside the keep-window. Don't touch
  // the bitmap LRU here — those stay so back-and-forth zoom remains fast.
  cleanupDistantPages(doc, pdfId, pageNumber);
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const viewport = page.getViewport({ scale: scale * dpr });
  const w = Math.round(viewport.width);
  const h = Math.round(viewport.height);
  // CSS box = the page at 100% (scale 1), INDEPENDENT of `scale`. The viewer's
  // pan/zoom library applies the zoom via a CSS `transform: scale()` on the
  // wrapping element; if the canvas CSS box also grew with `scale`, the two
  // would multiply and the page would be drawn at scale² — it overflows the
  // viewer as you zoom in. `scale` (× dpr) only drives the backing store so
  // the bitmap stays crisp. See PdfViewer's viewTransform comment.
  const baseViewport = page.getViewport({ scale: 1 });
  const cssWidth = Math.round(baseViewport.width);
  const cssHeight = Math.round(baseViewport.height);

  // Fast path: serve cached bitmap if available for this scale bucket.
  const cacheKey = pdfId
    ? `${pdfId}:${pageNumber}:${scaleBucket(scale)}`
    : null;
  if (cacheKey) {
    const hit = pageCache.get(cacheKey);
    if (hit) {
      // Cancel any in-flight render so we don't overwrite the cached blit.
      const prev = activeRenders.get(canvas);
      if (prev) {
        try {
          prev.cancel();
        } catch {
          /* */
        }
      }
      blitToVisible(canvas, hit);
      // Mark MRU
      touchCache(cacheKey, hit);
      return {
        page,
        cssWidth: hit.cssWidth,
        cssHeight: hit.cssHeight
      };
    }
  }

  // Cancel any in-flight render for the same visible canvas.
  const prev = activeRenders.get(canvas);
  if (prev) {
    try {
      prev.cancel();
    } catch {
      /* */
    }
  }

  // Render off-screen so the visible canvas keeps its previous content
  // while we work.
  const off = document.createElement("canvas");
  off.width = w;
  off.height = h;
  const offCtx = off.getContext("2d");
  if (!offCtx) throw new Error("no 2d context");

  const task = page.render({ canvasContext: offCtx, viewport, canvas: off });
  activeRenders.set(canvas, task);
  try {
    await task.promise;
  } catch (err: unknown) {
    const name = (err as { name?: string })?.name;
    if (name === "RenderingCancelledException") {
      // We were superseded; leave the visible canvas alone and bail out.
      // The cssWidth/cssHeight reflect what the canvas already shows.
      const visibleW = parseFloat(canvas.style.width || "0") || cssWidth;
      const visibleH = parseFloat(canvas.style.height || "0") || cssHeight;
      return { page, cssWidth: visibleW, cssHeight: visibleH };
    }
    throw err;
  }

  // Synchronous swap: resize visible (which clears it) and immediately blit
  // the new content. The browser commits both in a single frame — no flash.
  canvas.width = w;
  canvas.height = h;
  canvas.style.width = `${cssWidth}px`;
  canvas.style.height = `${cssHeight}px`;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("no 2d context");
  ctx.drawImage(off, 0, 0);

  // Cache as ImageBitmap for fast subsequent blits.
  if (cacheKey) {
    try {
      const bitmap = await createImageBitmap(off);
      touchCache(cacheKey, {
        bitmap,
        width: w,
        height: h,
        cssWidth,
        cssHeight
      });
    } catch {
      /* createImageBitmap may fail on some platforms — skip caching */
    }
  }

  return { page, cssWidth, cssHeight };
}

/**
 * Render adjacent pages (N-1 and N+1) to the LRU cache during browser idle
 * time so navigating with PageUp/PageDown / arrows feels instant. Skips
 * pages already cached at the same scale bucket.
 */
const prefetchInFlight = new Set<string>();

export function prefetchAdjacentPages(
  doc: PDFDocumentProxy,
  pdfId: string,
  pageNumber: number,
  totalPages: number,
  scale: number
): void {
  const candidates = [pageNumber - 1, pageNumber + 1].filter(
    (p) => p >= 1 && p <= totalPages
  );
  for (const target of candidates) {
    const key = `${pdfId}:${target}:${scaleBucket(scale)}`;
    if (pageCache.has(key) || prefetchInFlight.has(key)) continue;
    prefetchInFlight.add(key);
    const run = async () => {
      // Doc was disposed between scheduling and the idle slot firing — bail
      // before touching the destroyed page proxy / cache.
      if (destroyedDocIds.has(pdfId)) {
        prefetchInFlight.delete(key);
        return;
      }
      try {
        const page = await doc.getPage(target);
        if (destroyedDocIds.has(pdfId)) return;
        trackLoadedPage(pdfId, target);
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const viewport = page.getViewport({ scale: scale * dpr });
        const w = Math.round(viewport.width);
        const h = Math.round(viewport.height);
        // CSS box stays at the scale-1 page size (see renderPdfPage): the zoom
        // is the viewer library's CSS transform; `scale` only sharpens the
        // backing store. Keeping these in lockstep with renderPdfPage avoids
        // a size jump when a prefetched bitmap is later blitted.
        const baseViewport = page.getViewport({ scale: 1 });
        const off = document.createElement("canvas");
        off.width = w;
        off.height = h;
        const ctx = off.getContext("2d");
        if (!ctx) return;
        await page.render({ canvasContext: ctx, viewport, canvas: off })
          .promise;
        if (destroyedDocIds.has(pdfId)) return;
        try {
          const bitmap = await createImageBitmap(off);
          if (destroyedDocIds.has(pdfId)) {
            try { bitmap.close(); } catch { /* */ }
            return;
          }
          touchCache(key, {
            bitmap,
            width: w,
            height: h,
            cssWidth: Math.round(baseViewport.width),
            cssHeight: Math.round(baseViewport.height)
          });
        } catch {
          /* */
        }
      } catch {
        /* page render failed — skip silently */
      } finally {
        prefetchInFlight.delete(key);
      }
    };
    type IdleWindow = Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    };
    const w = window as IdleWindow;
    if (typeof w.requestIdleCallback === "function") {
      w.requestIdleCallback(run, { timeout: 1500 });
    } else {
      setTimeout(run, 250);
    }
  }
}
