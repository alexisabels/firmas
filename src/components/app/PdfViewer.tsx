import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from "react";
import type { PDFDocumentProxy } from "pdfjs-dist/types/src/display/api";
import styles from "./PdfViewer.module.css";
import PdfPage from "./PdfPage";
import type {
  AnchorPlacement,
  CustomKeyword,
  Locale,
  PageOverride,
  PdfDocEntry,
  Signature
} from "./lib/types";
import { t } from "./lib/i18n";
import {
  type PageSize,
  EncryptedPdfError,
  getPageSize,
  getPdfDocument
} from "./lib/pdfRenderer";
import { clamp } from "./lib/geometry";
import type { EffectiveState } from "./lib/placement";
import { isMac, isTextEntry, ownsPlainKeys } from "./lib/keyboard";

export type { EffectiveState } from "./lib/placement";

const MIN_SCALE = 0.1;
const MAX_SCALE = 8;
/** Space around the document and between pages, in CSS px. */
const PAD = 16;
const GAP = 12;
/** Stops for the +/− buttons and Ctrl +/−. */
const ZOOM_STOPS = [
  0.1, 0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4,
  5, 6, 8
];
const PRESETS = [0.5, 0.75, 1, 1.25, 1.5, 2, 4];
/** How long scroll/zoom must be quiet before pages refine their rendering. */
const SETTLE_MS = 160;

type ChangeOptions = { historyDebounce?: boolean; flushHistory?: boolean };

interface Props {
  locale: Locale;
  pdf: PdfDocEntry | null;
  signature: Signature | null;
  /** Current page (1-based). The viewer reports the page in view through
   * `onPageChange`; setting a different value from outside scrolls to it. */
  page: number;
  customKeywords: CustomKeyword[];
  onPageChange: (n: number) => void;
  onConfigChange: (next: Partial<PdfDocEntry["config"]>, options: ChangeOptions) => void;
  onPageOverrideChange: (
    pageNumber: number,
    override: PageOverride | null,
    options: ChangeOptions
  ) => void;
  /** Effective signature state on the current page, for the global keyboard
   * handlers (nudge / rotate). */
  onEffectiveChange?: (state: EffectiveState | null) => void;
  onAnchorPlaced?: (keyword: string, placement: AnchorPlacement) => void;
  registerEncrypted?: (id: string) => void;
  /** Opens the signature manager; offered when no signature is active. */
  onNeedSignature?: () => void;
}

type ZoomMode =
  | { kind: "fit-page"; page: number }
  | { kind: "fit-width" }
  | { kind: "custom"; scale: number };

interface Layout {
  scale: number;
  /** Top edge of each page in content px. */
  tops: Float64Array;
  widths: Float64Array;
  heights: Float64Array;
  contentWidth: number;
  contentHeight: number;
  viewWidth: number;
  viewHeight: number;
}

/** Where to put the scroll position once a new layout is committed. */
type Pending =
  | { kind: "goto"; page: number }
  | {
      /** Keep page-relative point (fx, fy) under viewport point (vx, vy). */
      kind: "anchor";
      index: number;
      fx: number;
      fy: number;
      vx: number;
      vy: number;
    };

function pageLeft(layout: Layout, index: number): number {
  return Math.round((layout.contentWidth - layout.widths[index]) / 2);
}

