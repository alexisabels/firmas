import { Util } from "pdfjs-dist";
import type { PDFDocumentProxy } from "pdfjs-dist/types/src/display/api";
import type { AnchorPlacement, CustomKeyword, Locale } from "./types";
import { getPdfDocument } from "./pdfRenderer";

export type { AnchorPlacement } from "./types";

/**
 * A detected text anchor on a PDF page. Coordinates are in PDF points in the
 * page's VISUAL space: origin at the bottom-left corner of the page as it is
 * displayed (after /Rotate and any CropBox offset) — the same space the
 * editor stores signature positions in.
 */
export interface TextAnchor {
  text: string;
  /** Bottom-left corner of the text box in PDF points. */
  x: number;
  y: number;
  /** Width / height of the text box in PDF points. */
  width: number;
  height: number;
  page: number;
}

// Families of system keywords treated as equivalent for anchor matching.
// When the user clicks an inline highlight on (say) "Fdo." on page 1 and
// page 2 has "Fdo:" instead, both should resolve the same anchor — they're
// the same label, just with different punctuation. resolveAnchorPosition
// looks up the family of the active anchor and accepts any member of it
// as a match on each page.
const FAMILIES_ES: string[][] = [
  ["fdo.", "fdo:"],
  // "firma del X" cluster + standalone "firma:": all signature-line labels
  // that the same person would typically sign.
  [
    "firma:",
    "firma del operador",
    "firma operador",
    "firma del cliente",
    "firma del titular",
    "firma del responsable",
    "firma del representante",
    "firma del trabajador",
    "firma del solicitante",
    "firma del declarante",
    "firma del interesado",
    "firma del receptor",
    "firma del emisor",
    "firma del comprador",
    "firma del vendedor",
    "firma del arrendador",
    "firma del arrendatario",
    "firma autorizada",
    "firma y sello"
  ],
  ["firmar aquí", "firmar aqui"],
  ["firmado por"]
];

const FAMILIES_EN: string[][] = [
  [
    "operator signature",
    "client signature",
    "customer signature",
    "signature of the",
    "signature:"
  ],
  ["authorised signature", "authorized signature"],
  ["sign here"],
  ["signed by"]
];

const KEYWORDS_ES = FAMILIES_ES.flat();
const KEYWORDS_EN = FAMILIES_EN.flat();

function foldAccents(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
}

/**
 * Variants of `keyword` that should resolve the same anchor. If the keyword
 * is a member of one of the system families (e.g. "fdo." → ["fdo.", "fdo:"]),
 * return the whole family; otherwise return just the keyword itself. This
 * lets a click on "Fdo." on page 1 still resolve to "Fdo:" on page 2.
 */
export function getRelatedKeywords(keyword: string): string[] {
  const fkw = foldAccents(keyword.normalize("NFC"));
  if (!fkw) return [];
  for (const family of [...FAMILIES_ES, ...FAMILIES_EN]) {
    if (family.some((m) => foldAccents(m) === fkw)) return family.slice();
  }
  return [keyword];
}

/**
 * Find a detected anchor that resolves the same label as `keyword`. The
 * keyword's family (system siblings like "Fdo." / "Fdo:") is also
 * accepted so a click on one variant on page 1 still resolves the
 * sibling on page 2. Returns null when nothing matches; the caller's
 * fallback is "skip silencioso" (don't draw a signature on this page).
 */
export function resolveAnchorPosition(
  anchors: TextAnchor[],
  keyword: string,
  sigWidth: number,
  sigHeight: number,
  placement: AnchorPlacement,
  pageBounds?: { width: number; height: number }
): { x: number; y: number } | null {
  const family = getRelatedKeywords(keyword);
  if (family.length === 0) return null;
  const familyFolds = new Set(family.map((k) => foldAccents(k)));
  const match = anchors.find((a) => familyFolds.has(foldAccents(a.text)));
  if (!match) return null;
  return placeAtAnchor(match, sigWidth, sigHeight, placement, 6, pageBounds);
}

