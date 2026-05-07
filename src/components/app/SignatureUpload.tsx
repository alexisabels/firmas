import { useEffect, useRef, useState } from "react";
import styles from "./SignatureManager.module.css";

interface Props {
  dropLabel: string;
  hint: string;
  invalidMsg: string;
  emptyMsg: string;
  onChange: (dataUrl: string | null, aspectRatio: number) => void;
  /** Show this image as the current preview when the component mounts.
   *  Used by the edit-existing-signature flow. The user can replace it by
   *  picking a new file. */
  initialDataUrl?: string | null;
  initialAspectRatio?: number;
}

const MAX_BYTES = 2 * 1024 * 1024;

export default function SignatureUpload({
  dropLabel,
  hint,
  invalidMsg,
  emptyMsg,
  onChange,
  initialDataUrl,
  initialAspectRatio
}: Props) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(initialDataUrl ?? null);
  const [dragOver, setDragOver] = useState(false);

  useEffect(() => {
    if (initialDataUrl) {
      onChange(initialDataUrl, initialAspectRatio ?? 1);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function reject(msg: string) {
    setError(msg);
    setInfo(null);
    setPreview(null);
    onChange(null, 1);
  }

  async function handleFile(file: File) {
    setError(null);
    setInfo(null);

    // The component is reused across locales; SignatureManager only passes
    // the two pre-existing messages, so detect lang inline for new ones
    // instead of breaking the prop API.
    const isEn =
      typeof document !== "undefined" &&
      document.documentElement.lang.toLowerCase().startsWith("en");
    const msgTooLarge = isEn
      ? "Image too large (max 2 MB)"
      : "La imagen es demasiado grande (máx 2 MB)";
    const msgReadFail = isEn ? "Could not read file." : "No se pudo leer el archivo.";
    const msgNotImage = isEn
      ? "File is not a valid image."
      : "El archivo no es una imagen válida.";
    const msgJpegTip = isEn
      ? "For best results, upload a PNG with transparent background."
      : "Para mejor resultado, sube un PNG con fondo transparente.";

    if (file.size > MAX_BYTES) {
      reject(msgTooLarge);
      return;
    }

    // MIME and extension are both attacker-controlled; sniff the magic bytes
    // before decoding. PNG: 89 50 4E 47 0D 0A 1A 0A. JPEG: FF D8 FF.
    let head: Uint8Array;
    try {
      head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
    } catch {
      reject(msgReadFail);
      return;
    }
    const isPng =
      head.length >= 8 &&
      head[0] === 0x89 &&
      head[1] === 0x50 &&
      head[2] === 0x4e &&
      head[3] === 0x47 &&
      head[4] === 0x0d &&
      head[5] === 0x0a &&
      head[6] === 0x1a &&
      head[7] === 0x0a;
    const isJpeg =
      head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    if (!isPng && !isJpeg) {
      reject(invalidMsg);
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      const url = reader.result as string;
      const img = new Image();
      img.onload = () => {
        if (img.width === 0 || img.height === 0) {
          reject(emptyMsg);
          return;
        }
        const c = document.createElement("canvas");
        c.width = img.width;
        c.height = img.height;
        const ctx = c.getContext("2d");
        if (!ctx) {
          reject(emptyMsg);
          return;
        }
        // Don't pre-fill with white: that turned every JPG signature into a
        // visible box when placed on coloured pages. JPEG has no alpha so the
        // re-encode preserves whatever the user uploaded.
        ctx.clearRect(0, 0, c.width, c.height);
        ctx.drawImage(img, 0, 0);

        // PNGs may be saved without an alpha channel (e.g. exported flat from
        // a scanner); detect by sampling the image data so trim falls back to
        // a near-white threshold when there's no usable transparency.
        const hasAlpha = isJpeg ? false : pngHasUsableAlpha(ctx, c.width, c.height);
        const trimmed = trimTransparent(c, !hasAlpha);
        if (!trimmed) {
          reject(emptyMsg);
          return;
        }
        const outUrl = trimmed.canvas.toDataURL("image/png");
        setPreview(outUrl);
        if (isJpeg) setInfo(msgJpegTip);
        onChange(outUrl, trimmed.height / trimmed.width);
      };
      img.onerror = () => {
        reject(msgNotImage);
      };
      img.src = url;
    };
    reader.onerror = () => {
      reject(msgReadFail);
    };
    reader.readAsDataURL(file);
  }

  function onDrop(e: React.DragEvent<HTMLLabelElement>) {
    e.preventDefault();
    setDragOver(false);
    const f = e.dataTransfer.files?.[0];
    if (f) void handleFile(f);
  }

  return (
    <div className={styles.uploadWrap}>
      <label
        className={[styles.uploadDrop, dragOver && styles.uploadDropActive]
          .filter(Boolean)
          .join(" ")}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={onDrop}
      >
        <input
          ref={inputRef}
          type="file"
          accept="image/png,image/jpeg,.png,.jpg,.jpeg"
          className={styles.fileInput}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleFile(f);
            e.target.value = "";
          }}
        />
        {preview ? (
          <img src={preview} alt="" className={styles.uploadPreview} />
        ) : (
          <span className={styles.uploadDropLabel}>{dropLabel}</span>
        )}
      </label>
      <p className={styles.hint}>{hint}</p>
      {info && <p className={styles.hintMuted}>{info}</p>}
      {error && <p className={styles.errorText}>{error}</p>}
    </div>
  );
}

function pngHasUsableAlpha(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number
): boolean {
  const data = ctx.getImageData(0, 0, w, h).data;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 255) return true;
  }
  return false;
}

function trimTransparent(
  canvas: HTMLCanvasElement,
  treatNearWhiteAsEmpty: boolean
): { canvas: HTMLCanvasElement; width: number; height: number } | null {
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
      const i = (y * w + x) * 4;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const a = data[i + 3];
      // JPEG has no alpha so a is always 255; fall back to a near-white
      // threshold to strip scanner margins. PNGs use real alpha.
      const visible = treatNearWhiteAsEmpty
        ? r < 240 || g < 240 || b < 240
        : a > 0;
      if (visible) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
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
  return { canvas: out, width: cw, height: ch };
}