/** Index of the page containing content-y (or the nearest one). */
function pageIndexAt(layout: Layout, y: number): number {
  const n = layout.tops.length;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (layout.tops[mid] <= y) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export default function PdfViewer(props: Props) {
  if (!props.pdf) {
    return (
      <div className={styles.viewerEmpty}>
        <p>{t(props.locale, "viewer.empty")}</p>
      </div>
    );
  }
  // Keyed by PDF so zoom, scroll position and page sizes start fresh for
  // each document instead of being patched up by a web of reset effects.
  return <DocumentViewer key={props.pdf.id} {...props} pdf={props.pdf} />;
}

function DocumentViewer(props: Props & { pdf: PdfDocEntry }) {
  const {
    locale,
    pdf,
    signature,
    page,
    customKeywords,
    onPageChange,
    onConfigChange,
    onPageOverrideChange,
    onEffectiveChange,
    onAnchorPlaced,
    registerEncrypted,
    onNeedSignature
  } = props;

  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [view, setView] = useState<{ w: number; h: number } | null>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [loadError, setLoadError] = useState<"encrypted" | "corrupt" | null>(null);
  const [sizes, setSizes] = useState<PageSize[]>(() =>
    Array.from({ length: pdf.pageCount }, () => ({
      width: pdf.firstPageWidth,
      height: pdf.firstPageHeight
    }))
  );
  // Phones: a whole page would be unreadably small, so start at page width.
  const [zoom, setZoom] = useState<ZoomMode>(() =>
    typeof window !== "undefined" && window.innerWidth < 640
      ? { kind: "fit-width" }
      : { kind: "fit-page", page }
  );
  const [range, setRange] = useState({ start: 0, end: 0 });
  const [settleTick, setSettleTick] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [panning, setPanning] = useState(false);
  const [dismissed, setDismissed] = useState<string[]>([]);

  // ----- Open the document and learn every page's size ---------------------
  useEffect(() => {
    if (pdf.encrypted) return;
    let cancelled = false;
    (async () => {
      try {
        const d = await getPdfDocument(pdf.id, pdf.arrayBuffer);
        if (cancelled) return;
        setDoc(d);
        // Sizes come in batches so a 500-page file lays out progressively
        // without one state update per page.
        const BATCH = 24;
        for (let from = 1; from <= d.numPages && !cancelled; from += BATCH) {
          const to = Math.min(d.numPages, from + BATCH - 1);
          const batch = await Promise.all(
            Array.from({ length: to - from + 1 }, (_, i) => getPageSize(d, from + i))
          );
          if (cancelled) return;
          setSizes((cur) => {
            let changed = false;
            const next = cur.slice();
            batch.forEach((s, i) => {
              const old = next[from - 1 + i];
              if (
                old &&
                (Math.abs(old.width - s.width) > 0.01 ||
                  Math.abs(old.height - s.height) > 0.01)
              ) {
                next[from - 1 + i] = s;
                changed = true;
              }
            });
            return changed ? next : cur;
          });
        }
      } catch (err) {
        if (cancelled) return;
        if (err instanceof EncryptedPdfError) {
          registerEncrypted?.(pdf.id);
          setLoadError("encrypted");
        } else {
          setLoadError("corrupt");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdf.id, pdf.arrayBuffer, pdf.encrypted]);

  // ----- Viewport size -----------------------------------------------------
  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const measure = () => {
      // clientWidth excludes the (always reserved) vertical scrollbar.
      // offsetHeight deliberately ignores the horizontal one: if fit-page
      // reacted to it, a scrollbar appearing would shrink the page, which
      // removes the scrollbar, which grows the page… forever.
      const w = el.clientWidth;
      const h = el.offsetHeight;
      setView((cur) => (cur && cur.w === w && cur.h === h ? cur : { w, h }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ----- Scale + layout ----------------------------------------------------
  const maxPageWidth = useMemo(
    () => sizes.reduce((m, s) => Math.max(m, s.width), 1),
    [sizes]
  );

  const fitScaleFor = useCallback(
    (mode: "fit-page" | "fit-width", pageNumber: number): number => {
      if (!view) return 1;
      const availW = Math.max(50, view.w - PAD * 2);
      const availH = Math.max(50, view.h - PAD * 2);
      if (mode === "fit-width") {
        return clamp(availW / maxPageWidth, MIN_SCALE, MAX_SCALE);
      }
      const s = sizes[pageNumber - 1] ?? sizes[0];
      if (!s) return 1;
      return clamp(
        Math.min(availW / s.width, availH / s.height),
        MIN_SCALE,
        MAX_SCALE
      );
    },
    [view, sizes, maxPageWidth]
  );

  const scale =
    zoom.kind === "custom"
      ? zoom.scale
      : fitScaleFor(zoom.kind, zoom.kind === "fit-page" ? zoom.page : 1);

  const layout: Layout | null = useMemo(() => {
    if (!view) return null;
    const n = sizes.length;
    const tops = new Float64Array(n);
    const widths = new Float64Array(n);
    const heights = new Float64Array(n);
    let y = PAD;
    let maxW = 0;
    for (let i = 0; i < n; i++) {
      widths[i] = Math.round(sizes[i].width * scale);
      heights[i] = Math.round(sizes[i].height * scale);
      tops[i] = y;
      y += heights[i] + GAP;
      if (widths[i] > maxW) maxW = widths[i];
    }
    const naturalHeight = y - GAP + PAD;
    // Short documents sit centred in the viewer rather than stuck on top.
    const offsetY = Math.max(0, Math.floor((view.h - naturalHeight) / 2));
    if (offsetY > 0) for (let i = 0; i < n; i++) tops[i] += offsetY;
    return {
      scale,
      tops,
      widths,
      heights,
      contentWidth: Math.max(view.w, maxW + PAD * 2),
      contentHeight: Math.max(view.h, naturalHeight),
      viewWidth: view.w,
      viewHeight: view.h
    };
  }, [sizes, scale, view]);

  const layoutRef = useRef<Layout | null>(null);
  layoutRef.current = layout;

  // ----- Current page tracking --------------------------------------------
  // `pin` remembers an explicit choice (navigation, or clicking on a page)
  // so the indicator doesn't flip to a neighbour that merely covers more of
  // the viewport — e.g. a short last page that can't scroll to the top. It
  // is dropped as soon as the user scrolls away.
  const pinRef = useRef<{ page: number; scrollTop: number } | null>(null);
  const currentRef = useRef(page);
  // Pages we reported upward and haven't seen echoed back in `page` yet.
  const reportedRef = useRef<number[]>([]);
  const onPageChangeRef = useRef(onPageChange);
  onPageChangeRef.current = onPageChange;

  const syncVisible = useCallback(() => {
    const el = scrollerRef.current;
    const l = layoutRef.current;
    if (!el || !l || l.tops.length === 0) return;
    const top = el.scrollTop;
    const bottom = top + l.viewHeight;
    const first = pageIndexAt(l, top);
    let last = first;
    let best = first;
    let bestVisible = -1;
    for (let i = first; i < l.tops.length && l.tops[i] < bottom; i++) {
      last = i;
      const visible =
        Math.min(bottom, l.tops[i] + l.heights[i]) - Math.max(top, l.tops[i]);
      if (visible > bestVisible + 0.5) {
        bestVisible = visible;
        best = i;
      }
    }
    setRange((cur) =>
      cur.start === first && cur.end === last ? cur : { start: first, end: last }
    );
    let current = best + 1;
    const pin = pinRef.current;
    if (pin) {
      const i = pin.page - 1;
      const stillVisible =
        i >= first && i <= last && l.tops[i] + l.heights[i] > top;
      const moved = Math.abs(top - pin.scrollTop) > l.viewHeight * 0.25;
      if (stillVisible && !moved) current = pin.page;
      else pinRef.current = null;
    }
    if (current !== currentRef.current) {
      currentRef.current = current;
      reportedRef.current.push(current);
      onPageChangeRef.current(current);
    }
  }, []);

  // ----- Scroll position bookkeeping --------------------------------------
  const pendingRef = useRef<Pending | null>({ kind: "goto", page });
  const prevLayoutRef = useRef<Layout | null>(null);

  const anchorAt = useCallback(
    (l: Layout, vx: number, vy: number): Pending | null => {
      const el = scrollerRef.current;
      if (!el || l.tops.length === 0) return null;
      const y = el.scrollTop + vy;
      const x = el.scrollLeft + vx;
      const index = pageIndexAt(l, y);
      return {
        kind: "anchor",
        index,
        fx: (x - pageLeft(l, index)) / Math.max(1, l.widths[index]),
        fy: (y - l.tops[index]) / Math.max(1, l.heights[index]),
        vx,
        vy
      };
    },
    []
  );

  const applyPending = useCallback((l: Layout, p: Pending) => {
    const el = scrollerRef.current;
    if (!el || l.tops.length === 0) return;
    if (p.kind === "goto") {
      const i = clamp(p.page - 1, 0, l.tops.length - 1);
      const h = l.heights[i];
      // Centre the page when it fits; otherwise start at its top edge.
      const top =
        h + PAD * 2 <= l.viewHeight
          ? l.tops[i] - (l.viewHeight - h) / 2
          : l.tops[i] - PAD;
      el.scrollTop = Math.max(0, top);
      el.scrollLeft = Math.max(0, (l.contentWidth - l.viewWidth) / 2);
      pinRef.current = { page: i + 1, scrollTop: el.scrollTop };
    } else {
      const i = clamp(p.index, 0, l.tops.length - 1);
      el.scrollTop = l.tops[i] + p.fy * l.heights[i] - p.vy;
      el.scrollLeft = pageLeft(l, i) + p.fx * l.widths[i] - p.vx;
      if (pinRef.current) pinRef.current.scrollTop = el.scrollTop;
    }
  }, []);

  // Runs after every layout change, before paint: either apply an explicit
  // request (zoom around the cursor, go to page) or keep whatever was at the
  // top of the viewport where it was — so resizing the window, collapsing a
  // side panel or late-arriving page sizes never make the document jump.
  useLayoutEffect(() => {
    if (!layout) return;
    const prev = prevLayoutRef.current;
    prevLayoutRef.current = layout;
    let p = pendingRef.current;
    pendingRef.current = null;
    if (!p && prev) {
      p = pinRef.current
        ? { kind: "goto", page: pinRef.current.page }
        : anchorAt(prev, prev.viewWidth / 2, 0);
    }
    if (p) applyPending(layout, p);
    syncVisible();
  }, [layout, anchorAt, applyPending, syncVisible]);

  // External page changes (pagination bar, keyboard, anchor jumps).
  useEffect(() => {
    const echoed = reportedRef.current.indexOf(page);
    if (echoed >= 0) {
      reportedRef.current.splice(0, echoed + 1);
      return;
    }
    reportedRef.current.length = 0;
    if (page === currentRef.current && pinRef.current?.page === page) return;
    currentRef.current = page;
    // In fit-page mode, refit to the page we're jumping to (it may have a
    // different size/orientation than the previous one).
    if (zoom.kind === "fit-page" && zoom.page !== page) {
      pendingRef.current = { kind: "goto", page };
      setZoom({ kind: "fit-page", page });
      // If the scale doesn't change, the layout effect won't run — apply now.
      const l = layoutRef.current;
      if (l && Math.abs(fitScaleFor("fit-page", page) - l.scale) < 1e-6) {
        pendingRef.current = null;
        applyPending(l, { kind: "goto", page });
        syncVisible();
      }
      return;
    }
    const l = layoutRef.current;
    if (l) {
      applyPending(l, { kind: "goto", page });
      syncVisible();
    } else {
      pendingRef.current = { kind: "goto", page };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page]);

  // ----- Settle signal -----------------------------------------------------
  const settleTimerRef = useRef<number | null>(null);
  const bumpSettle = useCallback(() => {
    if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
    settleTimerRef.current = window.setTimeout(() => {
      settleTimerRef.current = null;
      setSettleTick((n) => n + 1);
    }, SETTLE_MS);
  }, []);
  useEffect(() => {
    bumpSettle();
  }, [scale, bumpSettle]);
  useEffect(
    () => () => {
      if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
    },
    []
  );

  const scrollRafRef = useRef<number | null>(null);
  const onScroll = useCallback(() => {
    bumpSettle();
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      syncVisible();
    });
  }, [bumpSettle, syncVisible]);
  useEffect(
    () => () => {
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
    },
    []
  );

  // ----- Zoom --------------------------------------------------------------
  const scaleRef = useRef(scale);
  scaleRef.current = scale;

  /** Zoom to `next`, keeping the document point under (vx, vy) — viewport
   * coordinates, default: centre — exactly where it is. */
  const zoomTo = useCallback(
    (next: number, vx?: number, vy?: number) => {
      const l = layoutRef.current;
      if (!l) return;
      const target = clamp(next, MIN_SCALE, MAX_SCALE);
      if (Math.abs(target - scaleRef.current) < 1e-4) return;
      pendingRef.current = anchorAt(
        l,
        vx ?? l.viewWidth / 2,
        vy ?? l.viewHeight / 2
      );
      scaleRef.current = target;
      setZoom({ kind: "custom", scale: target });
    },
    [anchorAt]
  );

  const zoomStep = useCallback(
    (dir: 1 | -1) => {
      const cur = scaleRef.current;
      const next =
        dir === 1
          ? ZOOM_STOPS.find((s) => s > cur * 1.01)
          : [...ZOOM_STOPS].reverse().find((s) => s < cur * 0.99);
      if (next !== undefined) zoomTo(next);
    },
    [zoomTo]
  );

  const fitPage = useCallback(() => {
    const target = currentRef.current;
    pendingRef.current = { kind: "goto", page: target };
    setZoom({ kind: "fit-page", page: target });
    const l = layoutRef.current;
    if (l && Math.abs(fitScaleFor("fit-page", target) - l.scale) < 1e-6) {
      pendingRef.current = null;
      applyPending(l, { kind: "goto", page: target });
      syncVisible();
    }
  }, [fitScaleFor, applyPending, syncVisible]);

  const fitWidth = useCallback(() => {
    setZoom({ kind: "fit-width" });
  }, []);

  // Ctrl/⌘ + wheel and trackpad pinch (which browsers deliver as ctrl+wheel)
  // zoom around the cursor. A plain wheel is left alone: it scrolls natively.
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      let delta = e.deltaY;
      if (e.deltaMode === 1) delta *= 16;
      else if (e.deltaMode === 2) delta *= el.clientHeight;
      // Pinch sends many small deltas; a mouse wheel sends ±100 per notch.
      // Clamping keeps a notch at ~27% while pinch stays 1:1 with the fingers.
      delta = clamp(delta, -24, 24);
      const rect = el.getBoundingClientRect();
      zoomTo(
        scaleRef.current * Math.exp(-delta * 0.01),
        e.clientX - rect.left,
        e.clientY - rect.top
      );
    };
    el.addEventListener("wheel", onWheel, { passive: false });

    // Safari reports trackpad pinch through its own gesture events.
    let gestureStart = 1;
    const onGestureStart = (e: Event) => {
      e.preventDefault();
      gestureStart = scaleRef.current;
    };
    const onGestureChange = (e: Event) => {
      e.preventDefault();
      const g = e as Event & { scale: number; clientX: number; clientY: number };
      const rect = el.getBoundingClientRect();
      zoomTo(gestureStart * g.scale, g.clientX - rect.left, g.clientY - rect.top);
    };
    el.addEventListener("gesturestart", onGestureStart);
    el.addEventListener("gesturechange", onGestureChange);

    // Two-finger pinch on touch screens.
    let pinch: { dist: number; scale: number } | null = null;
    const span = (ts: TouchList) =>
      Math.hypot(ts[0].clientX - ts[1].clientX, ts[0].clientY - ts[1].clientY);
    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length === 2) {
        pinch = { dist: span(e.touches), scale: scaleRef.current };
      }
    };
    const onTouchMove = (e: TouchEvent) => {
      if (!pinch || e.touches.length !== 2) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      zoomTo(
        (pinch.scale * span(e.touches)) / Math.max(1, pinch.dist),
        (e.touches[0].clientX + e.touches[1].clientX) / 2 - rect.left,
        (e.touches[0].clientY + e.touches[1].clientY) / 2 - rect.top
      );
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (e.touches.length < 2) pinch = null;
    };
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd);
    el.addEventListener("touchcancel", onTouchEnd);
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("gesturestart", onGestureStart);
      el.removeEventListener("gesturechange", onGestureChange);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [zoomTo]);

  // ----- Drag to pan (mouse / pen) ----------------------------------------
  // Touch scrolls natively. The signature box and the anchor highlights stop
  // propagation, so a drag that starts on them never reaches this.
  const panRef = useRef<{
    id: number;
    x: number;
    y: number;
    left: number;
    top: number;
    active: boolean;
  } | null>(null);
  function onPanDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.pointerType === "touch") return;
    if (e.button !== 0 && e.button !== 1) return;
    const el = e.currentTarget;
    // Presses on the scrollbars land on the scroller itself, outside its
    // client box.
    const rect = el.getBoundingClientRect();
    if (
      e.clientX - rect.left >= el.clientWidth ||
      e.clientY - rect.top >= el.clientHeight
    ) {
      return;
    }
    if ((e.target as HTMLElement).closest("button, a, input")) return;
    // Middle-click would otherwise start the browser's autoscroll.
    if (e.button === 1) e.preventDefault();
    panRef.current = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      left: el.scrollLeft,
      top: el.scrollTop,
      active: false
    };
  }
  function onPanMove(e: React.PointerEvent<HTMLDivElement>) {
    const pan = panRef.current;
    if (!pan || pan.id !== e.pointerId) return;
    const dx = e.clientX - pan.x;
    const dy = e.clientY - pan.y;
    if (!pan.active) {
      // A small dead zone keeps clicks and double-clicks from panning.
      if (Math.hypot(dx, dy) < 4) return;
      pan.active = true;
      e.currentTarget.setPointerCapture(e.pointerId);
      setPanning(true);
    }
    e.currentTarget.scrollLeft = pan.left - dx;
    e.currentTarget.scrollTop = pan.top - dy;
  }
  function onPanEnd(e: React.PointerEvent<HTMLDivElement>) {
    const pan = panRef.current;
    if (!pan || pan.id !== e.pointerId) return;
    panRef.current = null;
    if (pan.active) {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        /* already released */
      }
      setPanning(false);
    }
  }

  // ----- Keyboard ----------------------------------------------------------
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (isTextEntry(e.target) || e.isComposing) return;
      // Leave the keyboard to whatever dialog is open.
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      const meta = e.metaKey || e.ctrlKey;
      if (meta) {
        if (e.key === "=" || e.key === "+") zoomStep(1);
        else if (e.key === "-") zoomStep(-1);
        else if (e.key === "0") fitPage();
        else if (e.key === "1") zoomTo(1);
        else if (e.key === "2") fitWidth();
        else return;
        e.preventDefault();
        return;
      }
      if (e.altKey || e.shiftKey || ownsPlainKeys(e.target)) return;
      if (e.key === "Home") {
        e.preventDefault();
        onPageChangeRef.current(1);
      } else if (e.key === "End") {
        e.preventDefault();
        onPageChangeRef.current(pdf.pageCount);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoomStep, zoomTo, fitPage, fitWidth, pdf.pageCount]);

  // Close the zoom menu on outside press / Escape.
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!menuOpen) return;
    function onDown(e: PointerEvent) {
      if (toolbarRef.current?.contains(e.target as Node)) return;
      setMenuOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setMenuOpen(false);
    }
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const onActivatePage = useCallback((n: number) => {
    const el = scrollerRef.current;
    if (!el) return;
    pinRef.current = { page: n, scrollTop: el.scrollTop };
    if (n !== currentRef.current) {
      currentRef.current = n;
      reportedRef.current.push(n);
      onPageChangeRef.current(n);
    }
  }, []);

  const getViewportEl = useCallback(() => scrollerRef.current, []);

  function onDoubleClick(e: React.MouseEvent) {
    if ((e.target as HTMLElement).closest("button")) return;
    fitPage();
  }

  // ----- Render ------------------------------------------------------------
  const cmd = isMac() ? "⌘" : "Ctrl";
  const zoomPct = Math.round(scale * 100);
  const blocked = pdf.encrypted || loadError !== null;

  const notices: Array<{ id: string; text: string; alert?: boolean }> = [];
  if (!blocked) {
    if (pdf.alreadySigned) {
      notices.push({
        id: "signed",
        text: t(locale, "viewer.alreadySigned"),
        alert: true
      });
    }
    if (pdf.mixedOrientations) {
      notices.push({ id: "mixed", text: t(locale, "viewer.mixedOrientations") });
    } else if (pdf.hasRotatedPages) {
      notices.push({ id: "rotated", text: t(locale, "viewer.rotatedPages") });
    }
  }
  const visibleNotices = notices.filter((n) => !dismissed.includes(n.id));

  // One page of overscan on each side so the next page is already painted
  // when it scrolls in.
  const from = Math.max(0, range.start - 1);
  const to = Math.min(sizes.length - 1, range.end + 1);
  const pages: number[] = [];
  if (layout && !blocked) for (let i = from; i <= to; i++) pages.push(i);

  const menuItem = (
    label: string,
    checked: boolean,
    action: () => void,
    hint?: string
  ) => (
    <button
      key={label}
      type="button"
      role="menuitemradio"
      aria-checked={checked}
      className={styles.toolMenuItem}
      onClick={() => {
        action();
        setMenuOpen(false);
      }}
    >
      <span>{label}</span>
      {hint && <span className={styles.toolMenuKey}>{hint}</span>}
    </button>
  );

  return (
    <div className={styles.viewer}>
      <div
        ref={scrollerRef}
        className={styles.scroller}
        data-panning={panning || undefined}
        onScroll={onScroll}
        onPointerDown={onPanDown}
        onPointerMove={onPanMove}
        onPointerUp={onPanEnd}
        onPointerCancel={onPanEnd}
        onDoubleClick={onDoubleClick}
      >
        <div
          className={styles.doc}
          style={
            layout
              ? { width: layout.contentWidth, height: layout.contentHeight }
              : undefined
          }
        >
          {layout &&
            pages.map((i) => (
              <PdfPage
                key={i}
                locale={locale}
                pdf={pdf}
                doc={doc}
                pageNumber={i + 1}
                size={sizes[i]}
                scale={layout.widths[i] / sizes[i].width}
                top={layout.tops[i]}
                left={pageLeft(layout, i)}
                width={layout.widths[i]}
                height={layout.heights[i]}
                signature={signature}
                customKeywords={customKeywords}
                isCurrent={i + 1 === page}
                settleTick={settleTick}
                getViewportEl={getViewportEl}
                onConfigChange={onConfigChange}
                onPageOverrideChange={onPageOverrideChange}
                onEffectiveChange={onEffectiveChange}
                onAnchorPlaced={onAnchorPlaced}
                onActivate={onActivatePage}
              />
            ))}
        </div>
      </div>

      {!blocked && (
        <div
          ref={toolbarRef}
          className={styles.toolbar}
          role="toolbar"
          aria-label="Zoom"
        >
          <button
            type="button"
            className={styles.toolBtn}
            onClick={() => zoomStep(-1)}
            aria-label={t(locale, "viewer.zoomOut")}
            title={`${t(locale, "viewer.zoomOut")} (${cmd} −)`}
            disabled={scale <= MIN_SCALE + 0.001}
          >
            <svg width={14} height={14} viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round">
              <path d="M3 7h8" />
            </svg>
          </button>
          <button
            type="button"
            className={styles.toolPct}
            onClick={() => setMenuOpen((v) => !v)}
            aria-label={t(locale, "viewer.zoomChange")}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
          >
            <span className={styles.toolPctLabel}>{zoomPct}%</span>
            <svg width={10} height={10} viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round">
              <path d="M2.5 4l2.5 2.5L7.5 4" />
            </svg>
          </button>
          <button
            type="button"
            className={styles.toolBtn}
            onClick={() => zoomStep(1)}
            aria-label={t(locale, "viewer.zoomIn")}
            title={`${t(locale, "viewer.zoomIn")} (${cmd} +)`}
            disabled={scale >= MAX_SCALE - 0.001}
          >
            <svg width={14} height={14} viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round">
              <path d="M3 7h8M7 3v8" />
            </svg>
          </button>
          {menuOpen && (
            <div className={styles.toolMenu} role="menu">
              {menuItem(
                t(locale, "viewer.fitPage"),
                zoom.kind === "fit-page",
                fitPage,
                `${cmd} 0`
              )}
              {menuItem(
                t(locale, "viewer.fitWidth"),
                zoom.kind === "fit-width",
                fitWidth,
                `${cmd} 2`
              )}
              <div className={styles.toolMenuSep} />
              {PRESETS.map((p) =>
                menuItem(
                  `${Math.round(p * 100)}%`,
                  zoom.kind === "custom" && Math.abs(scale - p) < 0.005,
                  () => zoomTo(p),
                  p === 1 ? `${cmd} 1` : undefined
                )
              )}
            </div>
          )}
        </div>
      )}

      {pdf.encrypted || loadError === "encrypted" ? (
        <div className={styles.errorOverlay} role="alert">
          {t(locale, "viewer.encrypted")}
        </div>
      ) : loadError === "corrupt" ? (
        <div className={styles.errorOverlay} role="alert">
          {t(locale, "viewer.corruptPage")}
        </div>
      ) : null}

      {!signature && onNeedSignature && !loadError && (
        <div className={styles.needSignature} role="status">
          <span>{t(locale, "viewer.needSignature")}</span>
          <button type="button" onClick={onNeedSignature}>
            {t(locale, "viewer.needSignatureCta")}
          </button>
        </div>
      )}

      {visibleNotices.length > 0 && (
        <div className={styles.notices}>
          {visibleNotices.map((n) => (
            <div
              key={n.id}
              className={styles.warnBanner}
              role={n.alert ? "alert" : "status"}
            >
              <span>{n.text}</span>
              <button
                type="button"
                className={styles.warnBannerClose}
                aria-label={t(locale, "common.close")}
                onClick={() => setDismissed((cur) => [...cur, n.id])}
              >
                <svg width={10} height={10} viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round">
                  <path d="M2 2l6 6M8 2l-6 6" />
                </svg>
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
