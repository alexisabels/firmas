import { useEffect, useRef, useState } from "react";
import styles from "./SignatureManager.module.css";

interface Props {
  onChange: (dataUrl: string | null, aspectRatio: number) => void;
  drawHint: string;
  clearLabel: string;
}

const W = 600;
const H = 200;
const STROKE = 3;

export default function SignatureDrawCanvas({
  onChange,
  drawHint,
  clearLabel
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawingRef = useRef(false);
  const lastRef = useRef<{ x: number; y: number } | null>(null);
  const dirtyRef = useRef(false);
  const [empty, setEmpty] = useState(true);

  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    c.width = W * dpr;
    c.height = H * dpr;
    c.style.width = `${W}px`;
    c.style.height = `${H}px`;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = "#111";
    ctx.lineWidth = STROKE;
  }, []);

  function pointFromEvent(e: PointerEvent | React.PointerEvent) {
    const c = canvasRef.current!;
    const rect = c.getBoundingClientRect();
    return {
      x: ((e as PointerEvent).clientX - rect.left),
      y: ((e as PointerEvent).clientY - rect.top)
    };
  }

  function emit() {
    const c = canvasRef.current;
    if (!c) return;
    if (!dirtyRef.current) {
      onChange(null, 1);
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
    e.preventDefault();
    const c = canvasRef.current!;
    c.setPointerCapture(e.pointerId);
    const p = pointFromEvent(e);
    drawingRef.current = true;
    lastRef.current = p;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.beginPath();
    ctx.arc(p.x, p.y, STROKE / 2, 0, Math.PI * 2);
    ctx.fillStyle = "#111";
    ctx.fill();
    dirtyRef.current = true;
    setEmpty(false);
  }

  function onPointerMove(e: React.PointerEvent<HTMLCanvasElement>) {
    if (!drawingRef.current) return;
    const c = canvasRef.current!;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    const p = pointFromEvent(e);
    const last = lastRef.current;
    if (!last) return;
    ctx.beginPath();
    ctx.moveTo(last.x, last.y);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
    lastRef.current = p;
  }

  function onPointerUp(e: React.PointerEvent<HTMLCanvasElement>) {
    if (!drawingRef.current) return;
    const c = canvasRef.current!;
    try {
      c.releasePointerCapture(e.pointerId);
    } catch {
      /* */
    }
    drawingRef.current = false;
    lastRef.current = null;
    emit();
  }

  function clear() {
    const c = canvasRef.current;
    if (!c) return;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.restore();
    dirtyRef.current = false;
    setEmpty(true);
    onChange(null, 1);
  }

  return (
    <div className={styles.drawWrap}>
      <canvas
        ref={canvasRef}
        className={styles.drawCanvas}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onPointerLeave={onPointerUp}
      />
      <div className={styles.drawFoot}>
        <span className={styles.drawHint}>{drawHint}</span>
        <button
          type="button"
          className={styles.linkBtn}
          onClick={clear}
          disabled={empty}
        >
          {clearLabel}
        </button>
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
