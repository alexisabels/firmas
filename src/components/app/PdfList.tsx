import { memo, useCallback, useEffect, useRef, useState } from "react";
import styles from "./PdfList.module.css";
import PdfDropzone from "./PdfDropzone";
import ConfirmDialog from "./ConfirmDialog";
import { IconClose, IconDrag, IconLock } from "./icons";
import type { Locale, PdfDocEntry } from "./lib/types";
import { t } from "./lib/i18n";
import { getPdfThumbnail } from "./lib/pdfRenderer";

interface Props {
  locale: Locale;
  pdfs: PdfDocEntry[];
  activePdfId: string | null;
  loading?: { current: number; total: number } | null;
  hasSignatures: boolean;
  onAdd: (files: File[]) => void;
  onRemove: (id: string) => void;
  onClear: () => void;
  onSelect: (id: string) => void;
  onReorder: (fromId: string, toId: string) => void;
  onCreateSignature: () => void;
}

function Onboarding({
  locale,
  onCreateSignature,
  onAdd
}: {
  locale: Locale;
  onCreateSignature: () => void;
  onAdd: (files: File[]) => void;
}) {
  const txt = locale === "es"
    ? {
        title: "Para empezar",
        subtitle: "Dos pasos. Por defecto la firma irá en la última página, abajo a la derecha.",
        step1Title: "Crea tu firma",
        step1Body: "Dibújala con el ratón o sube una imagen PNG/JPG.",
        step1Cta: "Crear firma",
        step2Title: "Carga tus PDFs",
        step2Body: "Arrastra los archivos o haz clic para seleccionarlos."
      }
    : {
        title: "To get started",
        subtitle: "Two steps. The signature defaults to the last page, bottom-right.",
        step1Title: "Create your signature",
        step1Body: "Draw with the mouse or upload a PNG/JPG image.",
        step1Cta: "Create signature",
        step2Title: "Load your PDFs",
        step2Body: "Drop the files or click to select them."
      };
  return (
    <div className={styles.onboarding}>
      <h2 className={styles.onboardingTitle}>{txt.title}</h2>
      <p className={styles.onboardingSubtitle}>{txt.subtitle}</p>
      <ol className={styles.onboardingSteps}>
        <li>
          <div className={styles.onboardingStepHead}>
            <strong>{txt.step1Title}</strong>
          </div>
          <p>{txt.step1Body}</p>
          <button
            type="button"
            className={styles.onboardingCta}
            onClick={onCreateSignature}
          >
            {txt.step1Cta}
          </button>
        </li>
        <li>
          <div className={styles.onboardingStepHead}>
            <strong>{txt.step2Title}</strong>
          </div>
          <p>{txt.step2Body}</p>
          <PdfDropzone locale={locale} onFiles={onAdd} variant="full" />
        </li>
      </ol>
    </div>
  );
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function PdfList({
  locale,
  pdfs,
  activePdfId,
  loading,
  hasSignatures,
  onAdd,
  onRemove,
  onClear,
  onSelect,
  onReorder,
  onCreateSignature
}: Props) {
  const [confirmClear, setConfirmClear] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const [dropOver, setDropOver] = useState(false);
  const itemRefs = useRef(new Map<string, HTMLLIElement>());
  const dragIdRef = useRef<string | null>(null);
  dragIdRef.current = dragId;

  useEffect(() => {
    if (!activePdfId) return;
    const el = itemRefs.current.get(activePdfId);
    if (!el) return;
    const reduce =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ block: "nearest", behavior: reduce ? "auto" : "smooth" });
  }, [activePdfId]);

  // Stable per-item handlers so PdfItem can memo cleanly.
  const setItemRef = useCallback((id: string, el: HTMLLIElement | null) => {
    if (el) itemRefs.current.set(id, el);
    else itemRefs.current.delete(id);
  }, []);
  const handleItemDragStart = useCallback(
    (id: string, e: React.DragEvent<HTMLLIElement>) => {
      setDragId(id);
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", id);
    },
    []
  );
  const handleItemDragEnd = useCallback(() => {
    setDragId(null);
    setOverId(null);
  }, []);
  const handleItemDragOver = useCallback(
    (id: string, e: React.DragEvent<HTMLLIElement>) => {
      const cur = dragIdRef.current;
      if (cur && cur !== id) {
        e.preventDefault();
        e.stopPropagation();
        setOverId((prev) => (prev === id ? prev : id));
      }
    },
    []
  );
  const handleItemDragLeave = useCallback((id: string) => {
    setOverId((prev) => (prev === id ? null : prev));
  }, []);
  const handleItemDrop = useCallback(
    (id: string, e: React.DragEvent<HTMLLIElement>) => {
      const cur = dragIdRef.current;
      if (cur && cur !== id) {
        e.preventDefault();
        e.stopPropagation();
        onReorder(cur, id);
      }
      setDragId(null);
      setOverId(null);
    },
    [onReorder]
  );

  if (pdfs.length === 0) {
    return (
      <div className={styles.full}>
        {loading ? (
          <div className={styles.loadingFull} role="status" aria-live="polite">
            <span className={styles.loadingDot} aria-hidden="true" />
            <span className={styles.loadingText}>
              {locale === "es"
                ? `Cargando ${loading.current} de ${loading.total}…`
                : `Loading ${loading.current} of ${loading.total}…`}
            </span>
          </div>
        ) : !hasSignatures ? (
          <Onboarding
            locale={locale}
            onCreateSignature={onCreateSignature}
            onAdd={onAdd}
          />
        ) : (
          <PdfDropzone locale={locale} onFiles={onAdd} variant="full" />
        )}
      </div>
    );
  }

  return (
    <div
      className={[styles.list, dropOver && styles.listDropOver]
        .filter(Boolean)
        .join(" ")}
      onDragOver={(e) => {
        if (!dragId && Array.from(e.dataTransfer.types).includes("Files")) {
          e.preventDefault();
          if (!dropOver) setDropOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDropOver(false);
      }}
      onDrop={(e) => {
        if (!dragId) {
          const files = Array.from(e.dataTransfer.files || []).filter(
            (f) => f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf")
          );
          if (files.length) {
            e.preventDefault();
            onAdd(files);
          }
        }
        setDropOver(false);
      }}
    >
      <div className={styles.head}>
        <PdfDropzone locale={locale} onFiles={onAdd} variant="compact" />
        <button
          type="button"
          className={styles.clearBtn}
          onClick={() => setConfirmClear(true)}
        >
          {t(locale, "list.clear")}
        </button>
      </div>
      {loading && (
        <div className={styles.loadingRow} role="status" aria-live="polite">
          <span className={styles.loadingDot} aria-hidden="true" />
          <span className={styles.loadingText}>
            {locale === "es"
              ? `Cargando ${loading.current} de ${loading.total}…`
              : `Loading ${loading.current} of ${loading.total}…`}
          </span>
        </div>
      )}
      <ul className={styles.items}>
        {pdfs.map((pdf) => {
          const isActive = pdf.id === activePdfId;
          const isDragging = dragId === pdf.id;
          // Compute drop indicator state for this item without leaking dragId
          // into the memoized child (would cause every item to re-render).
          let overState: "none" | "above" | "below" = "none";
          if (overId === pdf.id && dragId && dragId !== pdf.id) {
            const fromIdx = pdfs.findIndex((p) => p.id === dragId);
            const toIdx = pdfs.findIndex((p) => p.id === pdf.id);
            overState =
              fromIdx >= 0 && toIdx >= 0 && fromIdx < toIdx ? "below" : "above";
          }
          return (
            <PdfItem
              key={pdf.id}
              pdf={pdf}
              locale={locale}
              isActive={isActive}
              isDragging={isDragging}
              overState={overState}
              setItemRef={setItemRef}
              onSelect={onSelect}
              onRemove={onRemove}
              onDragStart={handleItemDragStart}
              onDragEnd={handleItemDragEnd}
              onDragOver={handleItemDragOver}
              onDragLeave={handleItemDragLeave}
              onDrop={handleItemDrop}
            />
          );
        })}
      </ul>
      <ConfirmDialog
        open={confirmClear}
        title={t(locale, "list.clearConfirmTitle")}
        description={t(locale, "list.clearConfirmText")}
        confirmLabel={t(locale, "list.clear")}
        cancelLabel={t(locale, "common.cancel")}
        destructive
        onCancel={() => setConfirmClear(false)}
        onConfirm={() => {
          setConfirmClear(false);
          onClear();
        }}
      />
    </div>
  );
}