export function getKeywordsFor(locale: Locale): string[] {
  if (locale === "en") return KEYWORDS_EN;
  // Default to ES which also catches the very common variants.
  return [...KEYWORDS_ES, ...KEYWORDS_EN];
}

// Cache anchor results by (pdfId, page, keywordsHash, limit). Text content
// of a PDF page does not change while the PDF is loaded, so the result is
// stable until the PDF is removed.
const anchorCache = new Map<string, Promise<TextAnchor[]>>();

function hashKeywords(keywords: string[]): string {
  // JSON.stringify so a keyword that contains "|" can't collide with a separator.
  return JSON.stringify(keywords.slice().sort());
}

export function clearAnchorCache(pdfId: string): void {
  for (const key of Array.from(anchorCache.keys())) {
    if (key.startsWith(pdfId + ":")) anchorCache.delete(key);
  }
}

/**
 * Find anchors matching any keyword on the given page. Returns at most
 * `limit` anchors, deduplicated by overlapping position. Cached per
 * (pdfId, page, keywords, limit).
 */
export function findAnchorsOnPage(
  pdfId: string,
  buffer: ArrayBuffer,
  pageNumber: number,
  keywords: string[],
  limit = 8
): Promise<TextAnchor[]> {
  const key = `${pdfId}:${pageNumber}:${hashKeywords(keywords)}:${limit}`;
  const hit = anchorCache.get(key);
  if (hit) return hit;
  const promise = (async () => {
    const doc = await getPdfDocument(pdfId, buffer);
    return findAnchorsInDoc(doc, pageNumber, keywords, limit);
  })().catch((err) => {
    anchorCache.delete(key);
    throw err;
  });
  anchorCache.set(key, promise);
  return promise;
}

