import { useRef, useState } from "react";
import styles from "./SignatureManager.module.css";

interface Props {
  dropLabel: string;
  hint: string;
  invalidMsg: string;
  emptyMsg: string;
  onChange: (dataUrl: string | null, aspectRatio: number) => void;
}

const ACCEPT_EXTENSIONS = [".png", ".jpg", ".jpeg"];
const ACCEPT_MIMES = ["image/png", "image/jpeg", "image/jpg"];

export default function SignatureUpload({
  dropLabel,
  hint,
  invalidMsg,
  emptyMsg,
  onChange
}: Props) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  function handleFile(file: File) {
    setError(null);
    const lower = file.name.toLowerCase();
    const acceptByMime = ACCEPT_MIMES.includes(file.type);
    const acceptByExt = ACCEPT_EXTENSIONS.some((ext) => lower.endsWith(ext));
    if (!acceptByMime && !acceptByExt) {
      setPreview(null);
      onChange(null, 1);
      setError(invalidMsg);
      return;
    }
    const isJpeg = file.type === "image/jpeg" || lower.endsWith(".jpg") || lower.endsWith(".jpeg");
    const reader = new FileReader();
    reader.onload = () => {
      const url = reader.result as string;
      const img = new Image();
      img.onload = () => {
        if (img.width === 0 || img.height === 0) {
          setError(emptyMsg);
          setPreview(null);
          onChange(null, 1);
          return;
        }
        // pdf-lib's embedPng path needs PNG bytes; JPG signatures get
        // re-encoded onto a white-background canvas so the result still
        // composites correctly over arbitrary PDF page colours.
        let outUrl = url;
        if (isJpeg) {
          const c = document.createElement("canvas");
          c.width = img.width;
          c.height = img.height;
          const ctx = c.getContext("2d");
          if (ctx) {
            ctx.fillStyle = "#ffffff";
            ctx.fillRect(0, 0, c.width, c.height);
            ctx.drawImage(img, 0, 0);
            outUrl = c.toDataURL("image/png");
          }
        }
        setPreview(outUrl);
        onChange(outUrl, img.height / img.width);
      };
      img.onerror = () => {
        setError(emptyMsg);
        setPreview(null);
        onChange(null, 1);
      };
      img.src = url;
    };
    reader.onerror = () => {
      setError(emptyMsg);
      setPreview(null);
      onChange(null, 1);
    };
    reader.readAsDataURL(file);
  }

  function onDrop(e: React.DragEvent<HTMLLabelElement>) {
    e.preventDefault();
    setDragOver(false);
    const f = e.dataTransfer.files?.[0];
    if (f) handleFile(f);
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
            if (f) handleFile(f);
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
      {error && <p className={styles.errorText}>{error}</p>}
    </div>
  );
}
