import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from "react";
import {
  TransformWrapper,
  TransformComponent,
  type ReactZoomPanPinchRef
} from "react-zoom-pan-pinch";
import styles from "./PdfViewer.module.css";
import type {
  AnchorPlacement,
  CustomKeyword,
  Locale,
  PageOverride,
  PdfDocEntry,
  Signature
} from "./lib/types";
import { t } from "./lib/i18n";
import { ruleIncludesPage } from "./lib/pageRanges";
import {
  EncryptedPdfError,
  getPdfDocument,
  prefetchAdjacentPages,
  renderPdfPage
} from "./lib/pdfRenderer";
import {
  type Point,
  type ViewTransform,
  clamp,
  normalizeAngle,
  pdfToCanvas,
  rotatePoint
} from "./lib/geometry";
import {
  type TextAnchor,
  findAnchorsOnPage,
  getKeywordsFor,
  placeAtAnchor,
  placementForCustomMatch,
  resolveAnchorPosition
} from "./lib/textAnchors";

const ROTATE_HANDLE_OFFSET_PX = 25;
const MIN_SCALE = 0.25;
const MAX_SCALE = 4;
const FIT_PAD = 16;

interface Props {
  locale: Locale;
  pdf: PdfDocEntry | null;
  signature: Signature | null;
  page: number;
  customKeywords: CustomKeyword[];
  onPageChange: (n: number) => void;
  onConfigChange: (
    next: Partial<PdfDocEntry["config"]>,
    options: { historyDebounce?: boolean; flushHistory?: boolean }
  ) => void;
  /** Write or clear the per-page override on the active PDF. Pass `null`
   * to clear; pass an override object to upsert. */
  onPageOverrideChange: (
    pageNumber: number,
    override: PageOverride | null,
    options: { historyDebounce?: boolean; flushHistory?: boolean }
  ) => void;
  /** Notify the parent of the signature's effective state on the current
   * page so global handlers (keyboard nudge, etc.) can act on the right
   * coords without recomputing the anchor lookup. */
  onEffectiveChange?: (state: EffectiveState | null) => void;
  onAnchorPlaced?: (keyword: string, placement: AnchorPlacement) => void;
  registerEncrypted?: (id: string) => void;
}

export type EffectiveState =
  | { kind: "skip" }
  | { kind: "notFound" }
  | {
      kind: "anchored" | "manual" | "fixed";
      x: number;
      y: number;
      width: number;
      height: number;
      rotation: number;
    };

interface PageGeom {
  pageWidth: number;
  pageHeight: number;
  /** Scale at which the visible canvas was actually painted. Drives
   * viewTransform so overlays (signature, anchor highlights) stay glued
   * to the canvas regardless of what the zoom library is showing right
   * now via CSS transform. */
  renderedScale: number;
}

type DragMode =
  | { kind: "none" }
  | {
      kind: "move";
      startCanvas: Point;
      startCx: number;
      startCy: number;
    }
  | {
      kind: "resize";
      anchorPdf: Point;
      rotationDeg: number;
      aspectRatio: number;
    }
  | {
      kind: "rotate";
      startAngle: number;
      startRotation: number;
    };

