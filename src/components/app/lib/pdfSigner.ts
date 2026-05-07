import type { PDFDocument as PdfLibDocument } from "pdf-lib";
import type {
  Locale,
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
    // anything on this page. "manual" → use the override's pinned coords
    // (and optionally its own size/rotation if the user resized/rotated
    // on that page).
    const override = overrides[pageNumber];
    if (override?.kind === "skip") continue;

    // Page intrinsic dims and clockwise-displayed rotation R. The PDF spec
    // technically allows any /Rotate value but readers (Acrobat, pdf.js)
    // round to the nearest 90 — snap to the same so non-canonical files
    // still render their signatures correctly instead of falling to the
    // identity-orientation default below.
    const Wi = page.getWidth();
    const Hi = page.getHeight();
    const rawAngle = ((page.getRotation().angle % 360) + 360) % 360;
    const R = (Math.round(rawAngle / 90) * 90) % 360;

    // Resolution priority (matches PdfViewer.effectivePos):
    //   1. pageOverrides[p].manual → pinned coords for this page only.
    //   2. cfg.anchor + text found on page → resolved coords from the text.
    //   3. cfg.anchor + text NOT found → fall back to (cfg.x, cfg.y), the
    //      position the user set manually before activating the anchor.
    //      That keeps multi-PDF batch flows complete: if the anchor exists
    //      on some pages and not others, all pages still get a signature
    //      and only the located ones get the smart placement.
    //   4. cfg.anchor === null → use (cfg.x, cfg.y) with /Rotate transform.
    let cx: number;
    let cy: number;
    let w = baseW;
    let h = baseH;
    let angleVisual = baseAngleVisual;

    if (override?.kind === "manual") {
      // Manual overrides are stored in visual coordinates (same space as
      // cfg.x/y), so we apply the same /Rotate transform as the no-anchor
      // fallback path below.
      const cxVisual = override.x;
      const cyVisual = override.y;
      if (override.width != null) w = override.width;
      if (override.height != null) h = override.height;
      if (override.rotation != null) angleVisual = override.rotation;
      switch (R) {
        case 90:
          cx = Wi - cyVisual;
          cy = cxVisual;
          break;
        case 180:
          cx = Wi - cxVisual;
          cy = Hi - cyVisual;
          break;
        case 270:
          cx = cyVisual;
          cy = Hi - cxVisual;
          break;
        default:
          cx = cxVisual;
          cy = cyVisual;
      }
    } else {
      // Try anchor first when one is configured; otherwise (and on miss)
      // fall back to the user-chosen (cfg.x, cfg.y) with /Rotate transform
      // so every targeted page gets a signature in batch flows.
      let resolved: { x: number; y: number } | null = null;
      if (anchor) {
        try {
          // Search for the anchor text PLUS any system-keyword variants in
          // the same family, so "Fdo." on page 1 still resolves to "Fdo:"
          // on page 2.
          const variants = getRelatedKeywords(anchor.text);
          const found = await findAnchorsOnPage(
            entry.id,
            entry.arrayBuffer,
            pageNumber,
            variants,
            variants.length
          );
          resolved = resolveAnchorPosition(
            found,
            anchor.text,
            w,
            h,
            anchor.placement,
            { width: Wi, height: Hi }
          );
        } catch {
          resolved = null;
        }
      }
      if (resolved) {
        // pdf.js anchor coords are intrinsic; use directly.
        cx = resolved.x;
        cy = resolved.y;
      } else {
        // Anchor not found (or no anchor configured): fall back to the
        // visually-chosen (cfg.x, cfg.y) with /Rotate transform.
        const cxVisual = fallbackCx;
        const cyVisual = fallbackCy;
        switch (R) {
          case 90:
            cx = Wi - cyVisual;
            cy = cxVisual;
            break;
          case 180:
            cx = Wi - cxVisual;
            cy = Hi - cyVisual;
            break;
          case 270:
            cx = cyVisual;
            cy = Hi - cxVisual;
            break;
          default:
            cx = cxVisual;
            cy = cyVisual;
        }
      }
    }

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