async function findAnchorsInDoc(
  doc: PDFDocumentProxy,
  pageNumber: number,
  keywords: string[],
  limit: number
): Promise<TextAnchor[]> {
  const page = await doc.getPage(pageNumber);
  const tc = await page.getTextContent();

  // Build a flat array of items. Adjacent items on the same baseline form
  // a "line" we'll search across so multi-word keywords like "firma del
  // operador" are caught even if they're emitted as separate text runs.
  interface Run {
    str: string;
    x: number; // left edge, visual space
    y: number; // baseline, visual space (y up)
    width: number;
    height: number;
  }

  // Map every run through the page's display transform. Text-item matrices
  // come in raw user space, which only matches what the user sees on pages
  // with no /Rotate and a box starting at (0, 0); going through the viewport
  // makes highlights and anchored signatures land correctly on rotated
  // (e.g. landscape-by-/Rotate) pages too.
  const viewport = page.getViewport({ scale: 1 });
  const runs: Run[] = [];
  for (const item of tc.items) {
    const ti = item as {
      str: string;
      transform: number[];
      width: number;
      height: number;
    };
    if (!ti.str || !ti.str.trim()) continue;
    const m = Util.transform(viewport.transform, ti.transform) as number[];
    // Skip text that doesn't read left-to-right on screen (vertical stamps,
    // margin notes): a signature can't sensibly hang off it.
    if (Math.abs(m[1]) > Math.abs(m[0]) || m[0] < 0) continue;
    runs.push({
      str: ti.str,
      x: m[4],
      y: viewport.height - m[5],
      width: ti.width,
      height: ti.height || Math.hypot(m[2], m[3]) || 12
    });
  }

  // Group runs by baseline (within 1pt tolerance). Each group becomes a line.
  runs.sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: Run[][] = [];
  for (const r of runs) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(last[0].y - r.y) < 1.5) {
      last.push(r);
    } else {
      lines.push([r]);
    }
  }
  for (const line of lines) line.sort((a, b) => a.x - b.x);

  const out: TextAnchor[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    // Build per-character X positions so the bounding box hugs the matched
    // substring instead of the whole line. Runs are normalized to NFC so a
    // char index in `lineText` lines up with `chars[index]`.
    const chars: { x: number; w: number; h: number }[] = [];
    const parts: string[] = [];
    for (let i = 0; i < line.length; i++) {
      const r = line[i];
      const nfc = r.str.normalize("NFC");
      parts.push(nfc);
      const cw = nfc.length > 0 ? r.width / nfc.length : 0;
      for (let c = 0; c < nfc.length; c++) {
        chars.push({ x: r.x + cw * c, w: cw, h: r.height });
      }
      if (i < line.length - 1) {
        const next = line[i + 1];
        const sepW = Math.max(0, next.x - (r.x + r.width));
        chars.push({ x: r.x + r.width, w: sepW, h: r.height });
      }
    }
    const lineText = parts.join(" ");
    const folded = foldAccents(lineText);
    for (const kw of keywords) {
      const fkw = foldAccents(kw.normalize("NFC"));
      if (fkw.length === 0) continue;
      const idx = folded.indexOf(fkw);
      if (idx < 0) continue;
      // Reject sub-word matches like "firma:" inside "Confirma:".
      if (idx > 0) {
        const prev = folded[idx - 1];
        if (/[\p{L}\p{N}]/u.test(prev)) continue;
      }
      const endIdx = Math.min(idx + fkw.length, chars.length);
      const startCh = chars[idx];
      const endCh = chars[endIdx - 1];
      if (!startCh || !endCh) continue;
      const matchMinX = startCh.x;
      const matchMaxX = endCh.x + endCh.w;
      const baseY = line[0].y;
      const height = Math.max(...line.map((r) => r.height)) || 12;
      const pdfYBottom = baseY;
      const matchedText = lineText.slice(idx, idx + fkw.length).trim();
      // Dedup by (position, matched-text) — NOT by position alone — so a
      // short system keyword ("fdo.") doesn't shadow a longer custom one
      // ("Fdo.: La parte contratante") that starts at the same X. Same
      // matched-text at the same position (e.g. "fdo." matched once via
      // a system keyword and once via a fold-equivalent custom keyword)
      // is still dedup'd to avoid stacking identical highlights.
      const key = `${pageNumber}:${Math.round(matchMinX)}:${Math.round(pdfYBottom)}:${foldAccents(matchedText)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        text: matchedText || lineText.trim(),
        x: matchMinX,
        y: pdfYBottom,
        width: Math.max(0, matchMaxX - matchMinX),
        height,
        page: pageNumber
      });
      if (out.length >= limit) return out;
      // continue: the same line may have several "Firma del X:" labels.
      continue;
    }
  }
  return out;
}

/**
 * Compute the signature center (in PDF points) when anchored above / below /
 * right of a text box, given the signature's current width and height.
 */
export function placeAtAnchor(
  anchor: TextAnchor,
  sigWidth: number,
  sigHeight: number,
  placement: AnchorPlacement,
  margin = 6,
  pageBounds?: { width: number; height: number }
): { x: number; y: number } {
  let x: number;
  let y: number;
  if (placement === "below") {
    x = anchor.x + anchor.width / 2;
    y = anchor.y - margin - sigHeight / 2;
  } else if (placement === "above") {
    x = anchor.x + anchor.width / 2;
    y = anchor.y + anchor.height + margin + sigHeight / 2;
  } else {
    // right
    x = anchor.x + anchor.width + margin + sigWidth / 2;
    y = anchor.y + anchor.height / 2;
  }
  if (pageBounds) {
    x = Math.max(sigWidth / 2, Math.min(pageBounds.width - sigWidth / 2, x));
    y = Math.max(sigHeight / 2, Math.min(pageBounds.height - sigHeight / 2, y));
  }
  return { x, y };
}

/**
 * If an anchor's matched text equals one of the user's custom keywords
 * (case- and accent-insensitive), return the placement that keyword carries.
 * Returns null if no custom keyword matches — caller picks a default.
 */
export function placementForCustomMatch(
  anchor: { text: string },
  customKeywords: CustomKeyword[]
): AnchorPlacement | null {
  const folded = foldAccents(anchor.text);
  for (const kw of customKeywords) {
    if (foldAccents(kw.text) === folded) return kw.placement;
  }
  return null;
}

