/**
 * Renderiza una firma compuesta (imagen base + texto opcional) a un PNG
 * dataUrl con su aspect ratio. La fecha del día se inyecta dinámicamente
 * en el momento de renderizar, así "fecha al firmar" siempre acaba con
 * la fecha real del día en que el usuario firma — no la del día en que
 * creó la firma.
 *
 * Salida: PNG con fondo transparente, texto antialiased en negro grafito.
 * Tipografía sistema, sin carga de webfonts (evita un parpadeo de FOUT
 * en el preview en vivo y mantiene la firma identical en cualquier
 * navegador del usuario).
 */
import type { Locale, Signature, SignatureTextLayer } from "./types";

export interface RenderOptions {
  /** Fecha que se sustituye en el render cuando `text.showDate` es true.
   *  Si no se pasa, se usa `new Date()`. Útil pasarla para preview
   *  determinista en tests. */
  signDate?: Date;
  /** Idioma usado para "En CIUDAD, a 7 de mayo de 2026" vs "In CITY,
   *  May 7, 2026". Por defecto "es". */
  locale?: Locale;
  /** Ancho objetivo del canvas en píxeles. El alto se calcula a partir
   *  del contenido. Por defecto 600 (alta resolución). */
  targetWidth?: number;
}

export interface RenderResult {
  dataUrl: string;
  widthPx: number;
  heightPx: number;
  /** height / width — formato compatible con `Signature.preview.aspectRatio`. */
  aspectRatio: number;
}

// Canvas a alta resolución (1200 wide cuando hay imagen) para que cuando
// el preview lo escale a ~600-900 px de display siga viéndose nítido.
const DEFAULT_WIDTH = 1200;
const FONT_STACK =
  '-apple-system, "Helvetica Neue", "Segoe UI", Roboto, Arial, sans-serif';
const TEXT_COLOR = "#1c1c1c";

// Tamaños proporcionales al canvas a 1200 wide. La diferencia entre S/M/L
// se mantiene pero el resultado escalado en pantalla es siempre legible.
const FONT_SIZE_MAP: Record<SignatureTextLayer["fontSize"], number> = {
  small: 32,
  medium: 40,
  large: 52
};

const TEXT_PAD_X = 24;

const MONTHS_ES = [
  "enero",
  "febrero",
  "marzo",
  "abril",
  "mayo",
  "junio",
  "julio",
  "agosto",
  "septiembre",
  "octubre",
  "noviembre",
  "diciembre"
];

const MONTHS_EN = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December"
];

