import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist/types/src/display/api";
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
  type PageSize,
  type RenderJob,
  baseDeviceScale,
  devicePixelRatioCapped,
  paintPagePreview,
  releasePage,
  renderPage
} from "./lib/pdfRenderer";
import {
  type Point,
  clamp,
  normalizeAngle,
  rotatePoint
} from "./lib/geometry";
import {
  type TextAnchor,
  findAnchorsOnPage,
  getKeywordsFor,
  placeAtAnchor,
  placementForCustomMatch
} from "./lib/textAnchors";
import { type EffectiveState, computeEffective } from "./lib/placement";

const ROTATE_HANDLE_OFFSET_PX = 25;
/** Wait this long after the zoom stops changing before re-rasterising. */
const RERENDER_DELAY_MS = 140;
/** Extra margin (CSS px) rendered around the viewport by the detail layer. */
const DETAIL_MARGIN_PX = 240;

type ChangeOptions = { historyDebounce?: boolean; flushHistory?: boolean };

interface Props {
  locale: Locale;
  pdf: PdfDocEntry;
  doc: PDFDocumentProxy | null;
  pageNumber: number;
  size: PageSize;
  /** CSS pixels per PDF point. */
  scale: number;
  top: number;
  left: number;
  /** Rounded CSS box of the page. */
  width: number;
  height: number;
  signature: Signature | null;
  customKeywords: CustomKeyword[];
  isCurrent: boolean;
  /** Bumped by the viewer once scrolling / zooming has settled. */
  settleTick: number;
  getViewportEl: () => HTMLElement | null;
  onConfigChange: (next: Partial<PdfDocEntry["config"]>, options: ChangeOptions) => void;
  onPageOverrideChange: (
    pageNumber: number,
    override: PageOverride | null,
    options: ChangeOptions
  ) => void;
  onEffectiveChange?: (state: EffectiveState | null) => void;
  onAnchorPlaced?: (keyword: string, placement: AnchorPlacement) => void;
  onActivate: (pageNumber: number) => void;
}

type DragMode =
  | { kind: "none" }
  | { kind: "move"; startLocal: Point; startCx: number; startCy: number }
  | {
      kind: "resize";
      anchorPdf: Point;
      rotationDeg: number;
      aspectRatio: number;
    }
  | { kind: "rotate"; startAngle: number; startRotation: number };

function angleFromCenter(p: Point, center: Point): number {
  return (Math.atan2(p.y - center.y, p.x - center.x) * 180) / Math.PI;
}

function resizeCursorFor(rotationDeg: number): string {
  const a = (((45 + rotationDeg) % 180) + 180) % 180;
  if (a < 22.5 || a >= 157.5) return "ew-resize";
  if (a < 67.5) return "nwse-resize";
  if (a < 112.5) return "ns-resize";
  return "nesw-resize";
}