export default function PdfViewer(props: Props) {
  const {
    locale,
    pdf,
    signature,
    page,
    customKeywords,
    onConfigChange,
    onPageOverrideChange,
    onEffectiveChange,
    onAnchorPlaced
  } = props;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const transformRef = useRef<ReactZoomPanPinchRef | null>(null);

  const [pageGeom, setPageGeom] = useState<PageGeom | null>(null);
  const [renderScale, setRenderScale] = useState(1);
  const [currentScale, setCurrentScale] = useState(1);
  const [menuOpen, setMenuOpen] = useState(false);
  const [snapHints, setSnapHints] = useState<{
    x: number | null;
    y: number | null;
  }>({ x: null, y: null });
  const [renderError, setRenderError] = useState<string | null>(null);
  const [containerSize, setContainerSize] = useState<{ w: number; h: number }>({
    w: 0,
    h: 0
  });
  const [drag, setDrag] = useState<DragMode>({ kind: "none" });
  const dragRef = useRef<DragMode>({ kind: "none" });

  const renderSeqRef = useRef(0);

  // RAF throttle for signature drag updates only.
  const rafIdRef = useRef<number | null>(null);
  const pendingFlushRef = useRef<(() => void) | null>(null);
  const pendingConfigRef = useRef<{
    patch: Partial<NonNullable<PdfDocEntry["config"]>>;
    snap: { x: number | null; y: number | null };
  } | null>(null);

  function scheduleRaf(fn: () => void) {
    pendingFlushRef.current = fn;
    if (rafIdRef.current === null) {
      rafIdRef.current = requestAnimationFrame(() => {
        rafIdRef.current = null;
        const f = pendingFlushRef.current;
        pendingFlushRef.current = null;
        if (f) f();
      });
    }
  }

  useEffect(() => {
    return () => {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, []);

  // Trackpad two-finger scroll vs mouse wheel: the browser sends a wheel
  // event for both, with `ctrlKey=true` only for trackpad pinch. The lib
  // can't tell trackpad-scroll from mouse-wheel by params alone — both
  // arrive as plain wheel events. We intercept in capture phase on the
  // viewer (parent of the lib's wrapper), and if the event looks like a
  // trackpad scroll, pan instead of letting the lib zoom.
  //
  // Heuristic: trackpad scroll produces small |deltaY| (typically < 50 px,
  // often non-integer) and may have non-zero deltaX. Mouse wheels send
  // ±100/±120-ish per tick with deltaX=0.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheelCapture = (e: WheelEvent) => {
      // Don't pan while the user is dragging the signature — a stray wheel
      // event during a drag would shift the lib's transform without
      // updating the signature config, desyncing the overlay from the
      // canvas. Let those events fall through to the lib (which will then
      // also bail because it isPanning is set elsewhere).
      if (dragRef.current.kind !== "none") return;
      // ctrlKey=true: trackpad pinch (synth) or Cmd/Ctrl+wheel — let the
      // lib zoom (centred on the cursor / pinch midpoint).
      if (e.ctrlKey) return;
      const looksLikeTrackpadScroll =
        e.deltaMode === 0 &&
        (Math.abs(e.deltaY) < 50 ||
          e.deltaX !== 0 ||
          !Number.isInteger(e.deltaY));
      if (!looksLikeTrackpadScroll) return;
      // Block the lib's wheel-zoom listener (which is on a descendant);
      // capture-phase stopPropagation prevents it from receiving the event.
      e.stopPropagation();
      e.preventDefault();
      const ref = transformRef.current;
      if (!ref) return;
      const { positionX, positionY, scale } = ref.state;
      // Lib's own stable class names (independent of CSS-module mangling).
      const wrapper = el.querySelector<HTMLElement>(
        ".react-transform-wrapper"
      );
      const content = el.querySelector<HTMLElement>(
        ".react-transform-component"
      );
      if (!wrapper || !content) return;
      // Clamp to the same bounds the lib would compute for limitToBounds +
      // centerZoomedOut: if content is smaller than wrapper on an axis,
      // the position is fixed to the centre offset; otherwise it's clamped
      // so the content edges can't slide past the wrapper edges.
      const wRect = wrapper.getBoundingClientRect();
      const contentW = content.offsetWidth * scale;
      const contentH = content.offsetHeight * scale;
      let nextX = positionX - e.deltaX;
      let nextY = positionY - e.deltaY;
      if (contentW <= wRect.width) {
        nextX = (wRect.width - contentW) / 2;
      } else {
        const minX = wRect.width - contentW;
        const maxX = 0;
        nextX = Math.min(maxX, Math.max(minX, nextX));
      }
      if (contentH <= wRect.height) {
        nextY = (wRect.height - contentH) / 2;
      } else {
        const minY = wRect.height - contentH;
        const maxY = 0;
        nextY = Math.min(maxY, Math.max(minY, nextY));
      }
      if (nextX === positionX && nextY === positionY) return;
      ref.setTransform(nextX, nextY, scale, 0);
    };
    el.addEventListener("wheel", onWheelCapture, {
      capture: true,
      passive: false
    });
    return () =>
      el.removeEventListener("wheel", onWheelCapture, { capture: true });
    // pdf?.id in deps so the effect re-runs once the empty-state early-return
    // is cleared and the container ref becomes non-null.
  }, [pdf?.id]);

  // Track container size so we can compute the fit scale.
  useLayoutEffect(() => {
    if (!containerRef.current) return;
    const el = containerRef.current;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const { width, height } = entry.contentRect;
      setContainerSize({ w: width, h: height });
    });
    ro.observe(el);
    return () => ro.disconnect();
    // pdf?.id so observer attaches on the first PDF after empty-state mount.
  }, [pdf?.id]);

  // Compute fit-to-page scale for the current PDF + container. Prefer the
  // currently-rendered page's dimensions over firstPage* so PDFs with mixed
  // orientations (portrait + landscape) refit when navigating between them.
  const fitScale = useMemo(() => {
    if (!pdf) return 1;
    const cw = containerSize.w || 800;
    const ch = containerSize.h || 800;
    const w = pageGeom?.pageWidth ?? pdf.firstPageWidth;
    const h = pageGeom?.pageHeight ?? pdf.firstPageHeight;
    return clamp(
      Math.min((cw - FIT_PAD) / w, (ch - FIT_PAD) / h),
      MIN_SCALE,
      MAX_SCALE
    );
  }, [
    pdf?.id,
    pdf?.firstPageWidth,
    pdf?.firstPageHeight,
    pageGeom?.pageWidth,
    pageGeom?.pageHeight,
    containerSize.w,
    containerSize.h
  ]);

  // When PDF or page changes, reset the lib to fit-and-center. Use a ref
  // for fitScale so this effect doesn't fire on every container resize
  // (which would yank the user's manual zoom away).
  const fitScaleRef = useRef(fitScale);
  useEffect(() => {
    fitScaleRef.current = fitScale;
  }, [fitScale]);
  // The canvas is painted asynchronously by renderPdfPage (pdf.js parses
  // and rasterises — takes several frames). centerView reads the canvas's
  // offsetWidth/Height to compute the centred position, so calling it
  // before the canvas has dimensions parks a 0×0 box at wrapper centre,
  // and once the canvas paints to its real size the page bulges to the
  // right + bottom of that anchor — the "pegado a la derecha" bug.
  //
  // Fix: just flag "needs refit" here; the canvas-render effect calls
  // centerView synchronously after the canvas dimensions are committed
  // (and before setPageGeom triggers the React re-render), so the lib's
  // transform is applied in the same browser frame as the canvas resize
  // — no visible flash, no race.
  const needsRefitRef = useRef(false);
  // Mirror containerSize in a ref so the (heavy) render effect can read it
  // without depending on it — re-rendering the PDF on every window resize
  // would be wasteful and would race with the user's manual zoom.
  const containerSizeRef = useRef(containerSize);
  useEffect(() => {
    containerSizeRef.current = containerSize;
  }, [containerSize]);
  useEffect(() => {
    if (!pdf) return;
    needsRefitRef.current = true;
    const fs = fitScaleRef.current;
    setCurrentScale(fs);
    setRenderScale(fs);
  }, [pdf?.id, page]);

  // Render the PDF page at renderScale.
  useEffect(() => {
    let cancelled = false;
    setRenderError(null);
    if (!pdf || pdf.encrypted) {
      setPageGeom(null);
      return;
    }
    const seq = ++renderSeqRef.current;
    (async () => {
      try {
        const doc = await getPdfDocument(pdf.id, pdf.arrayBuffer);
        if (cancelled || seq !== renderSeqRef.current) return;
        const canvas = canvasRef.current;
        if (!canvas) return;
        const result = await renderPdfPage(
          doc,
          page,
          canvas,
          renderScale,
          pdf.id
        );
        if (cancelled || seq !== renderSeqRef.current) return;
        const v = result.page.getViewport({ scale: 1 });
        // Centre BEFORE setPageGeom flushes, so the lib's CSS transform
        // updates in the same paint as the canvas resize. Otherwise the
        // browser may paint the new canvas with the old (off-centre)
        // transform for one frame.
        //
        // Compute fit inline from the just-rendered page + current container
        // size. fitScaleRef is updated by an effect-after-render, so on the
        // very first mount it's still seeded from a containerSize of {0,0}
        // (fallback 800) — using it here would yank the user to a wrong scale.
        const cs = containerSizeRef.current;
        if (needsRefitRef.current && cs.w > 0 && cs.h > 0) {
          needsRefitRef.current = false;
          const inlineFit = clamp(
            Math.min(
              (cs.w - FIT_PAD) / v.width,
              (cs.h - FIT_PAD) / v.height
            ),
            MIN_SCALE,
            MAX_SCALE
          );
          transformRef.current?.centerView(inlineFit, 0);
        }
        setPageGeom({
          pageWidth: v.width,
          pageHeight: v.height,
          renderedScale: result.cssWidth / v.width
        });
        prefetchAdjacentPages(
          doc,
          pdf.id,
          page,
          pdf.pageCount,
          renderScale
        );
      } catch (err: unknown) {
        if (cancelled || seq !== renderSeqRef.current) return;
        if (err instanceof EncryptedPdfError) {
          props.registerEncrypted?.(pdf.id);
          setRenderError("encrypted");
        } else {
          setRenderError("corrupt");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pdf?.id, pdf?.encrypted, pdf?.arrayBuffer, page, renderScale]);

  // viewTransform.scale = the canvas's actual rendered scale, NOT the
  // library's current scale: the lib applies an extra CSS transform on
  // top, but our overlays sit inside that same transform, so they need
  // coords relative to the canvas-as-rendered.
  const viewTransform: ViewTransform | null = useMemo(() => {
    if (!pdf || !pageGeom) return null;
    return {
      scale: pageGeom.renderedScale,
      panX: 0,
      panY: 0,
      pageWidth: pageGeom.pageWidth,
      pageHeight: pageGeom.pageHeight
    };
  }, [pdf?.id, pageGeom]);

  // After every gesture, re-render the canvas at the new scale so it
  // stays sharp (otherwise the lib's CSS transform would just upscale
  // the bitmap and pixelate it).
  const lastReportedScaleRef = useRef(1);
  const onTransformed = useCallback(
    (
      _ref: ReactZoomPanPinchRef,
      state: { scale: number; positionX: number; positionY: number }
    ) => {
      // Pure pans (e.g. the trackpad-scroll interceptor calling setTransform
      // with the same scale) don't need to touch React state — short-circuit
      // to avoid a wasted re-render of the page canvas + overlays.
      if (state.scale === lastReportedScaleRef.current) return;
      lastReportedScaleRef.current = state.scale;
      setCurrentScale(state.scale);
      // Bucket to 5% to skip re-renders for sub-pixel deltas.
      const target = Math.round(state.scale * 20) / 20;
      setRenderScale((cur) =>
        Math.abs(cur - target) > 0.001 ? target : cur
      );
    },
    []
  );

  // ----- Pointer event helpers -----
  function localCanvasPoint(e: { clientX: number; clientY: number }): Point | null {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  function angleFromCenter(p: Point, center: Point): number {
    const dy = p.y - center.y;
    const dx = p.x - center.x;
    return (Math.atan2(dy, dx) * 180) / Math.PI;
  }

  function resizeCursorFor(rotationDeg: number): string {
    const a = (((45 + rotationDeg) % 180) + 180) % 180;
    if (a < 22.5 || a >= 157.5) return "ew-resize";
    if (a < 67.5) return "nwse-resize";
    if (a < 112.5) return "ns-resize";
    return "nesw-resize";
  }

  // For pointer coords, the lib's CSS transform (scale+translate) is
  // applied to our canvas. canvas.getBoundingClientRect() already
  // reflects that, so localCanvasPoint gives us viewport-pixels of
  // the canvas as displayed. We then divide by viewTransform.scale to
  // get PDF points — but viewTransform.scale is the render-scale, not
  // the displayed-scale. So we need a corrected scale for input.
  function inputScale(): number {
    const canvas = canvasRef.current;
    if (!canvas || !pageGeom) return 1;
    const rect = canvas.getBoundingClientRect();
    return rect.width / pageGeom.pageWidth;
  }

  // Active config / signature
  const cfg = pdf?.config;
  const showSignatureOnPage =
    !!pdf &&
    !!cfg &&
    !!signature &&
    cfg.signatureId === signature.id &&
    ruleIncludesPage(cfg.pageRule, page, pdf.pageCount);

  // ----- Anchor scan for the visible page -----
  const [anchors, setAnchors] = useState<TextAnchor[]>([]);
  const [hoveredAnchor, setHoveredAnchor] = useState<number | null>(null);
  const customKwKey = customKeywords
    .map((k) => `${k.text}|${k.placement}`)
    .join("§");
  useEffect(() => {
    if (!pdf || pdf.encrypted) {
      setAnchors([]);
      return;
    }
    let cancelled = false;
    const id = window.setTimeout(async () => {
      try {
        const found = await findAnchorsOnPage(
          pdf.id,
          pdf.arrayBuffer,
          page,
          [
            ...getKeywordsFor(locale),
            ...customKeywords.map((k) => k.text)
          ],
          20
        );
        if (cancelled) return;
        setAnchors(found);
      } catch {
        if (!cancelled) setAnchors([]);
      }
    }, 80);
    return () => {
      cancelled = true;
      window.clearTimeout(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdf?.id, pdf?.arrayBuffer, pdf?.encrypted, page, locale, customKwKey]);

  function placementFor(anchor: TextAnchor): AnchorPlacement {
    const userPlacement = placementForCustomMatch(anchor, customKeywords);
    if (userPlacement) return userPlacement;
    if (!cfg) return "below";
    const margin = 6;
    const wantBelow = anchor.y - margin - cfg.height / 2;
    return wantBelow - cfg.height / 2 < 0 ? "above" : "below";
  }

  function placeOnAnchor(anchor: TextAnchor) {
    if (!cfg) return;
    const placement = placementFor(anchor);
    const { x, y } = placeAtAnchor(anchor, cfg.width, cfg.height, placement);
    // Click on inline highlight = "anchor on this text". Setting cfg.anchor
    // makes the signer re-locate the same text on every targeted page.
    // Clear any pre-existing override on the current page so the anchor
    // takes effect immediately here too.
    onPageOverrideChange(page, null, { flushHistory: false });
    onConfigChange(
      { x, y, anchor: { text: anchor.text, placement } },
      { flushHistory: true }
    );
    onAnchorPlaced?.(anchor.text, placement);
  }

  // Effective state on this page: applies per-page overrides first, then
  // the global anchor (search the page for cfg.anchor.text), then falls
  // back to (cfg.x, cfg.y). When an anchor is active but the text is NOT
  // found on this page, we surface that as `notFound` so the UI can hide
  // the signature (matching DocuSign / Adobe Sign behaviour) — no more
  // "signature lands at random coords on pages without the anchor".
  const effective: EffectiveState | null = useMemo(() => {
    if (!cfg) return null;
    const override = cfg.pageOverrides?.[page];
    if (override?.kind === "skip") return { kind: "skip" };
    if (override?.kind === "manual") {
      return {
        kind: "manual",
        x: override.x,
        y: override.y,
        width: override.width ?? cfg.width,
        height: override.height ?? cfg.height,
        rotation: override.rotation ?? cfg.rotation
      };
    }
    if (cfg.anchor && viewTransform) {
      const resolved = resolveAnchorPosition(
        anchors,
        cfg.anchor.text,
        cfg.width,
        cfg.height,
        cfg.anchor.placement,
        { width: viewTransform.pageWidth, height: viewTransform.pageHeight }
      );
      if (resolved) {
        return {
          kind: "anchored",
          x: resolved.x,
          y: resolved.y,
          width: cfg.width,
          height: cfg.height,
          rotation: cfg.rotation
        };
      }
      return { kind: "notFound" };
    }
    return {
      kind: "fixed",
      x: cfg.x,
      y: cfg.y,
      width: cfg.width,
      height: cfg.height,
      rotation: cfg.rotation
    };
  }, [
    cfg?.anchor?.text,
    cfg?.anchor?.placement,
    cfg?.x,
    cfg?.y,
    cfg?.width,
    cfg?.height,
    cfg?.rotation,
    cfg?.pageOverrides,
    page,
    anchors,
    viewTransform?.pageWidth,
    viewTransform?.pageHeight
  ]);

  // Convenience accessor used throughout the existing geometry code.
  const effectivePos = useMemo(() => {
    if (!effective || effective.kind === "skip" || effective.kind === "notFound") {
      return null;
    }
    return { x: effective.x, y: effective.y };
  }, [effective]);

  // Notify parent of state changes so SignerApp can wire the keyboard
  // nudge + indicators against the right coords / kind.
  useEffect(() => {
    onEffectiveChange?.(effective);
  }, [effective, onEffectiveChange]);

  // Decide where direct manipulation (drag/resize/rotate) should write.
  // - Anchor active OR an override already exists on this page → write to
  //   pageOverrides[page] so the global rule keeps applying everywhere else.
  // - Otherwise (plain fixed mode) → write to cfg.x/y as before.
  const writesToOverride =
    !!cfg && (!!cfg.anchor || cfg.pageOverrides?.[page] != null);

  function ensureOverrideSeed(): void {
    // Called at the start of a manipulation. If we'll write to overrides
    // and there isn't one yet on this page, seed it with the current
    // effective position so the first delta has a stable origin.
    if (!cfg || !writesToOverride) return;
    if (cfg.pageOverrides?.[page]) return;
    if (!effective || effective.kind === "skip" || effective.kind === "notFound") {
      return;
    }
    onPageOverrideChange(
      page,
      {
        kind: "manual",
        x: effective.x,
        y: effective.y,
        width: effective.width,
        height: effective.height,
        rotation: effective.rotation
      },
      { flushHistory: false }
    );
  }

  // Apply a position/size/rotation patch to wherever the active write
  // target is — either pageOverrides[page] or cfg.
  function applyManipulationPatch(
    patch: {
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      rotation?: number;
    },
    options: { historyDebounce?: boolean; flushHistory?: boolean }
  ) {
    if (!cfg) return;
    if (writesToOverride) {
      const current = cfg.pageOverrides?.[page];
      const base =
        current?.kind === "manual"
          ? current
          : effective &&
            effective.kind !== "skip" &&
            effective.kind !== "notFound"
            ? {
                kind: "manual" as const,
                x: effective.x,
                y: effective.y,
                width: effective.width,
                height: effective.height,
                rotation: effective.rotation
              }
            : null;
      if (!base) return;
      const next: PageOverride = {
        kind: "manual",
        x: patch.x ?? base.x,
        y: patch.y ?? base.y,
        width: patch.width ?? base.width,
        height: patch.height ?? base.height,
        rotation: patch.rotation ?? base.rotation
      };
      onPageOverrideChange(page, next, options);
    } else {
      onConfigChange(patch, options);
    }
  }

  // ---- Signature interaction handlers ----
  function startMove(e: React.PointerEvent) {
    if (!cfg || !viewTransform || !pdf) return;
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const p = localCanvasPoint(e);
    if (!p) return;
    const startCx = effectivePos?.x ?? cfg.x;
    const startCy = effectivePos?.y ?? cfg.y;
    ensureOverrideSeed();
    const next: DragMode = {
      kind: "move",
      startCanvas: p,
      startCx,
      startCy
    };
    dragRef.current = next;
    setDrag(next);
  }

  function startResize(e: React.PointerEvent) {
    if (!cfg || !signature || !viewTransform) return;
    if (!effective || effective.kind === "skip" || effective.kind === "notFound") {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const cx = effective.x;
    const cy = effective.y;
    const w = effective.width;
    const h = effective.height;
    const rot = effective.rotation;
    ensureOverrideSeed();
    const tlOffsetWorld = rotatePoint(
      { x: -w / 2, y: h / 2 },
      { x: 0, y: 0 },
      -rot
    );
    const next: DragMode = {
      kind: "resize",
      anchorPdf: { x: cx + tlOffsetWorld.x, y: cy + tlOffsetWorld.y },
      rotationDeg: rot,
      aspectRatio: signature.aspectRatio
    };
    dragRef.current = next;
    setDrag(next);
  }

  function startRotate(e: React.PointerEvent) {
    if (!cfg || !viewTransform) return;
    if (!effective || effective.kind === "skip" || effective.kind === "notFound") {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const p = localCanvasPoint(e);
    if (!p) return;
    const inS = inputScale();
    const cx = effective.x;
    const cy = effective.y;
    ensureOverrideSeed();
    // PDF center → canvas-displayed coords.
    const center = {
      x: cx * inS,
      y: (viewTransform.pageHeight - cy) * inS
    };
    const start = angleFromCenter(p, center);
    const next: DragMode = {
      kind: "rotate",
      startAngle: start,
      startRotation: effective.rotation
    };
    dragRef.current = next;
    setDrag(next);
  }

  // Keyboard fallback for the resize handle: arrow keys nudge width (and the
  // height follows aspect ratio); Shift uses 10× steps. Re-clamps to stay
  // inside the page like the pointer path.
  function onResizeHandleKeyDown(e: React.KeyboardEvent) {
    if (!cfg || !signature || !viewTransform) return;
    const step = e.shiftKey ? 10 : 1;
    let dw = 0;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") dw = step;
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") dw = -step;
    else return;
    e.preventDefault();
    e.stopPropagation();
    const minW = 20;
    const aspect = signature.aspectRatio;
    const maxW = Math.max(
      minW,
      Math.min(viewTransform.pageWidth, viewTransform.pageHeight / aspect)
    );
    const newW = clamp(cfg.width + dw, minW, maxW);
    const newH = newW * aspect;
    applyManipulationPatch(
      { width: newW, height: newH },
      { historyDebounce: true }
    );
  }

  // Keyboard fallback for the rotate handle: ←/→ rotate by 5° (15° with
  // Shift); R / Shift+R also rotate. Normalised to keep angles bounded.
  function onRotateHandleKeyDown(e: React.KeyboardEvent) {
    if (!cfg) return;
    const step = e.shiftKey ? 15 : 5;
    let delta = 0;
    if (e.key === "ArrowRight") delta = step;
    else if (e.key === "ArrowLeft") delta = -step;
    else if (e.key === "r" || e.key === "R") delta = e.shiftKey ? -step : step;
    else return;
    e.preventDefault();
    e.stopPropagation();
    applyManipulationPatch(
      { rotation: normalizeAngle(cfg.rotation + delta) },
      { historyDebounce: true }
    );
  }

  function onSignaturePointerMove(e: React.PointerEvent) {
    const d = dragRef.current;
    if (d.kind === "none") return;
    if (!cfg || !pdf || !viewTransform) return;
    const p = localCanvasPoint(e);
    if (!p) return;
    const inS = inputScale();
    let patch: Partial<PdfDocEntry["config"]> | null = null;
    let snapX: number | null = null;
    let snapY: number | null = null;
    if (d.kind === "move") {
      const dxCanvas = p.x - d.startCanvas.x;
      const dyCanvas = p.y - d.startCanvas.y;
      const dxPdf = dxCanvas / inS;
      const dyPdf = dyCanvas / inS;
      // Use the page's effective size when an override changed it; otherwise
      // fall back to cfg. Keeps the whole signature on-page during drag.
      const sigW =
        effective && effective.kind !== "skip" && effective.kind !== "notFound"
          ? effective.width
          : cfg.width;
      const sigH =
        effective && effective.kind !== "skip" && effective.kind !== "notFound"
          ? effective.height
          : cfg.height;
      const halfW = sigW / 2;
      const halfH = sigH / 2;
      let newCx = clamp(
        d.startCx + dxPdf,
        halfW,
        Math.max(halfW, viewTransform.pageWidth - halfW)
      );
      let newCy = clamp(
        d.startCy - dyPdf,
        halfH,
        Math.max(halfH, viewTransform.pageHeight - halfH)
      );
      if (!e.shiftKey && cfg) {
        const SNAP = 6;
        const MARGIN = 36;
        const snapsX = [
          MARGIN + halfW,
          viewTransform.pageWidth / 2,
          viewTransform.pageWidth - MARGIN - halfW
        ];
        const snapsY = [
          MARGIN + halfH,
          viewTransform.pageHeight / 2,
          viewTransform.pageHeight - MARGIN - halfH
        ];
        for (const s of snapsX) {
          if (Math.abs(newCx - s) < SNAP) {
            newCx = s;
            snapX = s;
            break;
          }
        }
        for (const s of snapsY) {
          if (Math.abs(newCy - s) < SNAP) {
            newCy = s;
            snapY = s;
            break;
          }
        }
      }
      patch = { x: newCx, y: newCy };
    } else if (d.kind === "resize") {
      // Convert canvas-displayed coords to PDF coords using inputScale.
      const cursorPdf = {
        x: p.x / inS,
        y: viewTransform.pageHeight - p.y / inS
      };
      const delta = {
        x: cursorPdf.x - d.anchorPdf.x,
        y: cursorPdf.y - d.anchorPdf.y
      };
      const local = rotatePoint(delta, { x: 0, y: 0 }, d.rotationDeg);
      const minW = 20;
      // Cap width at the page so the user can't drag the signature larger
      // than the canvas — past that point the bounding box leaves the page
      // and the signature gets clipped on sign with no obvious cause.
      const maxW = Math.max(
        minW,
        Math.min(viewTransform.pageWidth, viewTransform.pageHeight / d.aspectRatio)
      );
      let newW = Math.max(minW, Math.min(maxW, local.x));
      let newH = newW * d.aspectRatio;
      const offset = rotatePoint(
        { x: newW / 2, y: -newH / 2 },
        { x: 0, y: 0 },
        -d.rotationDeg
      );
      patch = {
        width: newW,
        height: newH,
        x: d.anchorPdf.x + offset.x,
        y: d.anchorPdf.y + offset.y
      };
    } else if (d.kind === "rotate") {
      const cx =
        effective && effective.kind !== "skip" && effective.kind !== "notFound"
          ? effective.x
          : cfg.x;
      const cy =
        effective && effective.kind !== "skip" && effective.kind !== "notFound"
          ? effective.y
          : cfg.y;
      const center = {
        x: cx * inS,
        y: (viewTransform.pageHeight - cy) * inS
      };
      const cur = angleFromCenter(p, center);
      const delta = cur - d.startAngle;
      let next = d.startRotation + delta;
      if (e.shiftKey) next = Math.round(next / 15) * 15;
      // Keep rotation bounded so multiple turns don't accumulate to ±∞.
      patch = { rotation: normalizeAngle(next) };
    }
    if (!patch) return;
    pendingConfigRef.current = {
      patch,
      snap: { x: snapX, y: snapY }
    };
    scheduleRaf(() => {
      const pending = pendingConfigRef.current;
      pendingConfigRef.current = null;
      if (!pending) return;
      setSnapHints((prev) =>
        prev.x === pending.snap.x && prev.y === pending.snap.y
          ? prev
          : pending.snap
      );
      // Route the patch through the unified writer so it lands on the
      // page override when an anchor is active (or there's already an
      // override here), or on cfg in plain fixed mode.
      applyManipulationPatch(pending.patch, { historyDebounce: true });
    });
  }

  function onSignaturePointerUp(e: React.PointerEvent) {
    const d = dragRef.current;
    if (d.kind === "none") return;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      /* */
    }
    if (d.kind === "move" || d.kind === "resize" || d.kind === "rotate") {
      onConfigChange({}, { flushHistory: true });
    }
    setSnapHints({ x: null, y: null });
    dragRef.current = { kind: "none" };
    setDrag({ kind: "none" });
  }

  // Overlay style: signature in canvas-displayed coords. Hidden when the
  // effective state on this page is `skip` or `notFound` so the user
  // doesn't see a signature where none will be drawn.
  const overlayStyle: React.CSSProperties | null = useMemo(() => {
    if (!cfg || !signature || !viewTransform || !showSignatureOnPage) return null;
    if (!effective || effective.kind === "skip" || effective.kind === "notFound") {
      return null;
    }
    const center = pdfToCanvas({ x: effective.x, y: effective.y }, viewTransform);
    const widthPx = effective.width * viewTransform.scale;
    const heightPx = effective.height * viewTransform.scale;
    return {
      position: "absolute",
      left: `${center.x - widthPx / 2}px`,
      top: `${center.y - heightPx / 2}px`,
      width: `${widthPx}px`,
      height: `${heightPx}px`,
      transform: `rotate(${effective.rotation}deg)`,
      transformOrigin: "center center",
      pointerEvents: "auto",
      cursor: drag.kind === "move" ? "grabbing" : "grab",
      opacity: cfg.opacity
    };
  }, [
    cfg,
    signature,
    viewTransform,
    showSignatureOnPage,
    drag.kind,
    effective
  ]);

  // ---- Toolbar actions ----
  // Honour prefers-reduced-motion: skip the 200ms zoom animation entirely
  // when the user has it on. Same pattern as PdfList.tsx.
  const prefersReducedMotion =
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const animMs = prefersReducedMotion ? 0 : 200;
  function zoomIn() {
    transformRef.current?.zoomIn(0.25, animMs);
  }
  function zoomOut() {
    transformRef.current?.zoomOut(0.25, animMs);
  }
  // centerView keeps the page centred in the viewer while changing scale,
  // instead of yanking position back to (0,0) — which would slide the page
  // off-screen if the user had previously panned.
  function fitPage() {
    transformRef.current?.centerView(fitScale, animMs);
  }
  function setExactScale(scale: number) {
    transformRef.current?.centerView(scale, animMs);
  }
  function fitWidth() {
    if (!viewTransform || containerSize.w <= 0) return;
    const target = clamp(
      (containerSize.w - FIT_PAD) / viewTransform.pageWidth,
      MIN_SCALE,
      MAX_SCALE
    );
    transformRef.current?.centerView(target, animMs);
  }

  // Keyboard shortcuts: Ctrl/Cmd + = / + / − / 0 / 1 / 2
  useEffect(() => {
    function isTyping(el: EventTarget | null): boolean {
      if (!(el instanceof HTMLElement)) return false;
      const tag = el.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
      if (el.isContentEditable) return true;
      return false;
    }
    function onKey(e: KeyboardEvent) {
      if (!pdf) return;
      if (isTyping(e.target)) return;
      const meta = e.metaKey || e.ctrlKey;
      if (!meta) return;
      if (e.key === "=" || e.key === "+") {
        e.preventDefault();
        zoomIn();
      } else if (e.key === "-") {
        e.preventDefault();
        zoomOut();
      } else if (e.key === "0") {
        e.preventDefault();
        fitPage();
      } else if (e.key === "1") {
        e.preventDefault();
        setExactScale(1);
      } else if (e.key === "2") {
        e.preventDefault();
        fitWidth();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pdf, fitScale]);

  const isMac =
    typeof navigator !== "undefined" &&
    /Mac/i.test(navigator.userAgent || "");
  const cmd = isMac ? "⌘" : "Ctrl";
  const zoomPct = Math.round(currentScale * 100);
  const isFit = Math.abs(currentScale - fitScale) < 0.005;
  const modeLabel: string = isFit
    ? locale === "es"
      ? "Ajustado"
      : "Fit"
    : `${zoomPct}%`;

  // Close menu on outside click / Escape
  useEffect(() => {
    if (!menuOpen) return;
    function onDoc(e: MouseEvent) {
      const t = e.target as HTMLElement | null;
      if (t && t.closest(`.${styles.toolMenu}`)) return;
      if (t && t.closest(`.${styles.toolPct}`)) return;
      setMenuOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setMenuOpen(false);
    }
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const presets: Array<{ scale: number; label: string }> = [
    { scale: 0.5, label: "50%" },
    { scale: 0.75, label: "75%" },
    { scale: 1, label: "100%" },
    { scale: 1.25, label: "125%" },
    { scale: 1.5, label: "150%" },
    { scale: 2, label: "200%" }
  ];

  // Empty state
  if (!pdf) {
    return (
      <div className={styles.viewerEmpty}>
        <p>{t(locale, "viewer.empty")}</p>
      </div>
    );
  }

  function onViewerDoubleClick(e: React.MouseEvent) {
    // Don't reset if the doubleclick landed on the signature, an anchor
    // highlight, or any of the handles — those have their own behaviour
    // (the handlers stopPropagation, but be defensive).
    const target = e.target as HTMLElement;
    if (
      target.closest(`.${styles.signatureBox}`) ||
      target.closest(`.${styles.anchorHighlight}`)
    ) {
      return;
    }
    fitPage();
  }

  return (
    <div
      ref={containerRef}
      className={styles.viewer}
      onDoubleClick={onViewerDoubleClick}
    >
      <div className={styles.toolbar} role="toolbar" aria-label="Zoom">
        <button
          type="button"
          className={styles.toolBtn}
          onClick={zoomOut}
          aria-label={locale === "es" ? "Reducir" : "Zoom out"}
          title={`${locale === "es" ? "Reducir" : "Zoom out"} (${cmd}−)`}
          disabled={pdf.encrypted || currentScale <= MIN_SCALE + 0.001}
        >
          <svg width={14} height={14} viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round">
            <path d="M3 7h8" />
          </svg>
        </button>
        <button
          type="button"
          className={styles.toolPct}
          onClick={() => setMenuOpen((v) => !v)}
          aria-label={locale === "es" ? "Cambiar zoom" : "Change zoom"}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          disabled={pdf.encrypted}
        >
          <span className={styles.toolPctLabel}>{modeLabel}</span>
          <svg width={10} height={10} viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round">
            <path d="M2.5 4l2.5 2.5L7.5 4" />
          </svg>
        </button>
        <button
          type="button"
          className={styles.toolBtn}
          onClick={zoomIn}
          aria-label={locale === "es" ? "Aumentar" : "Zoom in"}
          title={`${locale === "es" ? "Aumentar" : "Zoom in"} (${cmd}+)`}
          disabled={pdf.encrypted || currentScale >= MAX_SCALE - 0.001}
        >
          <svg width={14} height={14} viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round">
            <path d="M3 7h8M7 3v8" />
          </svg>
        </button>
        {menuOpen && (
          <div className={styles.toolMenu} role="menu">
            <button
              type="button"
              role="menuitemradio"
              aria-checked={isFit}
              className={styles.toolMenuItem}
              onClick={() => {
                fitPage();
                setMenuOpen(false);
              }}
            >
              <span>{locale === "es" ? "Ajustar a la página" : "Fit page"}</span>
              <span className={styles.toolMenuKey}>{cmd} 0</span>
            </button>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={Math.abs(currentScale - 1) < 0.005}
              className={styles.toolMenuItem}
              onClick={() => {
                setExactScale(1);
                setMenuOpen(false);
              }}
            >
              <span>{locale === "es" ? "Tamaño real" : "Actual size"}</span>
              <span className={styles.toolMenuKey}>{cmd} 1</span>
            </button>
            <div className={styles.toolMenuSep} />
            {presets.map((p) => (
              <button
                key={p.scale}
                type="button"
                role="menuitemradio"
                aria-checked={Math.abs(currentScale - p.scale) < 0.005}
                className={styles.toolMenuItem}
                onClick={() => {
                  setExactScale(p.scale);
                  setMenuOpen(false);
                }}
              >
                <span>{p.label}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <TransformWrapper
        ref={transformRef}
        minScale={MIN_SCALE}
        maxScale={MAX_SCALE}
        initialScale={1}
        centerOnInit
        // step is multiplied by |deltaY| when `smooth` is on. 0.002 ≈ 20%
        // per mouse wheel tick (deltaY ~100), pinch trackpad gestures
        // double the zoom in a normal gesture — feels like Acrobat.
        wheel={{ step: 0.002 }}
        pinch={{ step: 5 }}
        // Custom doubleclick handler below resets to fit. Disable the
        // lib's built-in one (it would jump to initialScale=1, not fit).
        doubleClick={{ disabled: true }}
        panning={{ velocityDisabled: true }}
        // Keep the page from sliding out of the viewer; centre it when
        // it's smaller than the viewer (after zoom-out).
        limitToBounds
        centerZoomedOut
        smooth={!prefersReducedMotion}
        onTransform={onTransformed}
      >
        <TransformComponent
          wrapperClass={styles.transformWrapper}
        >
          <div className={styles.page}>
            <canvas ref={canvasRef} className={styles.pageCanvas} />
            {viewTransform &&
              !pdf.encrypted &&
              cfg &&
              signature &&
              anchors.map((a, i) => {
                const tl = pdfToCanvas(
                  { x: a.x, y: a.y + a.height },
                  viewTransform
                );
                const widthPx = a.width * viewTransform.scale;
                const heightPx = a.height * viewTransform.scale;
                const sigW = cfg.width;
                const sigH = cfg.height;
                const placement = placementFor(a);
                const previewCenter = placeAtAnchor(
                  a,
                  sigW,
                  sigH,
                  placement
                );
                const pc = pdfToCanvas(previewCenter, viewTransform);
                const pw = sigW * viewTransform.scale;
                const ph = sigH * viewTransform.scale;
                return (
                  <div key={i}>
                    <button
                      type="button"
                      className={styles.anchorHighlight}
                      style={{
                        left: `${tl.x}px`,
                        top: `${tl.y}px`,
                        width: `${widthPx}px`,
                        height: `${heightPx}px`
                      }}
                      title={a.text}
                      onPointerDown={(e) => {
                        // preventDefault suppresses the synthesised mousedown
                        // that the lib listens for on `window` to start panning;
                        // stopPropagation alone wouldn't reach a window listener.
                        e.preventDefault();
                        e.stopPropagation();
                      }}
                      onMouseEnter={() => setHoveredAnchor(i)}
                      onMouseLeave={() =>
                        setHoveredAnchor((cur) => (cur === i ? null : cur))
                      }
                      onClick={(e) => {
                        e.stopPropagation();
                        placeOnAnchor(a);
                        setHoveredAnchor(null);
                      }}
                    />
                    {hoveredAnchor === i && (
                      <div
                        className={styles.anchorPreview}
                        style={{
                          left: `${pc.x - pw / 2}px`,
                          top: `${pc.y - ph / 2}px`,
                          width: `${pw}px`,
                          height: `${ph}px`
                        }}
                        aria-hidden="true"
                      >
                        <img
                          src={signature.source.dataUrl}
                          alt=""
                          className={styles.anchorPreviewImg}
                          draggable={false}
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            {viewTransform && snapHints.x !== null && (
              <div
                className={styles.snapGuideV}
                style={{ left: `${snapHints.x * viewTransform.scale}px` }}
                aria-hidden="true"
              />
            )}
            {viewTransform && snapHints.y !== null && (
              <div
                className={styles.snapGuideH}
                style={{
                  top: `${(viewTransform.pageHeight - snapHints.y) * viewTransform.scale}px`
                }}
                aria-hidden="true"
              />
            )}
            {/* Banner: anchor active but text not found on this page.
                Replaces the old "signature lands at random coords" behaviour
                with explicit feedback + the option to add a manual signature
                here (creates a manual override on this page only). */}
            {cfg && cfg.anchor && effective?.kind === "notFound" && (
              <div className={styles.notFoundBanner} role="status">
                <span>
                  {t(locale, "viewer.notFoundIntro")}{" "}
                  <span className={styles.notFoundBannerKw}>
                    "{cfg.anchor.text}"
                  </span>{" "}
                  {t(locale, "viewer.notFoundOnPage")}
                </span>
                <button
                  type="button"
                  className={styles.notFoundBannerAction}
                  onClick={() => {
                    if (!viewTransform) return;
                    // Seed a manual override at the centre of the page so
                    // the user has something to drag.
                    onPageOverrideChange(
                      page,
                      {
                        kind: "manual",
                        x: viewTransform.pageWidth / 2,
                        y: viewTransform.pageHeight / 2,
                        width: cfg.width,
                        height: cfg.height,
                        rotation: cfg.rotation
                      },
                      { flushHistory: true }
                    );
                  }}
                >
                  {t(locale, "viewer.notFoundAddManual")}
                </button>
              </div>
            )}
            {overlayStyle && signature && (
              <div
                ref={overlayRef}
                className={styles.signatureBox}
                style={overlayStyle}
                onPointerDown={startMove}
                onPointerMove={onSignaturePointerMove}
                onPointerUp={onSignaturePointerUp}
                onPointerCancel={onSignaturePointerUp}
              >
                <img
                  src={signature.source.dataUrl}
                  alt=""
                  className={styles.signatureImg}
                  draggable={false}
                />
                {/* Status badge: shows what's driving the signature on
                    this page and lets the user revert a manual override. */}
                {effective?.kind === "anchored" && cfg?.anchor && (
                  <div
                    className={`${styles.statusBadge} ${styles.statusBadgeAnchored}`}
                    onPointerDown={(e) => e.stopPropagation()}
                  >
                    <span>
                      {t(locale, "viewer.statusAnchored", {
                        kw: cfg.anchor.text
                      })}
                    </span>
                  </div>
                )}
                {effective?.kind === "manual" && (
                  <div
                    className={`${styles.statusBadge} ${styles.statusBadgeManual}`}
                    onPointerDown={(e) => e.stopPropagation()}
                  >
                    <span>{t(locale, "viewer.statusManual")}</span>
                    {cfg?.anchor && (
                      <button
                        type="button"
                        className={styles.statusBadgeAction}
                        onClick={(e) => {
                          e.stopPropagation();
                          onPageOverrideChange(page, null, {
                            flushHistory: true
                          });
                        }}
                      >
                        {t(locale, "viewer.statusReanchor")}
                      </button>
                    )}
                  </div>
                )}
                <div className={styles.bbox} />
                <div
                  className={styles.handleResize}
                  style={{ cursor: resizeCursorFor(cfg?.rotation ?? 0) }}
                  onPointerDown={startResize}
                  onPointerMove={onSignaturePointerMove}
                  onPointerUp={onSignaturePointerUp}
                  onPointerCancel={onSignaturePointerUp}
                  onKeyDown={onResizeHandleKeyDown}
                  role="button"
                  tabIndex={0}
                  aria-label={
                    locale === "es" ? "Redimensionar" : "Resize"
                  }
                />
                <div
                  className={styles.handleRotateLine}
                  style={{ height: `${ROTATE_HANDLE_OFFSET_PX}px` }}
                />
                <div
                  className={styles.handleRotate}
                  style={{ top: `-${ROTATE_HANDLE_OFFSET_PX + 6}px` }}
                  onPointerDown={startRotate}
                  onPointerMove={onSignaturePointerMove}
                  onPointerUp={onSignaturePointerUp}
                  onPointerCancel={onSignaturePointerUp}
                  onKeyDown={onRotateHandleKeyDown}
                  role="button"
                  tabIndex={0}
                  aria-label={locale === "es" ? "Rotar" : "Rotate"}
                />
              </div>
            )}
          </div>
        </TransformComponent>
      </TransformWrapper>

      {pdf.encrypted && (
        <div className={styles.errorOverlay}>{t(locale, "viewer.encrypted")}</div>
      )}
      {renderError === "encrypted" && !pdf.encrypted && (
        <div className={styles.errorOverlay}>{t(locale, "viewer.encrypted")}</div>
      )}
      {renderError === "corrupt" && !pdf.encrypted && (
        <div className={styles.errorOverlay}>{t(locale, "viewer.corruptPage")}</div>
      )}
      {pdf.alreadySigned && (
        <div className={styles.warnBanner} role="alert">
          {t(locale, "viewer.alreadySigned")}
        </div>
      )}
      {pdf.mixedOrientations && (
        <div className={styles.warnBanner}>
          {t(locale, "viewer.mixedOrientations")}
        </div>
      )}
      {pdf.hasRotatedPages && !pdf.mixedOrientations && (
        <div className={styles.warnBanner}>
          {t(locale, "viewer.rotatedPages")}
        </div>
      )}
    </div>
  );
}