function formatDate(d: Date, locale: Locale): string {
  if (locale === "en") {
    return `${MONTHS_EN[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
  }
  return `${d.getDate()} de ${MONTHS_ES[d.getMonth()]} de ${d.getFullYear()}`;
}

function placeAndDate(text: SignatureTextLayer, date: Date, locale: Locale): string {
  const parts: string[] = [];
  const cityT = text.city.trim();
  if (cityT) {
    parts.push(locale === "en" ? `In ${cityT}` : `En ${cityT}`);
  }
  if (text.showDate) {
    const fmt = formatDate(date, locale);
    if (parts.length) {
      parts.push(locale === "en" ? `on ${fmt}` : `a ${fmt}`);
    } else {
      parts.push(fmt);
    }
  }
  return parts.join(", ");
}

interface TextLine {
  text: string;
  weight: 400 | 600;
  italic: boolean;
}

function composeLines(
  text: SignatureTextLayer,
  date: Date,
  locale: Locale
): TextLine[] {
  const lines: TextLine[] = [];
  const name = text.name.trim();
  if (name) {
    const prefix = text.prefixFdo
      ? locale === "en"
        ? "Signed: "
        : "Fdo.: "
      : "";
    lines.push({ text: prefix + name, weight: 600, italic: false });
  }
  const dni = text.dni.trim();
  if (dni) {
    lines.push({
      text: locale === "en" ? `ID: ${dni}` : `DNI / NIF: ${dni}`,
      weight: 400,
      italic: false
    });
  }
  const role = text.role.trim();
  if (role) {
    lines.push({ text: role, weight: 400, italic: false });
  }
  const dateLine = placeAndDate(text, date, locale);
  if (dateLine) {
    lines.push({ text: dateLine, weight: 400, italic: true });
  }
  for (const raw of text.freeText.split("\n")) {
    const trimmed = raw.trim();
    if (trimmed) lines.push({ text: trimmed, weight: 400, italic: false });
  }
  return lines;
}

function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Failed to load signature base image"));
    img.src = dataUrl;
  });
}

/**
 * Renderiza la firma. El resultado tiene fondo transparente, así sirve
 * tanto para superponer en un PDF como para mostrarse en preview.
 *
 * Anchura del canvas:
 * - Si la firma tiene imagen base, ancho = `targetWidth` (1200 por defecto).
 *   La imagen se escala a ese ancho manteniendo aspect ratio.
 * - Si la firma es sólo texto, medimos cada línea y ajustamos el canvas a
 *   `max(textWidth + padding, 480)`. Así una firma que sólo dice "Juan"
 *   no sale como un PNG enano centrado en 1200 px de blanco — sale tan
 *   ancha como su contenido + un margen razonable.
 */
export async function renderSignature(
  sig: Pick<Signature, "base" | "text">,
  opts: RenderOptions = {}
): Promise<RenderResult> {
  const targetW = opts.targetWidth ?? DEFAULT_WIDTH;
  const locale = opts.locale ?? "es";
  const date = opts.signDate ?? new Date();

  let baseImg: HTMLImageElement | null = null;
  if (sig.base.kind === "image") {
    baseImg = await loadImage(sig.base.dataUrl);
  }

  const initialLines: TextLine[] = sig.text
    ? composeLines(sig.text, date, locale)
    : [];
  const fontPx = FONT_SIZE_MAP[sig.text?.fontSize ?? "medium"];
  const lineHeightPx = Math.round(fontPx * 1.4);

  // Ancho máximo de línea de texto antes de envolver. Cuando hay imagen
  // base, debe caber dentro de ese ancho (targetW menos padding). Sin
  // imagen, dejamos un techo amplio para que firmas larguísimas se
  // envuelvan en lugar de salir de la zona visible.
  const MAX_LINE_WIDTH = (baseImg ? targetW : targetW) - TEXT_PAD_X * 2;

  // Wrap por palabras: si una línea cabe en MAX_LINE_WIDTH, la dejamos
  // tal cual; si no, la partimos por palabras tipo word-wrap del CSS.
  // Si una palabra suelta es más ancha que el cap (poco habitual: nombre
  // larguísimo en mayúsculas con fontSize "large"), la dejamos pasar y
  // el canvas se ensancha a su medida — preferible a partir la palabra
  // por la mitad.
  const measureCanvas = document.createElement("canvas");
  const measureCtx = measureCanvas.getContext("2d");
  function fontFor(line: TextLine): string {
    const italic = line.italic ? "italic " : "";
    return `${italic}${line.weight} ${fontPx}px ${FONT_STACK}`;
  }
  function widthOf(text: string, font: string): number {
    if (!measureCtx) return text.length * fontPx * 0.55; // fallback bruto
    measureCtx.font = font;
    return measureCtx.measureText(text).width;
  }
  function wrapLine(line: TextLine, maxWidth: number): TextLine[] {
    const font = fontFor(line);
    if (widthOf(line.text, font) <= maxWidth) return [line];
    const words = line.text.split(/\s+/).filter((w) => w.length > 0);
    if (words.length === 0) return [line];
    const out: TextLine[] = [];
    let buf = "";
    for (const word of words) {
      const candidate = buf ? `${buf} ${word}` : word;
      if (widthOf(candidate, font) <= maxWidth) {
        buf = candidate;
      } else {
        if (buf) out.push({ ...line, text: buf });
        buf = word;
      }
    }
    if (buf) out.push({ ...line, text: buf });
    return out;
  }

  const lines: TextLine[] = [];
  for (const line of initialLines) {
    lines.push(...wrapLine(line, MAX_LINE_WIDTH));
  }

  // Tras envolver, recalculamos el ancho real máximo — para sólo-texto
  // esto define el ancho del canvas; con imagen, suelo del canvas =
  // targetW pero lo expandimos si por alguna razón una línea suelta
  // (ej. una palabra muy larga) supera ese ancho.
  let maxTextWidth = 0;
  for (const line of lines) {
    const w = widthOf(line.text, fontFor(line));
    if (w > maxTextWidth) maxTextWidth = w;
  }

  // ----- Layout -----
  // 4 disposiciones según text.position. Cuando sólo hay imagen O sólo
  // hay texto, el `position` es irrelevante y caemos al caso degenerado
  // que ya funciona (sólo dibujar lo que haya).
  const position = sig.text?.position ?? "below";
  const hasImage = !!baseImg;
  const hasText = lines.length > 0;
  const isHorizontal =
    hasImage && hasText && (position === "right" || position === "left");
  const isVertical =
    hasImage && hasText && (position === "below" || position === "above");

  // Tamaños de cada bloque:
  //   - vertical (below/above): la imagen se escala para llenar el ancho
  //     del canvas (que es el max entre imagen y texto).
  //   - horizontal (right/left): la imagen toma un ancho de
  //     `HORIZONTAL_IMAGE_WIDTH` para que ambos bloques queden
  //     visualmente equilibrados.
  const HORIZONTAL_IMAGE_WIDTH = 540;
  const GAP = 32;
  const textBlockWidth = Math.ceil(maxTextWidth) + TEXT_PAD_X * 2;
  const textBlockHeight = hasText ? lines.length * lineHeightPx + 12 : 0;

  let W: number;
  let totalHeight: number;
  let imageDrawW = 0;
  let imageDrawH = 0;
  let imageDrawX = 0;
  let imageDrawY = 0;
  let textRectX = 0;
  let textRectY = 0;
  let textRectWidth = 0;

  if (isVertical) {
    // Canvas como max de los dos bloques en ancho. Imagen escalada al
    // ancho del canvas; texto centrado horizontalmente respecto al canvas.
    W = Math.max(targetW, textBlockWidth);
    imageDrawW = W;
    imageDrawH = Math.round(W * (sig.base as { aspectRatio: number }).aspectRatio);
    if (position === "below") {
      imageDrawY = 0;
      textRectY = imageDrawH + GAP;
    } else {
      // "above"
      textRectY = 0;
      imageDrawY = textBlockHeight + GAP;
    }
    textRectX = 0;
    textRectWidth = W;
    totalHeight = imageDrawH + GAP + textBlockHeight;
  } else if (isHorizontal) {
    // Imagen a un lado, texto al otro, alineados verticalmente al centro.
    imageDrawW = HORIZONTAL_IMAGE_WIDTH;
    imageDrawH = Math.round(
      imageDrawW * (sig.base as { aspectRatio: number }).aspectRatio
    );
    textRectWidth = textBlockWidth;
    W = imageDrawW + GAP + textRectWidth;
    totalHeight = Math.max(imageDrawH, textBlockHeight);
    if (position === "right") {
      imageDrawX = 0;
      imageDrawY = Math.round((totalHeight - imageDrawH) / 2);
      textRectX = imageDrawW + GAP;
      textRectY = Math.round((totalHeight - textBlockHeight) / 2);
    } else {
      // "left"
      textRectX = 0;
      textRectY = Math.round((totalHeight - textBlockHeight) / 2);
      imageDrawX = textRectWidth + GAP;
      imageDrawY = Math.round((totalHeight - imageDrawH) / 2);
    }
  } else if (hasImage) {
    // Sólo imagen.
    W = targetW;
    imageDrawW = W;
    imageDrawH = Math.round(W * (sig.base as { aspectRatio: number }).aspectRatio);
    totalHeight = imageDrawH;
  } else if (hasText) {
    // Sólo texto.
    W = textBlockWidth;
    textRectWidth = W;
    totalHeight = textBlockHeight;
  } else {
    // Defensivo — el caller ya valida contenido.
    W = 480;
    totalHeight = 120;
  }

  totalHeight = Math.max(totalHeight, 120);

  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = totalHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("2D canvas context not available");
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  if (baseImg) {
    ctx.drawImage(baseImg, imageDrawX, imageDrawY, imageDrawW, imageDrawH);
  }

  if (hasText && sig.text) {
    const align = sig.text.align;
    ctx.fillStyle = TEXT_COLOR;
    ctx.textAlign =
      align === "center" ? "center" : align === "right" ? "right" : "left";
    ctx.textBaseline = "alphabetic";

    const x =
      align === "center"
        ? textRectX + textRectWidth / 2
        : align === "right"
          ? textRectX + textRectWidth - TEXT_PAD_X
          : textRectX + TEXT_PAD_X;
    let y = textRectY + Math.round(fontPx * 0.95);
    for (const line of lines) {
      const italic = line.italic ? "italic " : "";
      ctx.font = `${italic}${line.weight} ${fontPx}px ${FONT_STACK}`;
      ctx.fillText(line.text, x, y);
      y += lineHeightPx;
    }
  }

  return {
    dataUrl: canvas.toDataURL("image/png"),
    widthPx: W,
    heightPx: totalHeight,
    aspectRatio: totalHeight / W
  };
}

/**
 * Plantilla por defecto del bloque de texto cuando el usuario activa
 * "Añadir texto". Pensado para uso administrativo español: se nota la
 * intención (Fdo., fecha del día) sin obligarte a configurar nada.
 */
export const DEFAULT_TEXT_LAYER: SignatureTextLayer = {
  prefixFdo: true,
  name: "",
  dni: "",
  role: "",
  city: "",
  freeText: "",
  showDate: true,
  align: "center",
  fontSize: "medium",
  position: "below"
};

/**
 * True si el bloque de texto va a renderizar al menos una línea (el
 * usuario tiene contenido real). Sirve para validar al guardar.
 */
export function textHasContent(text: SignatureTextLayer | null): boolean {
  if (!text) return false;
  if (text.name.trim()) return true;
  if (text.dni.trim()) return true;
  if (text.role.trim()) return true;
  if (text.city.trim()) return true;
  if (text.freeText.trim()) return true;
  if (text.showDate) return true;
  return false;
}
