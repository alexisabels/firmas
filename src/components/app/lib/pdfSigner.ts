import type { PDFDocument as PdfLibDocument } from "pdf-lib";
import type {
  Locale,
  PageOverride,
  PdfConfig,
  PdfDocEntry,
  Signature
} from "./types";
import { pagesForRule } from "./pageRanges";
import { renderSignature } from "./signatureRenderer";
import {
  findAnchorsOnPage,
  getRelatedKeywords,
  resolveAnchorPosition
} from "./textAnchors";

// Dynamic import keeps pdf-lib (~400KB) out of the initial bundle. Vite
// puts it in a separate chunk that only loads when the user actually signs.
let pdfLibPromise: Promise<typeof import("pdf-lib")> | null = null;
function loadPdfLib() {
  if (!pdfLibPromise) pdfLibPromise = import("pdf-lib");
  return pdfLibPromise;
}

export interface SignResultOk {
  ok: true;
  pdfId: string;
  fileName: string;
  bytes: Uint8Array;
}

export interface SignResultErr {
  ok: false;
  pdfId: string;
  fileName: string;
  reason: "encrypted" | "noSignature" | "corrupt" | "unknown";
}

export type SignResult = SignResultOk | SignResultErr;

function dataUrlToBytes(dataUrl: string): Uint8Array {
  const comma = dataUrl.indexOf(",");
  const b64 = dataUrl.slice(comma + 1);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export interface IntrinsicPlacement {
  /** Signature center in INTRINSIC PDF points: origin at the UNROTATED page's
   * bottom-left. This is the coordinate space both pdf-lib's drawImage and
   * Autofirma's signaturePositionOnPage* expect. */
  cx: number;
  cy: number;
  w: number;
  h: number;
  /** Visual rotation in user terms (clockwise-positive on screen). */
  angleVisual: number;
}

/** Snap an arbitrary /Rotate to the nearest 0/90/180/270 — readers (Acrobat,
 * pdf.js) round non-canonical values, so we match them. */
export function normalizeRotate(angle: number): 0 | 90 | 180 | 270 {
  const a = ((angle % 360) + 360) % 360;
  return ((Math.round(a / 90) * 90) % 360) as 0 | 90 | 180 | 270;
}

/** Page size as displayed, given the unrotated size and the raw /Rotate. */
export function visualPageSize(
  intrinsicWidth: number,
  intrinsicHeight: number,
  rotation: number
): { width: number; height: number } {
  const R = normalizeRotate(rotation);
  return R === 90 || R === 270
    ? { width: intrinsicHeight, height: intrinsicWidth }
    : { width: intrinsicWidth, height: intrinsicHeight };
}

/**
 * Resolve where the signature lands on ONE page, in intrinsic PDF coords.
 *
 * Priority — identical to the on-screen editor (PdfViewer's `effective`):
 *   1. override.skip   → null (don't sign this page).
 *   2. override.manual → pinned visual coords (mapped to intrinsic via /Rotate).
 *   3. anchor hit      → anchor-resolved visual center (mapped via /Rotate).
 *   4. fallback        → cfg.x/cfg.y visual coords (mapped via /Rotate).
 *
 * Centralised so the pdf-lib stamper and the Autofirma rubric placement can't
 * drift apart: Autofirma previously ignored /Rotate, anchors and per-page
 * overrides, so its visible signature landed in the wrong spot on rotated
 * (e.g. landscape) pages.
 */
export function resolvePagePlacement(opts: {
  /** Page width/height of the UNROTATED page (pdf-lib getWidth/Height, or
   * pdf.js getViewport({ rotation: 0 })). */
  intrinsicWidth: number;
  intrinsicHeight: number;
  /** Raw page /Rotate; normalized internally. */
  rotation: number;
  cfg: Pick<PdfConfig, "x" | "y" | "width" | "height" | "rotation">;
  override?: PageOverride | null;
  /** Anchor-resolved center in VISUAL coords (as `findAnchorsOnPage` /
   * `resolveAnchorPosition` return it), or null. */
  anchorVisual?: { x: number; y: number } | null;
}): IntrinsicPlacement | null {
  const Wi = opts.intrinsicWidth;
  const Hi = opts.intrinsicHeight;
  const R = normalizeRotate(opts.rotation);
  const override = opts.override ?? null;
  if (override?.kind === "skip") return null;

  let w = opts.cfg.width;
  let h = opts.cfg.height;
  let angleVisual = opts.cfg.rotation;

  // Visual (editor) coords → intrinsic (unrotated page) coords.
  const toIntrinsic = (xv: number, yv: number): { cx: number; cy: number } => {
    switch (R) {
      case 90:
        return { cx: Wi - yv, cy: xv };
      case 180:
        return { cx: Wi - xv, cy: Hi - yv };
      case 270:
        return { cx: yv, cy: Hi - xv };
      default:
        return { cx: xv, cy: yv };
    }
  };

  if (override?.kind === "manual") {
    if (override.width != null) w = override.width;
    if (override.height != null) h = override.height;
    if (override.rotation != null) angleVisual = override.rotation;
    const { cx, cy } = toIntrinsic(override.x, override.y);
    return { cx, cy, w, h, angleVisual };
  }

  if (opts.anchorVisual) {
    const { cx, cy } = toIntrinsic(opts.anchorVisual.x, opts.anchorVisual.y);
    return { cx, cy, w, h, angleVisual };
  }

  const { cx, cy } = toIntrinsic(opts.cfg.x, opts.cfg.y);
  return { cx, cy, w, h, angleVisual };
}

/**
 * Sign one PDF.
 *
 * Coordinates are stored as the CENTER of the signature in PDF points, with
 * origin at the page's bottom-left corner (PDF native). pdf-lib's drawImage
 * places the image so its bottom-left corner is at (x, y) AFTER rotation
 * around that corner. To put the image's CENTER at the desired (cx, cy) and
 * rotate around the center, we offset (x, y) by the rotated half-width and
 * half-height.
 *
 * The on-screen rotation is "clockwise" in user terms; pdf-lib's degrees() is
 * counter-clockwise (math convention with y-up), so we negate.
 */
export async function signPdf(
  entry: PdfDocEntry,
  signature: Signature,
  opts: { locale?: Locale; signDate?: Date } = {}
): Promise<SignResult> {
  if (entry.encrypted) {
    return { ok: false, pdfId: entry.id, fileName: entry.fileName, reason: "encrypted" };
  }
  const { PDFDocument, degrees } = await loadPdfLib();
  let pdfDoc: PdfLibDocument;
  try {
    // pdf-lib may mutate the source buffer during load (it parses + rewrites
    // the xref table in place). Pass a copy so the original ArrayBuffer that
    // backs the React state stays usable for re-signs and later pdf.js reads.
    pdfDoc = await PDFDocument.load(entry.arrayBuffer.slice(0), {
      ignoreEncryption: false
    });
  } catch (err: unknown) {
    const msg = (err as { message?: string })?.message || "";
    if (/encrypt/i.test(msg)) {
      return { ok: false, pdfId: entry.id, fileName: entry.fileName, reason: "encrypted" };
    }
    return { ok: false, pdfId: entry.id, fileName: entry.fileName, reason: "corrupt" };
  }
  // Re-render la firma para que la fecha del día (si la firma la incluye)
  // sea siempre la del momento de firmar, no la del momento en que se creó.
  // Para firmas de sólo imagen sin texto el render es prácticamente
  // pasar el dataUrl con el mismo aspect ratio.
  const rendered = await renderSignature(signature, {
    signDate: opts.signDate,
    locale: opts.locale ?? "es"
  });
  const png = await pdfDoc.embedPng(dataUrlToBytes(rendered.dataUrl));
  const pages = pdfDoc.getPages();
  const targets = pagesForRule(entry.config.pageRule, pages.length);

  // Visual angle in user terms (clockwise positive on screen).
  const baseAngleVisual = entry.config.rotation;
  const baseW = entry.config.width;
  const baseH = entry.config.height;
  const fallbackCx = entry.config.x;
  const fallbackCy = entry.config.y;
  const anchor = entry.config.anchor;
  const overrides = entry.config.pageOverrides ?? {};

  for (const pageNumber of targets) {
    const page = pages[pageNumber - 1];
    if (!page) continue;
    // Per-page exceptions take absolute priority. "skip" → don't draw
    // anything on this page; resolvePagePlacement returns null for it.
    const override = overrides[pageNumber];
    if (override?.kind === "skip") continue;

    // Intrinsic (unrotated) dims and raw /Rotate for this page.
    const Wi = page.getWidth();
    const Hi = page.getHeight();
    const rawAngle = page.getRotation().angle;

    // Anchor lookup (visual coords) when an anchor is configured and no
    // manual override governs this page. A miss returns null and the helper
    // falls back to (cfg.x, cfg.y), so batch flows still sign every page.
    let anchorVisual: { x: number; y: number } | null = null;
    if (anchor && override?.kind !== "manual") {
      try {
        // Search the anchor text PLUS its system-keyword family, so "Fdo."
        // on page 1 still resolves to "Fdo:" on page 2.
        const variants = getRelatedKeywords(anchor.text);
        const found = await findAnchorsOnPage(
          entry.id,
          entry.arrayBuffer,
          pageNumber,
          variants,
          variants.length
        );
        anchorVisual = resolveAnchorPosition(
          found,
          anchor.text,
          baseW,
          baseH,
          anchor.placement,
          visualPageSize(Wi, Hi, rawAngle)
        );
      } catch {
        anchorVisual = null;
      }
    }

    const placed = resolvePagePlacement({
      intrinsicWidth: Wi,
      intrinsicHeight: Hi,
      rotation: rawAngle,
      cfg: {
        x: fallbackCx,
        y: fallbackCy,
        width: baseW,
        height: baseH,
        rotation: baseAngleVisual
      },
      override,
      anchorVisual
    });
    if (!placed) continue;
    const { cx, cy, w, h, angleVisual } = placed;
    const R = normalizeRotate(rawAngle);

    // pdf-lib's `rotate` is CCW math degrees. To produce a visual CW rotation
    // of `angleVisual` on a page already displayed at /Rotate R, we need:
    //     visualRotation = -theta + R   (CCW image then page CW R)
    //   ⇒ theta = R - angleVisual
    const theta = R - angleVisual;
    const thetaRad = (theta * Math.PI) / 180;
    const cos = Math.cos(thetaRad);
    const sin = Math.sin(thetaRad);
    // Offset from drawn bottom-left to image center, after pdf-lib applies
    // its rotation around the bottom-left.
    const halfRotX = (w / 2) * cos - (h / 2) * sin;
    const halfRotY = (w / 2) * sin + (h / 2) * cos;
    const drawX = cx - halfRotX;
    const drawY = cy - halfRotY;

    page.drawImage(png, {
      x: drawX,
      y: drawY,
      width: w,
      height: h,
      rotate: degrees(theta),
      opacity: entry.config.opacity
    });
  }

  const bytes = await pdfDoc.save();
  return { ok: true, pdfId: entry.id, fileName: entry.fileName, bytes };
}

// Windows + macOS + Linux refuse some characters in filenames; ZIP archives
// keep them but extracting on Windows fails. Sanitize aggressively so the
// downloaded file is portable across OSes.
const ILLEGAL_FILENAME_CHARS = /[<>:"/\\|?* -]/g;
const TRAILING_DOTS_OR_SPACES = /[. ]+$/;

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function sanitizeFileName(name: string): string {
  let out = name
    .replace(ILLEGAL_FILENAME_CHARS, "_")
    .replace(TRAILING_DOTS_OR_SPACES, "")
    .trim()
    .slice(0, 180);
  if (WINDOWS_RESERVED.test(out)) out = `_${out}`;
  return out;
}

export function suggestSignedFileName(original: string): string {
  const dot = original.lastIndexOf(".");
  const base = dot > 0 ? original.slice(0, dot) : original;
  const ext = dot > 0 ? original.slice(dot) : ".pdf";
  const safeBase = sanitizeFileName(base) || "documento";
  return `${safeBase}-firmado${ext.toLowerCase() === ".pdf" ? ext : ".pdf"}`;
}

export function todayStamp(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function downloadBlob(bytes: Uint8Array | Blob, filename: string): void {
  const blob =
    bytes instanceof Blob
      ? bytes
      : new Blob([bytes.slice().buffer as ArrayBuffer], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 0);
}
