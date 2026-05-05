import { useEffect, useRef, useState } from "react";
import { nanoid } from "nanoid";
import styles from "./SignatureManager.module.css";
import SignatureDrawCanvas from "./SignatureDrawCanvas";
import SignatureUpload from "./SignatureUpload";
import ConfirmDialog from "./ConfirmDialog";
import { IconClose, IconTrash, IconCheck } from "./icons";
import type { Locale, Signature } from "./lib/types";
import { t } from "./lib/i18n";
import { useFocusTrap } from "./lib/useFocusTrap";

interface Props {
  locale: Locale;
  open: boolean;
  signatures: Signature[];
  activeSignatureId: string | null;
  initialTab?: "saved" | "create";
  onClose: () => void;
  onSave: (sig: Signature) => void;
  onDelete: (id: string) => void;
  onActivate: (id: string) => void;
  onRename: (id: string, name: string) => void;
}

export default function SignatureManager(props: Props) {
  const {
    locale,
    open,
    signatures,
    activeSignatureId,
    onClose,
    onSave,
    onDelete,
    onActivate,
    onRename
  } = props;

  const [tab, setTab] = useState<"saved" | "create">(
    props.initialTab ?? (signatures.length > 0 ? "saved" : "create")
  );
  const [createMode, setCreateMode] = useState<"upload" | "draw">("draw");
  const [pendingDataUrl, setPendingDataUrl] = useState<string | null>(null);
  const [pendingAspect, setPendingAspect] = useState<number>(0.4);
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState<string | null>(null);
  const [confirmDel, setConfirmDel] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(dialogRef, open);

  useEffect(() => {
    if (!open) return;
    setTab(props.initialTab ?? (signatures.length > 0 ? "saved" : "create"));
    setPendingDataUrl(null);
    setName("");
    setNameError(null);
  }, [open, props.initialTab, signatures.length]);

  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const handleSave = () => {
    if (!pendingDataUrl) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setNameError(t(locale, "manager.nameRequired"));
      return;
    }
    const sourceKind: "upload" | "drawn" = createMode === "draw" ? "drawn" : "upload";
    const sig: Signature = {
      id: nanoid(10),
      name: trimmedName,
      source: { kind: sourceKind, dataUrl: pendingDataUrl },
      aspectRatio: pendingAspect,
      createdAt: Date.now()
    };
    onSave(sig);
    setPendingDataUrl(null);
    setName("");
    setNameError(null);
  };

  return (
    <>
      <div
        className={styles.overlay}
        role="presentation"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <div
          ref={dialogRef}
          className={styles.dialog}
          role="dialog"
          aria-modal="true"
          aria-labelledby="sig-manager-title"
        >
          <div className={styles.header}>
            <h2 id="sig-manager-title" className={styles.title}>
              {t(locale, "manager.title")}
            </h2>
            <button
              type="button"
              className={styles.iconBtn}
              aria-label={t(locale, "common.close")}
              onClick={onClose}
            >
              <IconClose />
            </button>
          </div>

          <div className={styles.tabs} role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "saved"}
              className={[styles.tab, tab === "saved" && styles.tabActive]
                .filter(Boolean)
                .join(" ")}
              onClick={() => setTab("saved")}
            >
              {t(locale, "manager.tabSaved")}
              {signatures.length > 0 && (
                <span className={styles.tabBadge}>{signatures.length}</span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "create"}
              className={[styles.tab, tab === "create" && styles.tabActive]
                .filter(Boolean)
                .join(" ")}
              onClick={() => setTab("create")}
            >
              {t(locale, "manager.tabCreate")}
            </button>
          </div>

          {tab === "saved" && (
            <div className={styles.body}>
              {signatures.length === 0 ? (
                <div className={styles.empty}>
                  <p>{t(locale, "manager.empty")}</p>
                  <button
                    type="button"
                    className={styles.primaryBtn}
                    onClick={() => setTab("create")}
                  >
                    {t(locale, "manager.createFirst")}
                  </button>
                </div>
              ) : (
                <ul className={styles.savedList}>
                  {signatures.map((s) => (
                    <SavedRow
                      key={s.id}
                      sig={s}
                      isActive={s.id === activeSignatureId}
                      onActivate={() => {
                        onActivate(s.id);
                        onClose();
                      }}
                      onDelete={() => setConfirmDel(s.id)}
                      onRename={(name) => onRename(s.id, name)}
                      labelUse={t(locale, "manager.use")}
                      labelDelete={t(locale, "common.delete")}
                    />
                  ))}
                </ul>
              )}
            </div>
          )}

          {tab === "create" && (
            <div className={styles.body}>
              <div className={styles.modeRow}>
                <label className={styles.radioOption}>
                  <input
                    type="radio"
                    name="create-mode"
                    checked={createMode === "draw"}
                    onChange={() => {
                      setCreateMode("draw");
                      setPendingDataUrl(null);
                    }}
                  />
                  <span>{t(locale, "manager.optionDraw")}</span>
                </label>
                <label className={styles.radioOption}>
                  <input
                    type="radio"
                    name="create-mode"
                    checked={createMode === "upload"}
                    onChange={() => {
                      setCreateMode("upload");
                      setPendingDataUrl(null);
                    }}
                  />
                  <span>{t(locale, "manager.optionUpload")}</span>
                </label>
              </div>

              {createMode === "draw" ? (
                <SignatureDrawCanvas
                  onChange={(d, ar) => {
                    setPendingDataUrl(d);
                    if (d) setPendingAspect(ar);
                  }}
                  drawHint={t(locale, "manager.drawHint")}
                  clearLabel={t(locale, "manager.drawClear")}
                />
              ) : (
                <SignatureUpload
                  onChange={(d, ar) => {
                    setPendingDataUrl(d);
                    if (d) setPendingAspect(ar);
                  }}
                  dropLabel={t(locale, "manager.uploadDrop")}
                  hint={t(locale, "manager.uploadHint")}
                  invalidMsg={t(locale, "manager.uploadInvalid")}
                  emptyMsg={t(locale, "manager.uploadEmpty")}
                />
              )}

              <div className={styles.saveRow}>
                <input
                  type="text"
                  className={styles.nameInput}
                  placeholder={t(locale, "manager.namePlaceholder")}
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    if (nameError) setNameError(null);
                  }}
                />
                <button
                  type="button"
                  className={styles.primaryBtn}
                  onClick={handleSave}
                  disabled={!pendingDataUrl}
                >
                  {t(locale, "manager.drawSave")}
                </button>
              </div>
              {nameError && <p className={styles.errorText}>{nameError}</p>}
              {!pendingDataUrl && createMode === "draw" && (
                <p className={styles.hintMuted}>
                  {t(locale, "manager.drawEmpty")}
                </p>
              )}
            </div>
          )}
        </div>
      </div>
      <ConfirmDialog
        open={!!confirmDel}
        title={t(locale, "manager.deleteConfirmTitle")}
        description={t(locale, "manager.deleteConfirmText")}
        confirmLabel={t(locale, "common.delete")}
        cancelLabel={t(locale, "common.cancel")}
        destructive
        onCancel={() => setConfirmDel(null)}
        onConfirm={() => {
          if (confirmDel) onDelete(confirmDel);
          setConfirmDel(null);
        }}
      />
    </>
  );
}

