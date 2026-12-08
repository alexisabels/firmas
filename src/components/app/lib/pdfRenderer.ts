import * as pdfjs from "pdfjs-dist";
import type {
  PDFDocumentProxy,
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
  dropPreviewsFor(id);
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

// ---------------------------------------------------------------------------
// Page rendering for the continuous-scroll viewer
// ---------------------------------------------------------------------------

export interface PageSize {
  /** Page size in PDF points as DISPLAYED (i.e. /Rotate already applied). */
  width: number;
  height: number;
}

export async function getPageSize(
  doc: PDFDocumentProxy,
  pageNumber: number
): Promise<PageSize> {
  const page = await doc.getPage(pageNumber);
  const v = page.getViewport({ scale: 1 });
  return { width: v.width, height: v.height };
}

/**
 * Upper bound for a whole-page backing store. Above this the viewer keeps the
 * full page at this resolution and paints a sharp "detail" canvas covering
 * only the visible region, so zooming to 800% never allocates a 100 MP canvas
 * (which is slow everywhere and silently fails on iOS, capped at ~16.7 MP).
 */
export const MAX_BASE_PIXELS = 12_000_000;

export function devicePixelRatioCapped(): number {
  return Math.min(window.devicePixelRatio || 1, 3);
}

/** Device pixels per PDF point for the whole-page canvas at `scale`. */
export function baseDeviceScale(size: PageSize, scale: number): number {
  const want = scale * devicePixelRatioCapped();
  const cap = Math.sqrt(MAX_BASE_PIXELS / Math.max(1, size.width * size.height));
  return Math.min(want, cap);
}

// ----- Preview cache -------------------------------------------------------
// Last whole-page bitmap of each recently seen page. When a page scrolls back
// into view (or the zoom changes) the viewer paints this immediately —
// stretched by CSS if the resolution no longer matches — and then swaps in a
// sharp render. Bounded by total pixels, not by entry count, so a handful of
// high-zoom pages can't blow the memory budget.
interface Preview {
  bitmap: ImageBitmap;
  pixels: number;
}
const previewCache = new Map<string, Preview>();
const PREVIEW_PIXEL_BUDGET = 40_000_000;
let previewPixels = 0;

function dropPreview(key: string) {
  const e = previewCache.get(key);
  if (!e) return;
  try {
    e.bitmap.close();
  } catch {
    /* */
  }
  previewPixels -= e.pixels;
  previewCache.delete(key);
}

function dropPreviewsFor(pdfId: string) {
  for (const key of Array.from(previewCache.keys())) {
    if (key.startsWith(pdfId + ":")) dropPreview(key);
  }
}

function storePreview(key: string, bitmap: ImageBitmap) {
  dropPreview(key);
  const pixels = bitmap.width * bitmap.height;
  previewCache.set(key, { bitmap, pixels });
  previewPixels += pixels;
  while (previewPixels > PREVIEW_PIXEL_BUDGET && previewCache.size > 1) {
    const oldest = previewCache.keys().next().value as string | undefined;
    if (!oldest || oldest === key) break;
    dropPreview(oldest);
  }
}

/** Paint the cached preview (if any) into `canvas`. Returns true on a hit. */
export function paintPagePreview(
  pdfId: string,
  pageNumber: number,
  canvas: HTMLCanvasElement
): boolean {
  const key = `${pdfId}:${pageNumber}`;
  const hit = previewCache.get(key);
  if (!hit) return false;
  // Mark most-recently-used.
  previewCache.delete(key);
  previewCache.set(key, hit);
  canvas.width = hit.bitmap.width;
  canvas.height = hit.bitmap.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return false;
  ctx.drawImage(hit.bitmap, 0, 0);
  return true;
}

export interface RenderJob {
  /** Resolves true when the canvas was painted, false when cancelled. */
  promise: Promise<boolean>;
  cancel(): void;
}

export interface RenderOptions {
  /** Device pixels per PDF point. */
  deviceScale: number;
  /** Region of the page to paint, in device pixels at `deviceScale`. When
   * omitted the whole page is painted. */
  clip?: { x: number; y: number; width: number; height: number };
  /** When set, the finished whole-page bitmap is kept as the page preview. */
  previewKey?: { pdfId: string; pageNumber: number };
}

/**
 * Render a page (or a region of it) into `canvas`.
 *
 * The work happens on an off-screen canvas and is blitted in one synchronous
 * step, so the visible canvas keeps its previous content until the new frame
 * is complete — no white flash while zooming or scrolling.
 */
export function renderPage(
  doc: PDFDocumentProxy,
  pageNumber: number,
  canvas: HTMLCanvasElement,
  opts: RenderOptions
): RenderJob {
  let cancelled = false;
  let task: RenderTask | null = null;
  const promise = (async () => {
    const page = await doc.getPage(pageNumber);
    if (cancelled) return false;
    const full = page.getViewport({ scale: opts.deviceScale });
    const clip = opts.clip;
    const w = Math.max(1, Math.round(clip ? clip.width : full.width));
    const h = Math.max(1, Math.round(clip ? clip.height : full.height));
    const viewport = clip
      ? page.getViewport({
          scale: opts.deviceScale,
          offsetX: -clip.x,
          offsetY: -clip.y
        })
      : full;
    const off = document.createElement("canvas");
    off.width = w;
    off.height = h;
    const offCtx = off.getContext("2d", { alpha: false });
    if (!offCtx) throw new Error("no 2d context");
    task = page.render({ canvasContext: offCtx, viewport, canvas: off });
    try {
      await task.promise;
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === "RenderingCancelledException") {
        return false;
      }
      throw err;
    }
    if (cancelled) return false;
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("no 2d context");
    ctx.drawImage(off, 0, 0);
    if (opts.previewKey && !clip) {
      const { pdfId, pageNumber: n } = opts.previewKey;
      createImageBitmap(off)
        .then((bitmap) => {
          if (destroyedDocIds.has(pdfId)) {
            bitmap.close();
            return;
          }
          storePreview(`${pdfId}:${n}`, bitmap);
        })
        .catch(() => {
          /* createImageBitmap unsupported — live without the preview */
        });
    }
    return true;
  })();
  return {
    promise,
    cancel() {
      cancelled = true;
      try {
        task?.cancel();
      } catch {
        /* */
      }
    }
  };
}

/**
 * Release pdf.js' per-page resources (operator list, fonts) for a page that
 * left the viewport. The page preview bitmap is kept, so scrolling back stays
 * instant while long documents don't accumulate parsed page state.
 */
export function releasePage(doc: PDFDocumentProxy, pageNumber: number): void {
  doc
    .getPage(pageNumber)
    .then((p) => {
      try {
        p.cleanup();
      } catch {
        /* a render is still running — pdf.js will clean up later */
      }
    })
    .catch(() => {});
}
