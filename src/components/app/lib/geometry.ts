/**
 * Geometry helpers.
 *
 * State convention: signature position (x, y) is the CENTER of the signature
 * in PDF points, with origin at the bottom-left corner of the page (PDF native).
 * width/height are also in PDF points. rotation is in degrees, clockwise visual
 * (i.e. positive angle rotates the signature clockwise as seen on screen).
 */

export interface Point {
  x: number;
  y: number;
}

export interface PageDims {
  width: number;
  height: number;
}

export interface ViewTransform {
  scale: number;
  panX: number;
  panY: number;
  pageWidth: number;
  pageHeight: number;
}

/** PDF point with origin BL → canvas pixel with origin TL. */
export function pdfToCanvas(p: Point, t: ViewTransform): Point {
  return {
    x: p.x * t.scale + t.panX,
    y: (t.pageHeight - p.y) * t.scale + t.panY
  };
}

/** Canvas pixel with origin TL → PDF point with origin BL. */
export function canvasToPdf(p: Point, t: ViewTransform): Point {
  return {
    x: (p.x - t.panX) / t.scale,
    y: t.pageHeight - (p.y - t.panY) / t.scale
  };
}

export function rotatePoint(p: Point, center: Point, angleDeg: number): Point {
  const a = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const dx = p.x - center.x;
  const dy = p.y - center.y;
  return {
    x: center.x + dx * cos - dy * sin,
    y: center.y + dx * sin + dy * cos
  };
}

/** Bounding box of an axis-aligned rect (center+w+h in PDF), then rotated, in canvas px. */
export interface BoxCorners {
  topLeft: Point;
  topRight: Point;
  bottomLeft: Point;
  bottomRight: Point;
  center: Point;
}

export function signatureCornersCanvas(
  cx: number,
  cy: number,
  w: number,
  h: number,
  rotationDeg: number,
  t: ViewTransform
): BoxCorners {
  const center = pdfToCanvas({ x: cx, y: cy }, t);
  const halfW = (w * t.scale) / 2;
  const halfH = (h * t.scale) / 2;
  // rotation is clockwise visual; in canvas (y down) clockwise == +angle CCW math? Actually:
  // canvas y grows downward. A clockwise visual rotation corresponds to a +angle math rotation
  // when y is down. So we use angle as-is.
  const corners = {
    topLeft: { x: -halfW, y: -halfH },
    topRight: { x: halfW, y: -halfH },
    bottomLeft: { x: -halfW, y: halfH },
    bottomRight: { x: halfW, y: halfH }
  };
  const rot = (p: Point) => rotatePoint(p, { x: 0, y: 0 }, rotationDeg);
  const offset = (p: Point): Point => ({ x: center.x + p.x, y: center.y + p.y });
  return {
    topLeft: offset(rot(corners.topLeft)),
    topRight: offset(rot(corners.topRight)),
    bottomLeft: offset(rot(corners.bottomLeft)),
    bottomRight: offset(rot(corners.bottomRight)),
    center
  };
}

/** Hit test: is canvas-space point inside the (rotated) signature bbox? */
export function pointInSignature(
  pCanvas: Point,
  cx: number,
  cy: number,
  w: number,
  h: number,
  rotationDeg: number,
  t: ViewTransform
): boolean {
  const center = pdfToCanvas({ x: cx, y: cy }, t);
  const local = rotatePoint(pCanvas, center, -rotationDeg);
  const halfW = (w * t.scale) / 2;
  const halfH = (h * t.scale) / 2;
  return (
    local.x >= center.x - halfW &&
    local.x <= center.x + halfW &&
    local.y >= center.y - halfH &&
    local.y <= center.y + halfH
  );
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function distance(a: Point, b: Point): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return Math.sqrt(dx * dx + dy * dy);
}

/** Normalize an angle to [-180, 180]. */
export function normalizeAngle(deg: number): number {
  let a = deg % 360;
  if (a > 180) a -= 360;
  if (a <= -180) a += 360;
  return a;
}
