import { useEffect, useRef, useState } from "react";
import styles from "./SignatureManager.module.css";

interface Props {
  onChange: (dataUrl: string | null, aspectRatio: number) => void;
  drawHint: string;
  clearLabel: string;
  undoLabel: string;
  /** Pre-paint the canvas with this image so the user can draw on top of it.
   *  Used by the edit-existing-signature flow. */
  initialDataUrl?: string | null;
  initialAspectRatio?: number;
}

const W = 600;
const H = 200;
const STROKE = 3;

type Point = { x: number; y: number };

export default function SignatureDrawCanvas({
  onChange,
  drawHint,
  clearLabel,
  undoLabel,
  initialDataUrl,
  initialAspectRatio
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  // The drawing is kept as vector strokes (plus the optional image being
  // edited) and repainted from them, which is what makes "undo last stroke"
  // possible and keeps the curves smooth.
  const strokesRef = useRef<Point[][]>([]);
  const currentRef = useRef<Point[] | null>(null);
  const baseImgRef = useRef<HTMLImageElement | null>(null);
  const pointerIdRef = useRef<number | null>(null);
  const [strokeCount, setStrokeCount] = useState(0);
  const [hasBase, setHasBase] = useState(false);

  function context(): CanvasRenderingContext2D | null {
    return canvasRef.current?.getContext("2d") ?? null;
  }

  function drawStroke(ctx: CanvasRenderingContext2D, pts: Point[]) {
    if (pts.length === 0) return;
    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(pts[0].x, pts[0].y, STROKE / 2, 0, Math.PI * 2);
      ctx.fill();
      return;
    }
    // Quadratic curves through the midpoints: the raw pointer samples become
    // control points, so fast strokes come out round instead of polygonal.
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = (pts[i].x + pts[i + 1].x) / 2;
      const my = (pts[i].y + pts[i + 1].y) / 2;
      ctx.quadraticCurveTo(pts[i].x, pts[i].y, mx, my);
    }
    const last = pts[pts.length - 1];
    ctx.lineTo(last.x, last.y);
    ctx.stroke();
  }

  function redraw() {
    const c = canvasRef.current;
    const ctx = context();
    if (!c || !ctx) return;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.restore();
    const img = baseImgRef.current;
    if (img && img.width > 0 && img.height > 0) {
      // Fit-contain with a margin so there is room to add strokes around it.
      const margin = 12;
      const scale = Math.min(
        (W - margin * 2) / img.width,
        (H - margin * 2) / img.height,
        1
      );
      const dw = img.width * scale;
      const dh = img.height * scale;
      ctx.drawImage(img, (W - dw) / 2, (H - dh) / 2, dw, dh);
    }
    for (const st of strokesRef.current) drawStroke(ctx, st);
    if (currentRef.current) drawStroke(ctx, currentRef.current);
  }

  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    c.width = W * dpr;
    c.height = H * dpr;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = "#111";
    ctx.fillStyle = "#111";
    ctx.lineWidth = STROKE;

    // Pre-fill from an existing signature image (edit flow) and emit the
    // ORIGINAL dataUrl back to the parent — re-cropping the canvas would
    // slightly resize and re-encode an image that hasn't changed yet.
    if (initialDataUrl) {
      let cancelled = false;
      const img = new Image();
      img.onload = () => {
        if (cancelled || img.width === 0 || img.height === 0) return;
        baseImgRef.current = img;
        setHasBase(true);
        redraw();
        onChange(initialDataUrl, initialAspectRatio ?? img.height / img.width);
      };
      img.src = initialDataUrl;
      return () => {
        cancelled = true;
      };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function pointFromEvent(e: React.PointerEvent): Point {
    const c = canvasRef.current!;
    const rect = c.getBoundingClientRect();
    // The canvas shrinks on narrow screens; map back to drawing units.
    return {
      x: ((e.clientX - rect.left) * W) / (rect.width || W),
      y: ((e.clientY - rect.top) * H) / (rect.height || H)
    };
  }

  function emit() {
    const c = canvasRef.current;
    if (!c) return;
    const untouchedBase = baseImgRef.current && strokesRef.current.length === 0;
    if (untouchedBase && initialDataUrl) {
      const img = baseImgRef.current!;
      onChange(initialDataUrl, initialAspectRatio ?? img.height / img.width);
      return;
    }
    const cropped = cropTransparent(c);
    if (!cropped) {
      onChange(null, 1);
      return;
    }
    onChange(cropped.dataUrl, cropped.height / cropped.width);
  }

  function onPointerDown(e: React.PointerEvent<HTMLCanvasElement>) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (pointerIdRef.current !== null) return;
    e.preventDefault();
    const c = canvasRef.current!;
    try {
      c.setPointerCapture(e.pointerId);
    } catch {
      /* */
    }
    pointerIdRef.current = e.pointerId;
    currentRef.current = [pointFromEvent(e)];
    redraw();
  }

  function onPointerMove(e: React.PointerEvent<HTMLCanvasElement>) {
    const cur = currentRef.current;
    if (!cur || e.pointerId !== pointerIdRef.current) return;
    const p = pointFromEvent(e);
    const last = cur[cur.length - 1];
    // Drop sub-pixel jitter; it only adds wobble.
    if (Math.hypot(p.x - last.x, p.y - last.y) < 0.8) return;
    cur.push(p);
    redraw();
  }

  function onPointerUp(e: React.PointerEvent<HTMLCanvasElement>) {
    const cur = currentRef.current;
    if (!cur || e.pointerId !== pointerIdRef.current) return;
    try {
      canvasRef.current?.releasePointerCapture(e.pointerId);
    } catch {
      /* */
    }
    pointerIdRef.current = null;
    currentRef.current = null;
    strokesRef.current.push(cur);
    setStrokeCount(strokesRef.current.length);
    redraw();
    emit();
  }

  function undo() {
    if (strokesRef.current.length === 0) return;
    strokesRef.current.pop();
    setStrokeCount(strokesRef.current.length);
    redraw();
    emit();
  }

  function clear() {
    strokesRef.current = [];
    currentRef.current = null;
    baseImgRef.current = null;
    setStrokeCount(0);
    setHasBase(false);
    redraw();
    onChange(null, 1);
  }

  const empty = strokeCount === 0 && !hasBase;

  return (
    <div className={styles.drawWrap}>
      <canvas
        ref={canvasRef}
        className={styles.drawCanvas}
        role="img"
        aria-label={drawHint}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      />
      <div className={styles.drawFoot}>
        <span className={styles.drawHint}>{drawHint}</span>
        <span className={styles.drawActions}>
          <button
            type="button"
            className={styles.linkBtn}
            onClick={undo}
            disabled={strokeCount === 0}
          >
            {undoLabel}
          </button>
          <button
            type="button"
            className={styles.linkBtn}
            onClick={clear}
            disabled={empty}
          >
            {clearLabel}
          </button>
        </span>
      </div>
    </div>
  );
}

function cropTransparent(canvas: HTMLCanvasElement): { dataUrl: string; width: number; height: number } | null {
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const w = canvas.width;
  const h = canvas.height;
  const data = ctx.getImageData(0, 0, w, h).data;
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const a = data[(y * w + x) * 4 + 3];
      if (a > 0) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  // Add 1px padding so strokes aren't cut at the edge.
  const pad = 2;
  minX = Math.max(0, minX - pad);
  minY = Math.max(0, minY - pad);
  maxX = Math.min(w - 1, maxX + pad);
  maxY = Math.min(h - 1, maxY + pad);
  const cw = maxX - minX + 1;
  const ch = maxY - minY + 1;
  const out = document.createElement("canvas");
  out.width = cw;
  out.height = ch;
  const octx = out.getContext("2d");
  if (!octx) return null;
  octx.drawImage(canvas, minX, minY, cw, ch, 0, 0, cw, ch);
  return { dataUrl: out.toDataURL("image/png"), width: cw, height: ch };
}
