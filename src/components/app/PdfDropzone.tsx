import { useRef, useState } from "react";
import styles from "./PdfList.module.css";
import type { Locale } from "./lib/types";
import { t } from "./lib/i18n";
import { IconUpload } from "./icons";

interface Props {
  locale: Locale;
  onFiles: (files: File[]) => void;
  variant?: "full" | "compact";
}

export default function PdfDropzone({ locale, onFiles, variant = "full" }: Props) {
  const [drag, setDrag] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  function pickFiles() {
    inputRef.current?.click();
  }

  function onDrop(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDrag(false);
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length) onFiles(files);
  }

  if (variant === "compact") {
    return (
      <button type="button" className={styles.addBtn} onClick={pickFiles}>
        <IconUpload width={14} height={14} />
        <span>{t(locale, "list.add")}</span>
        <input
          ref={inputRef}
          type="file"
          accept="application/pdf,.pdf"
          multiple
          className={styles.hiddenInput}
          onChange={(e) => {
            const files = Array.from(e.target.files || []);
            if (files.length) onFiles(files);
            e.target.value = "";
          }}
        />
      </button>
    );
  }

  return (
    <div
      className={[styles.dropzone, drag && styles.dropzoneActive]
        .filter(Boolean)
        .join(" ")}
      onDragOver={(e) => {
        e.preventDefault();
        if (!drag) setDrag(true);
      }}
      onDragLeave={() => setDrag(false)}
      onDrop={onDrop}
      onClick={pickFiles}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          pickFiles();
        }
      }}
    >
      <IconUpload width={20} height={20} />
      <p className={styles.dropTitle}>{t(locale, "list.dropHere")}</p>
      <p className={styles.dropHint}>{t(locale, "list.dropHint")}</p>
      <input
        ref={inputRef}
        type="file"
        accept="application/pdf,.pdf"
        multiple
        className={styles.hiddenInput}
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          if (files.length) onFiles(files);
          e.target.value = "";
        }}
        onClick={(e) => e.stopPropagation()}
      />
    </div>
  );
}