function SavedRow({
  sig,
  isActive,
  onActivate,
  onDelete,
  onRename,
  labelUse,
  labelDelete
}: {
  sig: Signature;
  isActive: boolean;
  onActivate: () => void;
  onDelete: () => void;
  onRename: (name: string) => void;
  labelUse: string;
  labelDelete: string;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(sig.name);

  return (
    <li className={styles.savedRow}>
      <div className={styles.previewBox}>
        <img src={sig.source.dataUrl} alt="" className={styles.previewImg} />
      </div>
      <div className={styles.savedMeta}>
        {editing ? (
          <input
            type="text"
            className={styles.nameInputInline}
            value={draft}
            autoFocus
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => {
              setEditing(false);
              const v = draft.trim();
              if (v && v !== sig.name) onRename(v);
              else setDraft(sig.name);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              if (e.key === "Escape") {
                setDraft(sig.name);
                setEditing(false);
              }
            }}
          />
        ) : (
          <button
            type="button"
            className={styles.nameButton}
            onClick={() => setEditing(true)}
            title={sig.name}
          >
            {sig.name}
            {isActive && (
              <span className={styles.activeMark} aria-label="activa">
                <IconCheck width={12} height={12} />
              </span>
            )}
          </button>
        )}
      </div>
      <div className={styles.savedActions}>
        <button type="button" className={styles.linkBtn} onClick={onActivate}>
          {labelUse}
        </button>
        <button
          type="button"
          className={styles.iconBtn}
          aria-label={labelDelete}
          onClick={onDelete}
        >
          <IconTrash />
        </button>
      </div>
    </li>
  );
}