function PdfPage(props: Props) {
  const {
    locale,
    pdf,
    doc,
    pageNumber,
    size,
    scale,
    signature,
    customKeywords,
    isCurrent,
    settleTick,
    onConfigChange,
    onPageOverrideChange,
    onEffectiveChange,
    onAnchorPlaced,
    onActivate
  } = props;

  const pageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const detailRef = useRef<HTMLCanvasElement | null>(null);
  const [painted, setPainted] = useState(false);
  const [renderFailed, setRenderFailed] = useState(false);

  // ----- Whole-page canvas -------------------------------------------------
  // The canvas is sized by CSS to the page box, so a zoom change shows up
  // instantly (the old bitmap is stretched) and the sharp re-render lands a
  // moment after the gesture ends.
  const targetDeviceScale = baseDeviceScale(size, scale);
  // Quantise so sub-pixel layout changes don't trigger a re-render.
  const renderKey = Math.round(targetDeviceScale * 200);
  const hasPaintedRef = useRef(false);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!doc || !canvas) return;
    let job: RenderJob | null = null;
    let disposed = false;
    if (!hasPaintedRef.current && paintPagePreview(pdf.id, pageNumber, canvas)) {
      hasPaintedRef.current = true;
      setPainted(true);
    }
    const run = () => {
      job = renderPage(doc, pageNumber, canvas, {
        deviceScale: renderKey / 200,
        previewKey: { pdfId: pdf.id, pageNumber }
      });
      job.promise
        .then((ok) => {
          if (!ok || disposed) return;
          hasPaintedRef.current = true;
          setPainted(true);
          setRenderFailed(false);
        })
        .catch(() => {
          if (!disposed) setRenderFailed(true);
        });
    };
    // First paint goes out immediately; later ones (zoom) are debounced so a
    // pinch gesture doesn't rasterise the page for every intermediate scale.
    const delay = hasPaintedRef.current ? RERENDER_DELAY_MS : 0;
    const timer = window.setTimeout(run, delay);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      job?.cancel();
    };
  }, [doc, pdf.id, pageNumber, renderKey]);

  // Free pdf.js page state when the page leaves the virtualised window.
  useEffect(() => {
    if (!doc) return;
    return () => releasePage(doc, pageNumber);
  }, [doc, pageNumber]);

  // ----- Detail layer ------------------------------------------------------
  // Past the whole-page pixel budget, paint only the visible region at full
  // resolution on a second canvas laid over the (softer) base canvas.
  const needsDetail =
    scale * devicePixelRatioCapped() > targetDeviceScale * 1.02;
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  useEffect(() => {
    const detail = detailRef.current;
    const pageEl = pageRef.current;
    if (!detail || !pageEl) return;
    if (!doc || !needsDetail) {
      detail.style.display = "none";
      return;
    }
    const viewportEl = props.getViewportEl();
    if (!viewportEl) return;
    const pr = pageEl.getBoundingClientRect();
    const vr = viewportEl.getBoundingClientRect();
    // Visible part of the page, in CSS px relative to the page box.
    const x0 = Math.max(0, vr.left - DETAIL_MARGIN_PX - pr.left);
    const y0 = Math.max(0, vr.top - DETAIL_MARGIN_PX - pr.top);
    const x1 = Math.min(pr.width, vr.right + DETAIL_MARGIN_PX - pr.left);
    const y1 = Math.min(pr.height, vr.bottom + DETAIL_MARGIN_PX - pr.top);
    if (x1 <= x0 || y1 <= y0) {
      detail.style.display = "none";
      return;
    }
    // Actual CSS px per point (the page box is rounded to whole pixels).
    const cssScale = pr.width / size.width;
    const deviceScale = cssScale * devicePixelRatioCapped();
    const ratio = deviceScale / cssScale;
    const clip = {
      x: Math.floor(x0 * ratio),
      y: Math.floor(y0 * ratio),
      width: Math.ceil((x1 - x0) * ratio),
      height: Math.ceil((y1 - y0) * ratio)
    };
    let disposed = false;
    // Render into a scratch canvas and swap, so position + pixels change in
    // the same frame.
    const scratch = document.createElement("canvas");
    const job = renderPage(doc, pageNumber, scratch, { deviceScale, clip });
    job.promise
      .then((ok) => {
        if (!ok || disposed) return;
        detail.width = scratch.width;
        detail.height = scratch.height;
        detail.getContext("2d")?.drawImage(scratch, 0, 0);
        // Percentages keep the layer glued to the page while a later zoom
        // stretches it, until the next settle re-renders it.
        const pw = pr.width * ratio;
        const ph = pr.height * ratio;
        detail.style.left = `${(clip.x / pw) * 100}%`;
        detail.style.top = `${(clip.y / ph) * 100}%`;
        detail.style.width = `${(clip.width / pw) * 100}%`;
        detail.style.height = `${(clip.height / ph) * 100}%`;
        detail.style.display = "block";
      })
      .catch(() => {
        /* the base canvas still shows the page */
      });
    return () => {
      disposed = true;
      job.cancel();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, pageNumber, needsDetail, settleTick, size.width]);

  // ----- Anchor scan -------------------------------------------------------
  const [anchors, setAnchors] = useState<TextAnchor[] | null>(null);
  const [hoveredAnchor, setHoveredAnchor] = useState<number | null>(null);
  const customKwKey = customKeywords
    .map((k) => `${k.text}|${k.placement}`)
    .join("§");
  useEffect(() => {
    let cancelled = false;
    const id = window.setTimeout(() => {
      findAnchorsOnPage(
        pdf.id,
        pdf.arrayBuffer,
        pageNumber,
        [...getKeywordsFor(locale), ...customKeywords.map((k) => k.text)],
        20
      )
        .then((found) => {
          if (!cancelled) setAnchors(found);
        })
        .catch(() => {
          if (!cancelled) setAnchors([]);
        });
    }, 60);
    return () => {
      cancelled = true;
      window.clearTimeout(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdf.id, pdf.arrayBuffer, pageNumber, locale, customKwKey]);

  // ----- Effective placement on this page ----------------------------------
  const cfg = pdf.config;
  const showSignatureOnPage =
    !!signature &&
    cfg.signatureId === signature.id &&
    ruleIncludesPage(cfg.pageRule, pageNumber, pdf.pageCount);

  const effective = useMemo(
    () => computeEffective(cfg, pageNumber, anchors, size),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      cfg.anchor?.text,
      cfg.anchor?.placement,
      cfg.x,
      cfg.y,
      cfg.width,
      cfg.height,
      cfg.rotation,
      cfg.pageOverrides,
      pageNumber,
      anchors,
      size.width,
      size.height
    ]
  );
  const placed = effective && effective.kind !== "skip" ? effective : null;

  useEffect(() => {
    if (isCurrent) onEffectiveChange?.(showSignatureOnPage ? effective : null);
  }, [isCurrent, effective, showSignatureOnPage, onEffectiveChange]);

  // Direct manipulation writes to the per-page override when an anchor is
  // active (or this page already has an override), so the global rule keeps
  // applying everywhere else. In plain fixed mode it writes to cfg.x/y.
  const writesToOverride = !!cfg.anchor || cfg.pageOverrides?.[pageNumber] != null;

  function placementFor(anchor: TextAnchor): AnchorPlacement {
    const userPlacement = placementForCustomMatch(anchor, customKeywords);
    if (userPlacement) return userPlacement;
    const margin = 6;
    return anchor.y - margin - cfg.height < 0 ? "above" : "below";
  }

  function placeOnAnchor(anchor: TextAnchor) {
    const placement = placementFor(anchor);
    // Clicking a highlight means "anchor on this text". cfg.x/y are left
    // alone so the user's manual default stays as the fallback for pages
    // without the text; any override on this page is cleared so the anchor
    // takes effect here immediately.
    onPageOverrideChange(pageNumber, null, { flushHistory: false });
    onConfigChange(
      { anchor: { text: anchor.text, placement } },
      { flushHistory: true }
    );
    onAnchorPlaced?.(anchor.text, placement);
  }

  function applyManipulationPatch(
    patch: {
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      rotation?: number;
    },
    options: ChangeOptions
  ) {
    if (!writesToOverride) {
      onConfigChange(patch, options);
      return;
    }
    const current = cfg.pageOverrides?.[pageNumber];
    const base = current?.kind === "manual" ? { ...placed, ...current } : placed;
    if (!base) return;
    onPageOverrideChange(
      pageNumber,
      {
        kind: "manual",
        x: patch.x ?? base.x,
        y: patch.y ?? base.y,
        width: patch.width ?? base.width,
        height: patch.height ?? base.height,
        rotation: patch.rotation ?? base.rotation
      },
      options
    );
  }

  // ----- Pointer interaction ----------------------------------------------
  const [dragKind, setDragKind] = useState<DragMode["kind"]>("none");
  const dragRef = useRef<DragMode>({ kind: "none" });
  const [snapHints, setSnapHints] = useState<{ x: number | null; y: number | null }>({
    x: null,
    y: null
  });
  const rafRef = useRef<number | null>(null);
  const pendingRef = useRef<{
    patch: { x?: number; y?: number; width?: number; height?: number; rotation?: number };
    snap: { x: number | null; y: number | null };
  } | null>(null);
  // The flush runs in a rAF, a frame after the pointer event that queued it;
  // keep a pointer to the latest closure so it never applies a patch against
  // stale props.
  const applyRef = useRef(applyManipulationPatch);
  applyRef.current = applyManipulationPatch;

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  function flushPending() {
    rafRef.current = null;
    const pending = pendingRef.current;
    pendingRef.current = null;
    if (!pending) return;
    setSnapHints((prev) =>
      prev.x === pending.snap.x && prev.y === pending.snap.y ? prev : pending.snap
    );
    applyRef.current(pending.patch, { historyDebounce: true });
  }

  /** Pointer position in CSS px relative to the page box, plus the live
   * CSS-px-per-point factor (read from the DOM so it's right mid-zoom). */
  function locate(e: { clientX: number; clientY: number }) {
    const el = pageRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    return {
      p: { x: e.clientX - rect.left, y: e.clientY - rect.top },
      s: rect.width / size.width
    };
  }

  function beginDrag(e: React.PointerEvent, mode: DragMode) {
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    onActivate(pageNumber);
    dragRef.current = mode;
    setDragKind(mode.kind);
  }

  function startMove(e: React.PointerEvent) {
    if (e.button !== 0 || !placed) return;
    const at = locate(e);
    if (!at) return;
    beginDrag(e, {
      kind: "move",
      startLocal: at.p,
      startCx: placed.x,
      startCy: placed.y
    });
  }

  function startResize(e: React.PointerEvent) {
    if (e.button !== 0 || !placed || !signature) return;
    const { x: cx, y: cy, width: w, height: h, rotation: rot } = placed;
    const tlOffset = rotatePoint({ x: -w / 2, y: h / 2 }, { x: 0, y: 0 }, -rot);
    beginDrag(e, {
      kind: "resize",
      anchorPdf: { x: cx + tlOffset.x, y: cy + tlOffset.y },
      rotationDeg: rot,
      aspectRatio: signature.preview.aspectRatio
    });
  }

  function startRotate(e: React.PointerEvent) {
    if (e.button !== 0 || !placed) return;
    const at = locate(e);
    if (!at) return;
    const center = { x: placed.x * at.s, y: (size.height - placed.y) * at.s };
    beginDrag(e, {
      kind: "rotate",
      startAngle: angleFromCenter(at.p, center),
      startRotation: placed.rotation
    });
  }

  function onPointerMove(e: React.PointerEvent) {
    const d = dragRef.current;
    if (d.kind === "none" || !placed) return;
    const at = locate(e);
    if (!at) return;
    const { p, s } = at;
    let patch: NonNullable<typeof pendingRef.current>["patch"] | null = null;
    let snapX: number | null = null;
    let snapY: number | null = null;
    if (d.kind === "move") {
      const halfW = placed.width / 2;
      const halfH = placed.height / 2;
      let newCx = clamp(
        d.startCx + (p.x - d.startLocal.x) / s,
        halfW,
        Math.max(halfW, size.width - halfW)
      );
      let newCy = clamp(
        d.startCy - (p.y - d.startLocal.y) / s,
        halfH,
        Math.max(halfH, size.height - halfH)
      );
      if (!e.shiftKey) {
        // Snap distance is constant on screen, whatever the zoom.
        const snapDist = 6 / s;
        const MARGIN = 36;
        const snapsX = [MARGIN + halfW, size.width / 2, size.width - MARGIN - halfW];
        const snapsY = [MARGIN + halfH, size.height / 2, size.height - MARGIN - halfH];
        const sx = snapsX.find((v) => Math.abs(newCx - v) < snapDist);
        const sy = snapsY.find((v) => Math.abs(newCy - v) < snapDist);
        if (sx !== undefined) newCx = snapX = sx;
        if (sy !== undefined) newCy = snapY = sy;
      }
      patch = { x: newCx, y: newCy };
    } else if (d.kind === "resize") {
      const cursorPdf = { x: p.x / s, y: size.height - p.y / s };
      const local = rotatePoint(
        { x: cursorPdf.x - d.anchorPdf.x, y: cursorPdf.y - d.anchorPdf.y },
        { x: 0, y: 0 },
        d.rotationDeg
      );
      const minW = 20;
      // Cap at the page so the box can't grow past it and get clipped.
      const maxW = Math.max(minW, Math.min(size.width, size.height / d.aspectRatio));
      const newW = clamp(local.x, minW, maxW);
      const newH = newW * d.aspectRatio;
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
    } else {
      const center = { x: placed.x * s, y: (size.height - placed.y) * s };
      let next = d.startRotation + angleFromCenter(p, center) - d.startAngle;
      if (e.shiftKey) next = Math.round(next / 15) * 15;
      patch = { rotation: normalizeAngle(next) };
    }
    pendingRef.current = { patch, snap: { x: snapX, y: snapY } };
    if (rafRef.current === null) rafRef.current = requestAnimationFrame(flushPending);
  }

  function onPointerUp(e: React.PointerEvent) {
    if (dragRef.current.kind === "none") return;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      /* already released */
    }
    // Commit the last queued move before closing the history entry.
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      flushPending();
    }
    onConfigChange({}, { flushHistory: true });
    setSnapHints({ x: null, y: null });
    dragRef.current = { kind: "none" };
    setDragKind("none");
  }

  // Keyboard fallbacks for the handles (focus them with Tab).
  function onResizeKeyDown(e: React.KeyboardEvent) {
    if (!placed || !signature) return;
    const step = e.shiftKey ? 10 : 1;
    let dw = 0;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") dw = step;
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") dw = -step;
    else return;
    e.preventDefault();
    e.stopPropagation();
    const aspect = signature.preview.aspectRatio;
    const minW = 20;
    const maxW = Math.max(minW, Math.min(size.width, size.height / aspect));
    const newW = clamp(placed.width + dw, minW, maxW);
    applyManipulationPatch(
      { width: newW, height: newW * aspect },
      { historyDebounce: true }
    );
  }

  function onRotateKeyDown(e: React.KeyboardEvent) {
    if (!placed) return;
    const step = e.shiftKey ? 15 : 5;
    let delta = 0;
    if (e.key === "ArrowRight") delta = step;
    else if (e.key === "ArrowLeft") delta = -step;
    else return;
    e.preventDefault();
    e.stopPropagation();
    applyManipulationPatch(
      { rotation: normalizeAngle(placed.rotation + delta) },
      { historyDebounce: true }
    );
  }

  // ----- Render ------------------------------------------------------------
  const toCss = (pt: number) => pt * scale;

  return (
    <div
      ref={pageRef}
      className={styles.page}
      data-page={pageNumber}
      data-current={isCurrent || undefined}
      style={{
        top: props.top,
        left: props.left,
        width: props.width,
        height: props.height
      }}
      onPointerDownCapture={() => onActivate(pageNumber)}
    >
      <canvas
        ref={canvasRef}
        className={styles.pageCanvas}
        data-painted={painted || undefined}
      />
      <canvas ref={detailRef} className={styles.pageDetail} />
      {!painted && !renderFailed && (
        <div className={styles.pageLoading} aria-hidden="true" />
      )}
      {renderFailed && (
        <div className={styles.pageError} role="alert">
          {t(locale, "viewer.corruptPage")}
        </div>
      )}

      {signature &&
        anchors?.map((a, i) => {
          const placement = placementFor(a);
          const preview = placeAtAnchor(a, cfg.width, cfg.height, placement, 6, size);
          return (
            <div key={i}>
              <button
                type="button"
                className={styles.anchorHighlight}
                style={{
                  left: toCss(a.x),
                  top: toCss(size.height - a.y - a.height),
                  width: toCss(a.width),
                  height: toCss(a.height)
                }}
                title={t(locale, "viewer.anchorHere", { kw: a.text })}
                aria-label={t(locale, "viewer.anchorHere", { kw: a.text })}
                onPointerDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onMouseEnter={() => setHoveredAnchor(i)}
                onMouseLeave={() =>
                  setHoveredAnchor((cur) => (cur === i ? null : cur))
                }
                onFocus={() => setHoveredAnchor(i)}
                onBlur={() => setHoveredAnchor((cur) => (cur === i ? null : cur))}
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
                    left: toCss(preview.x - cfg.width / 2),
                    top: toCss(size.height - preview.y - cfg.height / 2),
                    width: toCss(cfg.width),
                    height: toCss(cfg.height)
                  }}
                  aria-hidden="true"
                >
                  <img
                    src={signature.preview.dataUrl}
                    alt=""
                    className={styles.anchorPreviewImg}
                    draggable={false}
                  />
                </div>
              )}
            </div>
          );
        })}

      {snapHints.x !== null && (
        <div
          className={styles.snapGuideV}
          style={{ left: toCss(snapHints.x) }}
          aria-hidden="true"
        />
      )}
      {snapHints.y !== null && (
        <div
          className={styles.snapGuideH}
          style={{ top: toCss(size.height - snapHints.y) }}
          aria-hidden="true"
        />
      )}

      {showSignatureOnPage && cfg.anchor && effective?.kind === "notFound" && (
        <div
          className={styles.notFoundBanner}
          role="status"
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <span>
            {t(locale, "viewer.notFoundIntro")}{" "}
            <span className={styles.notFoundBannerKw}>"{cfg.anchor.text}"</span>{" "}
            {t(locale, "viewer.notFoundOnPage")}
          </span>
          <button
            type="button"
            className={styles.notFoundBannerAction}
            onClick={() =>
              onPageOverrideChange(pageNumber, { kind: "skip" }, { flushHistory: true })
            }
          >
            {t(locale, "viewer.notFoundSkip")}
          </button>
        </div>
      )}

      {showSignatureOnPage && effective?.kind === "skip" && (
        <div
          className={styles.skippedBadge}
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <span>{t(locale, "viewer.pageSkipped")}</span>
          <button
            type="button"
            className={styles.notFoundBannerAction}
            onClick={() =>
              onPageOverrideChange(pageNumber, null, { flushHistory: true })
            }
          >
            {t(locale, "viewer.pageSkippedUndo")}
          </button>
        </div>
      )}

      {showSignatureOnPage && placed && signature && (
        <div
          className={styles.signatureBox}
          data-dragging={dragKind !== "none" || undefined}
          style={{
            left: toCss(placed.x - placed.width / 2),
            top: toCss(size.height - placed.y - placed.height / 2),
            width: toCss(placed.width),
            height: toCss(placed.height),
            transform: `rotate(${placed.rotation}deg)`,
            cursor: dragKind === "move" ? "grabbing" : "grab"
          }}
          onPointerDown={startMove}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <img
            src={signature.preview.dataUrl}
            alt=""
            className={styles.signatureImg}
            style={{ opacity: cfg.opacity }}
            draggable={false}
          />
          {placed.kind === "anchored" && cfg.anchor && (
            <div
              className={`${styles.statusBadge} ${styles.statusBadgeAnchored}`}
              data-below={cfg.anchor.placement === "below" || undefined}
              onPointerDown={(e) => e.stopPropagation()}
            >
              <span>{t(locale, "viewer.statusAnchored", { kw: cfg.anchor.text })}</span>
            </div>
          )}
          {placed.kind === "manual" && (
            <div
              className={`${styles.statusBadge} ${styles.statusBadgeManual}`}
              onPointerDown={(e) => e.stopPropagation()}
            >
              <span>{t(locale, "viewer.statusManual")}</span>
              <button
                type="button"
                className={styles.statusBadgeAction}
                onClick={(e) => {
                  e.stopPropagation();
                  onPageOverrideChange(pageNumber, null, { flushHistory: true });
                }}
              >
                {t(
                  locale,
                  cfg.anchor ? "viewer.statusReanchor" : "viewer.statusReset"
                )}
              </button>
            </div>
          )}
          <div className={styles.bbox} />
          <div
            className={styles.handleResize}
            style={{ cursor: resizeCursorFor(placed.rotation) }}
            onPointerDown={startResize}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onKeyDown={onResizeKeyDown}
            role="button"
            tabIndex={0}
            aria-label={t(locale, "viewer.handle.resize")}
          />
          <div
            className={styles.handleRotateLine}
            style={{ height: ROTATE_HANDLE_OFFSET_PX }}
          />
          <div
            className={styles.handleRotate}
            style={{ top: -(ROTATE_HANDLE_OFFSET_PX + 6) }}
            onPointerDown={startRotate}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onKeyDown={onRotateKeyDown}
            role="button"
            tabIndex={0}
            aria-label={t(locale, "viewer.handle.rotate")}
          />
        </div>
      )}
    </div>
  );
}

export default memo(PdfPage);