interface PdfItemProps {
  pdf: PdfDocEntry;
  locale: Locale;
  isActive: boolean;
  isDragging: boolean;
  overState: "none" | "above" | "below";
  setItemRef: (id: string, el: HTMLLIElement | null) => void;
  onSelect: (id: string) => void;
  onRemove: (id: string) => void;
  onDragStart: (id: string, e: React.DragEvent<HTMLLIElement>) => void;
  onDragEnd: () => void;
  onDragOver: (id: string, e: React.DragEvent<HTMLLIElement>) => void;
  onDragLeave: (id: string) => void;
  onDrop: (id: string, e: React.DragEvent<HTMLLIElement>) => void;
}

const PdfItem = memo(
  function PdfItem({
    pdf,
    locale,
    isActive,
    isDragging,
    overState,
    setItemRef,
    onSelect,
    onRemove,
    onDragStart,
    onDragEnd,
    onDragOver,
    onDragLeave,
    onDrop
  }: PdfItemProps) {
    return (
      <li
        ref={(el) => setItemRef(pdf.id, el)}
        className={[
          styles.item,
          isActive && styles.itemActive,
          pdf.encrypted && styles.itemDisabled,
          overState === "above" && styles.itemOver,
          overState === "below" && styles.itemOverBelow,
          isDragging && styles.itemDragging
        ]
          .filter(Boolean)
          .join(" ")}
        onClick={() => {
          if (pdf.encrypted) return;
          onSelect(pdf.id);
        }}
        tabIndex={pdf.encrypted ? undefined : 0}
        aria-current={isActive ? "true" : undefined}
        onKeyDown={(e) => {
          if (pdf.encrypted || e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelect(pdf.id);
          }
        }}
        draggable
        onDragStart={(e) => onDragStart(pdf.id, e)}
        onDragEnd={onDragEnd}
        onDragOver={(e) => onDragOver(pdf.id, e)}
        onDragLeave={() => onDragLeave(pdf.id)}
        onDrop={(e) => onDrop(pdf.id, e)}
      >
        <span
          className={styles.dragHandle}
          aria-label={t(locale, "list.dragHandle")}
          aria-hidden="true"
        >
          <IconDrag width={14} height={14} />
        </span>
        <Thumbnail pdf={pdf} />
        <div className={styles.itemMeta}>
          <span className={styles.itemName} title={pdf.fileName}>
            {pdf.encrypted && (
              <span className={styles.lockIcon} aria-hidden="true">
                <IconLock width={12} height={12} />
              </span>
            )}
            {pdf.fileName}
          </span>
          <span className={styles.itemSub}>
            {pdf.pageCount} {t(locale, "list.pages")} · {fmtSize(pdf.fileSize)}
          </span>
          {pdf.encrypted ? (
            <span className={styles.itemError}>
              {t(locale, "list.protected")}
            </span>
          ) : (
            <span
              className={[
                styles.itemStatus,
                pdf.config.configured && styles.itemStatusOk
              ]
                .filter(Boolean)
                .join(" ")}
            >
              {pdf.config.configured
                ? t(locale, "list.statusReady")
                : pdf.config.signatureId
                  ? t(locale, "list.statusUnconfigured")
                  : t(locale, "list.statusNoSig")}
            </span>
          )}
        </div>
        <button
          type="button"
          className={styles.removeBtn}
          aria-label={t(locale, "list.remove")}
          onClick={(e) => {
            e.stopPropagation();
            onRemove(pdf.id);
          }}
        >
          <IconClose width={12} height={12} />
        </button>
      </li>
    );
  },
  // Skip re-render when nothing visible has changed for this row.
  (a, b) =>
    a.pdf === b.pdf &&
    a.locale === b.locale &&
    a.isActive === b.isActive &&
    a.isDragging === b.isDragging &&
    a.overState === b.overState &&
    a.setItemRef === b.setItemRef &&
    a.onSelect === b.onSelect &&
    a.onRemove === b.onRemove &&
    a.onDragStart === b.onDragStart &&
    a.onDragEnd === b.onDragEnd &&
    a.onDragOver === b.onDragOver &&
    a.onDragLeave === b.onDragLeave &&
    a.onDrop === b.onDrop
);

const Thumbnail = memo(
  function Thumbnail({ pdf }: { pdf: PdfDocEntry }) {
    const [src, setSrc] = useState<string | null>(null);
    useEffect(() => {
      if (pdf.encrypted) return;
      let cancelled = false;
      getPdfThumbnail(pdf.id, pdf.arrayBuffer)
        .then((url) => {
          if (!cancelled) setSrc(url);
        })
        .catch(() => {
          /* leave placeholder */
        });
      return () => {
        cancelled = true;
      };
    }, [pdf.id, pdf.encrypted, pdf.arrayBuffer]);
    return (
      <div className={styles.thumb} aria-hidden="true">
        {src ? <img src={src} alt="" draggable={false} /> : null}
      </div>
    );
  },
  // Re-render only when identity-or-encryption-relevant fields change.
  (a, b) =>
    a.pdf.id === b.pdf.id &&
    a.pdf.encrypted === b.pdf.encrypted &&
    a.pdf.arrayBuffer === b.pdf.arrayBuffer
);
