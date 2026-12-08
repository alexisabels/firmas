import type { PdfConfig } from "./types";
import { type TextAnchor, resolveAnchorPosition } from "./textAnchors";

/**
 * What drives the signature on ONE page, in the editor's visual coordinates
 * (centre of the signature, PDF points, origin bottom-left of the page as
 * displayed).
 *
 *  - skip      → a per-page override excludes this page.
 *  - manual    → a per-page override pins position/size/rotation here.
 *  - anchored  → the global anchor text was found on this page.
 *  - notFound  → an anchor is active but its text isn't on this page; the
 *                signature falls back to (cfg.x, cfg.y).
 *  - fixed     → plain (cfg.x, cfg.y) placement, no anchor.
 */
export type EffectiveState =
  | { kind: "skip" }
  | {
      kind: "anchored" | "manual" | "fixed" | "notFound";
      x: number;
      y: number;
      width: number;
      height: number;
      rotation: number;
      /** Size of the page this state was resolved on. */
      pageWidth: number;
      pageHeight: number;
    };

export type PlacedState = Exclude<EffectiveState, { kind: "skip" }>;

/**
 * Resolve the effective placement on a page. Same priority order as the
 * signer (`resolvePagePlacement`): override → anchor → fixed fallback.
 *
 * `anchors` is the result of the page's text scan, or null while the scan is
 * still running — in that case an anchored config returns null (unknown yet)
 * rather than flashing the "not found" state.
 */
export function computeEffective(
  cfg: PdfConfig,
  pageNumber: number,
  anchors: TextAnchor[] | null,
  page: { width: number; height: number }
): EffectiveState | null {
  const dims = { pageWidth: page.width, pageHeight: page.height };
  const override = cfg.pageOverrides?.[pageNumber];
  if (override?.kind === "skip") return { kind: "skip" };
  if (override?.kind === "manual") {
    return {
      kind: "manual",
      x: override.x,
      y: override.y,
      width: override.width ?? cfg.width,
      height: override.height ?? cfg.height,
      rotation: override.rotation ?? cfg.rotation,
      ...dims
    };
  }
  const base = {
    x: cfg.x,
    y: cfg.y,
    width: cfg.width,
    height: cfg.height,
    rotation: cfg.rotation,
    ...dims
  };
  if (cfg.anchor) {
    if (!anchors) return null;
    const resolved = resolveAnchorPosition(
      anchors,
      cfg.anchor.text,
      cfg.width,
      cfg.height,
      cfg.anchor.placement,
      page
    );
    if (resolved) return { ...base, kind: "anchored", x: resolved.x, y: resolved.y };
    return { ...base, kind: "notFound" };
  }
  return { ...base, kind: "fixed" };
}
