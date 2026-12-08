import { useEffect, useMemo, useRef, useState } from "react";
import { nanoid } from "nanoid";
import styles from "./SignatureManager.module.css";
import SignatureDrawCanvas from "./SignatureDrawCanvas";
import SignatureUpload from "./SignatureUpload";
import ConfirmDialog from "./ConfirmDialog";
import {
  IconClose,
  IconTrash,
  IconCheck,
  IconPencil,
  IconSignaturePreview
} from "./icons";
import type {
  Locale,
  Signature,
  SignatureBase,
  SignatureTextLayer
} from "./lib/types";
import { t } from "./lib/i18n";
import { useFocusTrap } from "./lib/useFocusTrap";
import {
  DEFAULT_TEXT_LAYER,
  renderSignature,
  textHasContent,
  type RenderResult
} from "./lib/signatureRenderer";

interface Props {
  locale: Locale;
  open: boolean;
  signatures: Signature[];
  activeSignatureId: string | null;
  initialTab?: "saved" | "create";
  onClose: () => void;
  onSave: (sig: Signature) => void;
  /** Update an existing signature in place. Same id and createdAt; new
   *  base/text/preview/name. Wired to the Edit button on saved rows. */
  onUpdate: (sig: Signature) => void;
  onDelete: (id: string) => void;
  onActivate: (id: string) => void;
  onRename: (id: string, name: string) => void;
}

type ImageMode = "none" | "draw" | "upload";

export default function SignatureManager(props: Props) {
  const {
    locale,
    open,
    signatures,
    activeSignatureId,
    onClose,
    onSave,
    onUpdate,
    onDelete,
    onActivate,
    onRename
  } = props;

  const [tab, setTab] = useState<"saved" | "create">(
    props.initialTab ?? (signatures.length > 0 ? "saved" : "create")
  );

  // Estado del compositor — único punto de verdad mientras se crea o edita
  // una firma. Cuando `editingId` está set el compositor opera en modo
  // "editar firma existente": pre-rellena los campos al entrar y al guardar
  // dispara onUpdate (mismo id, mismo createdAt) en vez de onSave.
  const [editingId, setEditingId] = useState<string | null>(null);
  const [imageMode, setImageMode] = useState<ImageMode>("draw");
  const [imageData, setImageData] = useState<{
    dataUrl: string;
    aspectRatio: number;
  } | null>(null);
  const [textOn, setTextOn] = useState(false);
  const [text, setText] = useState<SignatureTextLayer>(DEFAULT_TEXT_LAYER);
  const [name, setName] = useState("");
  const [nameError, setNameError] = useState<string | null>(null);
  const [confirmDel, setConfirmDel] = useState<string | null>(null);

  // Render del preview en vivo. Debounced 80 ms para no recalcular en cada
  // tecla, suficientemente rápido para sentirse instantáneo.
  const [preview, setPreview] = useState<RenderResult | null>(null);
  const [previewError, setPreviewError] = useState(false);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(dialogRef, open);

  useEffect(() => {
    if (!open) return;
    setTab(props.initialTab ?? (signatures.length > 0 ? "saved" : "create"));
    // Reseteo del compositor al abrir.
    setEditingId(null);
    setImageMode("draw");
    setImageData(null);
    setTextOn(false);
    setText(DEFAULT_TEXT_LAYER);
    setName("");
    setNameError(null);
    setPreview(null);
    setPreviewError(false);
  }, [open, props.initialTab, signatures.length]);

  // Pre-fill the composer from the signature being edited. Runs each time
  // the user enters edit mode (clicks "Editar" on a saved row) — the saved
  // image becomes the canvas/upload base, the text layer is restored, the
  // name is copied. If the target signature was deleted in the meantime
  // (e.g. another tab) we silently exit edit mode.
  useEffect(() => {
    if (!open || !editingId) return;
    const sig = signatures.find((s) => s.id === editingId);
    if (!sig) {
      setEditingId(null);
      return;
    }
    if (sig.base.kind === "image") {
      setImageMode(sig.base.origin === "upload" ? "upload" : "draw");
      setImageData({
        dataUrl: sig.base.dataUrl,
        aspectRatio: sig.base.aspectRatio
      });
    } else {
      setImageMode("none");
      setImageData(null);
    }
    if (sig.text) {
      setTextOn(true);
      setText(sig.text);
    } else {
      setTextOn(false);
      setText(DEFAULT_TEXT_LAYER);
    }
    setName(sig.name);
    setNameError(null);
    // We deliberately depend only on the editing id and `open`, not on the
    // full `signatures` list — re-running on every signature mutation would
    // wipe the composer state mid-edit (e.g. if a rename in another tab
    // arrived through storage events).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingId, open]);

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

  // Construye un Signature parcial para alimentar al renderer.
  const previewInput = useMemo(() => {
    const base: SignatureBase =
      imageMode !== "none" && imageData
        ? {
            kind: "image",
            dataUrl: imageData.dataUrl,
            aspectRatio: imageData.aspectRatio,
            origin: imageMode === "draw" ? "drawn" : "upload"
          }
        : { kind: "none" };
    const textLayer = textOn ? text : null;
    return { base, text: textLayer };
  }, [imageMode, imageData, textOn, text]);

  const hasBaseContent = previewInput.base.kind === "image";
  const hasTextContent = textHasContent(previewInput.text);
  const hasAnyContent = hasBaseContent || hasTextContent;

  // Re-render del preview con debounce para no machacar el canvas en cada
  // keystroke. Si no hay contenido (ni imagen ni texto útil) limpiamos el
  // preview para que el placeholder vuelva a aparecer.
  useEffect(() => {
    if (!open || tab !== "create") return;
    if (!hasAnyContent) {
      setPreview(null);
      setPreviewError(false);
      return;
    }
    let cancelled = false;
    const handle = window.setTimeout(async () => {
      try {
        const r = await renderSignature(previewInput, {
          locale,
          targetWidth: 600
        });
        if (!cancelled) {
          setPreview(r);
          setPreviewError(false);
        }
      } catch {
        if (!cancelled) {
          setPreview(null);
          setPreviewError(true);
        }
      }
    }, 80);
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [open, tab, previewInput, locale, hasAnyContent]);

  const canSave = hasAnyContent && !!preview;
  const isEditing = editingId !== null;
  const editingSignature = isEditing
    ? signatures.find((s) => s.id === editingId) ?? null
    : null;

  const handleSave = () => {
    // The name is optional: an unnamed signature gets "Firma N".
    const trimmedName =
      name.trim() ||
      editingSignature?.name ||
      t(locale, "manager.defaultName", { n: signatures.length + 1 });
    if (!preview || !hasAnyContent) return;
    if (isEditing && editingSignature) {
      const updated: Signature = {
        id: editingSignature.id,
        name: trimmedName,
        base: previewInput.base,
        text: previewInput.text,
        preview: { dataUrl: preview.dataUrl, aspectRatio: preview.aspectRatio },
        createdAt: editingSignature.createdAt
      };
      onUpdate(updated);
      return;
    }
    const sig: Signature = {
      id: nanoid(10),
      name: trimmedName,
      base: previewInput.base,
      text: previewInput.text,
      preview: { dataUrl: preview.dataUrl, aspectRatio: preview.aspectRatio },
      createdAt: Date.now()
    };
    onSave(sig);
  };

  const handleEnterEdit = (id: string) => {
    setEditingId(id);
    setTab("create");
  };

  const handleExitEdit = () => {
    setEditingId(null);
    setTab("saved");
    setImageMode("draw");
    setImageData(null);
    setTextOn(false);
    setText(DEFAULT_TEXT_LAYER);
    setName("");
    setNameError(null);
    setPreview(null);
    setPreviewError(false);
  };

  if (!open) return null;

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
          className={[
            styles.dialog,
            tab === "create" && styles.dialogWide
          ]
            .filter(Boolean)
            .join(" ")}
          role="dialog"
          aria-modal="true"
          aria-labelledby="sig-manager-title"
        >
          <div className={styles.header}>
            <h2 id="sig-manager-title" className={styles.title}>
              {isEditing
                ? t(locale, "manager.editTitle")
                : tab === "create"
                  ? t(locale, "manager.createTitle")
                  : t(locale, "manager.title")}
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

          {/* Las pestañas se ocultan en modo edición: el usuario está en
              un sub-flujo "editar firma X" y volver al listado debe ser
              una acción explícita (botón Volver), no un click despistado. */}
          {!isEditing && (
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
          )}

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
                      onEdit={() => handleEnterEdit(s.id)}
                      onDelete={() => setConfirmDel(s.id)}
                      onRename={(newName) => onRename(s.id, newName)}
                      labelUse={t(locale, "manager.use")}
                      labelEdit={t(locale, "manager.edit")}
                      labelDelete={t(locale, "common.delete")}
                    />
                  ))}
                </ul>
              )}
            </div>
          )}

          {tab === "create" && (
            <>
              <div className={styles.composerBody}>
                <div className={styles.composerPreviewCol}>
                  <SignaturePreview
                    result={preview}
                    locale={locale}
                    isError={previewError}
                    hasContent={hasAnyContent}
                  />
                </div>

                <div className={styles.composerForm}>
                  <ImageBaseSection
                    locale={locale}
                    mode={imageMode}
                    data={imageData}
                    initialDataUrl={
                      // Sólo pre-pintamos el child cuando el modo actual
                      // coincide con el origen de la firma editada. Si el
                      // usuario cambia de modo, `imageData` se limpia y la
                      // próxima vez que vuelva al modo original el child
                      // monta vacío (no resucitamos lo que descartó).
                      isEditing && imageData ? imageData.dataUrl : null
                    }
                    initialAspectRatio={
                      isEditing && imageData ? imageData.aspectRatio : undefined
                    }
                    onModeChange={(m) => {
                      setImageMode(m);
                      setImageData(null);
                    }}
                    onDataChange={(dataUrl, aspectRatio) =>
                      setImageData(dataUrl ? { dataUrl, aspectRatio } : null)
                    }
                  />
                  <TextLayerSection
                    locale={locale}
                    enabled={textOn}
                    text={text}
                    imageActive={imageMode !== "none"}
                    onToggle={setTextOn}
                    onChange={setText}
                  />
                </div>
              </div>

              <div className={styles.composerFooter}>
                <div className={styles.saveRow}>
                  {isEditing && (
                    <button
                      type="button"
                      className={styles.linkBtn}
                      onClick={handleExitEdit}
                    >
                      {t(locale, "manager.editBack")}
                    </button>
                  )}
                  <input
                    type="text"
                    className={styles.nameInput}
                    placeholder={t(locale, "manager.namePlaceholder")}
                    aria-label={t(locale, "manager.namePlaceholder")}
                    maxLength={60}
                    value={name}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && canSave) handleSave();
                    }}
                    onChange={(e) => {
                      setName(e.target.value);
                      if (nameError) setNameError(null);
                    }}
                  />
                  <button
                    type="button"
                    className={styles.primaryBtn}
                    onClick={handleSave}
                    disabled={!canSave}
                  >
                    {isEditing
                      ? t(locale, "manager.editSave")
                      : t(locale, "manager.drawSave")}
                  </button>
                </div>
                {nameError && (
                  <p className={styles.errorText}>{nameError}</p>
                )}
                {!nameError && !hasAnyContent && (
                  <p className={styles.hintMuted}>
                    {t(locale, "manager.compose.needSomething")}
                  </p>
                )}
              </div>
            </>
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

/* ------------------------------------------------------------------ *
 * Image base section
 * ------------------------------------------------------------------ */

interface ImageBaseSectionProps {
  locale: Locale;
  mode: ImageMode;
  data: { dataUrl: string; aspectRatio: number } | null;
  /** Pre-paint the active mode's child with this image (edit flow). The
   *  child only reads it on its first mount, so a key change is what
   *  triggers a re-prefill — see `mode` in the rendered child below. */
  initialDataUrl?: string | null;
  initialAspectRatio?: number;
  onModeChange: (m: ImageMode) => void;
  onDataChange: (dataUrl: string | null, aspectRatio: number) => void;
}

function ImageBaseSection({
  locale,
  mode,
  initialDataUrl,
  initialAspectRatio,
  onModeChange,
  onDataChange
}: ImageBaseSectionProps) {
  return (
    <section className={styles.section}>
      <h4 className={styles.sectionTitle}>
        {t(locale, "manager.compose.imageTitle")}
      </h4>
      <Segmented
        options={[
          { value: "none", label: t(locale, "manager.compose.imageNone") },
          { value: "draw", label: t(locale, "manager.compose.imageDraw") },
          { value: "upload", label: t(locale, "manager.compose.imageUpload") }
        ]}
        value={mode}
        onChange={(v) => onModeChange(v as ImageMode)}
      />
      {mode === "draw" && (
        <div className={styles.imageMount}>
          <SignatureDrawCanvas
            onChange={onDataChange}
            drawHint={t(locale, "manager.drawHint")}
            clearLabel={t(locale, "manager.drawClear")}
            undoLabel={t(locale, "manager.drawUndo")}
            initialDataUrl={initialDataUrl ?? null}
            initialAspectRatio={initialAspectRatio}
          />
        </div>
      )}
      {mode === "upload" && (
        <div className={styles.imageMount}>
          <SignatureUpload
            onChange={onDataChange}
            dropLabel={t(locale, "manager.uploadDrop")}
            hint={t(locale, "manager.uploadHint")}
            invalidMsg={t(locale, "manager.uploadInvalid")}
            emptyMsg={t(locale, "manager.uploadEmpty")}
            initialDataUrl={initialDataUrl ?? null}
            initialAspectRatio={initialAspectRatio}
          />
        </div>
      )}
      {mode === "none" && (
        <p className={styles.hintMuted}>
          {t(locale, "manager.compose.imageNoneHint")}
        </p>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * Text layer section
 * ------------------------------------------------------------------ */

interface TextLayerSectionProps {
  locale: Locale;
  enabled: boolean;
  text: SignatureTextLayer;
  /** Si hay una capa de imagen (cualquier modo distinto de "none"),
   *  mostramos el control de posición del texto respecto a ella. */
  imageActive: boolean;
  onToggle: (on: boolean) => void;
  onChange: (next: SignatureTextLayer) => void;
}

function TextLayerSection({
  locale,
  enabled,
  text,
  imageActive,
  onToggle,
  onChange
}: TextLayerSectionProps) {
  const patch = (p: Partial<SignatureTextLayer>) =>
    onChange({ ...text, ...p });
  return (
    <section className={styles.section}>
      <h4 className={styles.sectionTitle}>
        {t(locale, "manager.compose.textTitle")}
      </h4>
      <label className={styles.toggleRow}>
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => onToggle(e.target.checked)}
        />
        <span>{t(locale, "manager.compose.textToggle")}</span>
      </label>
      {enabled && (
        <div className={styles.fields}>
          <Field
            label={t(locale, "manager.compose.fieldName")}
            value={text.name}
            onChange={(v) => patch({ name: v })}
            placeholder="Nombre Apellido1 Apellido2"
          />
          <Field
            label={t(locale, "manager.compose.fieldDni")}
            value={text.dni}
            onChange={(v) => patch({ dni: v })}
            placeholder="12345678X"
          />
          <Field
            label={t(locale, "manager.compose.fieldRole")}
            value={text.role}
            onChange={(v) => patch({ role: v })}
            placeholder={
              locale === "en" ? "Role / department" : "Cargo / departamento"
            }
          />
          <Field
            label={t(locale, "manager.compose.fieldCity")}
            value={text.city}
            onChange={(v) => patch({ city: v })}
            placeholder={locale === "en" ? "Toledo" : "Toledo"}
          />
          <FreeTextField
            label={t(locale, "manager.compose.fieldFreeText")}
            value={text.freeText}
            onChange={(v) => patch({ freeText: v })}
            placeholder={t(locale, "manager.compose.fieldFreeTextHint")}
          />
          <label className={styles.toggleRow}>
            <input
              type="checkbox"
              checked={text.prefixFdo}
              onChange={(e) => patch({ prefixFdo: e.target.checked })}
            />
            <span>{t(locale, "manager.compose.prefixFdo")}</span>
          </label>
          <label className={styles.toggleRow}>
            <input
              type="checkbox"
              checked={text.showDate}
              onChange={(e) => patch({ showDate: e.target.checked })}
            />
            <span>{t(locale, "manager.compose.showDate")}</span>
          </label>
          <div className={styles.styleRow}>
            <span className={styles.styleLabel}>
              {t(locale, "manager.compose.styleAlign")}
            </span>
            <Segmented
              options={[
                { value: "left", label: "L" },
                { value: "center", label: "C" },
                { value: "right", label: "R" }
              ]}
              value={text.align}
              onChange={(v) =>
                patch({ align: v as SignatureTextLayer["align"] })
              }
              compact
            />
          </div>
          <div className={styles.styleRow}>
            <span className={styles.styleLabel}>
              {t(locale, "manager.compose.styleSize")}
            </span>
            <Segmented
              options={[
                { value: "small", label: "S" },
                { value: "medium", label: "M" },
                { value: "large", label: "L" }
              ]}
              value={text.fontSize}
              onChange={(v) =>
                patch({
                  fontSize: v as SignatureTextLayer["fontSize"]
                })
              }
              compact
            />
          </div>
          {imageActive && (
            <div className={styles.styleRow}>
              <span className={styles.styleLabel}>
                {t(locale, "manager.compose.stylePosition")}
              </span>
              <Segmented
                options={[
                  {
                    value: "below",
                    label: t(locale, "manager.compose.posBelow")
                  },
                  {
                    value: "above",
                    label: t(locale, "manager.compose.posAbove")
                  },
                  {
                    value: "right",
                    label: t(locale, "manager.compose.posRight")
                  },
                  {
                    value: "left",
                    label: t(locale, "manager.compose.posLeft")
                  }
                ]}
                value={text.position}
                onChange={(v) =>
                  patch({
                    position: v as SignatureTextLayer["position"]
                  })
                }
                compact
              />
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * Preview
 * ------------------------------------------------------------------ */

interface SignaturePreviewProps {
  result: RenderResult | null;
  locale: Locale;
  isError: boolean;
  hasContent: boolean;
}

function SignaturePreview({
  result,
  locale,
  isError,
  hasContent
}: SignaturePreviewProps) {
  return (
    <>
      <div className={styles.previewLabelRow}>
        <span className={styles.previewLabel}>
          {t(locale, "manager.compose.previewLabel")}
        </span>
        <span className={styles.previewSubLabel}>
          {t(locale, "manager.compose.previewSubLabel")}
        </span>
      </div>
      <div className={styles.previewPaper}>
        {result ? (
          <img
            src={result.dataUrl}
            alt=""
            className={styles.previewRendered}
          />
        ) : isError ? (
          <div className={styles.previewEmpty}>
            <IconSignaturePreview className={styles.previewEmptyIcon} />
            <p>{t(locale, "manager.compose.previewError")}</p>
          </div>
        ) : !hasContent ? (
          <div className={styles.previewEmpty}>
            <IconSignaturePreview className={styles.previewEmptyIcon} />
            <p>{t(locale, "manager.compose.previewEmpty")}</p>
          </div>
        ) : (
          <div className={styles.previewEmpty}>
            <p>{t(locale, "manager.compose.previewLoading")}</p>
          </div>
        )}
      </div>
    </>
  );
}

/* ------------------------------------------------------------------ *
 * Reusable bits
 * ------------------------------------------------------------------ */

interface SegmentedOption {
  value: string;
  label: string;
}
function Segmented({
  options,
  value,
  onChange,
  compact
}: {
  options: SegmentedOption[];
  value: string;
  onChange: (next: string) => void;
  compact?: boolean;
}) {
  return (
    <div
      className={[styles.segmented, compact && styles.segmentedCompact]
        .filter(Boolean)
        .join(" ")}
      role="radiogroup"
    >
      {options.map((o) => {
        const active = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={active}
            className={[
              styles.segmentedItem,
              active && styles.segmentedItemActive
            ]
              .filter(Boolean)
              .join(" ")}
            onClick={() => onChange(o.value)}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

function Field({
  label,
  value,
  onChange,
  placeholder
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  return (
    <label className={styles.field}>
      <span className={styles.fieldLabel}>{label}</span>
      <input
        type="text"
        className={styles.fieldInput}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

function FreeTextField({
  label,
  value,
  onChange,
  placeholder
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  return (
    <label className={styles.field}>
      <span className={styles.fieldLabel}>{label}</span>
      <textarea
        className={styles.fieldTextarea}
        value={value}
        rows={2}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

/* ------------------------------------------------------------------ *
 * Saved row
 * ------------------------------------------------------------------ */

function SavedRow({
  sig,
  isActive,
  onActivate,
  onEdit,
  onDelete,
  onRename,
  labelUse,
  labelEdit,
  labelDelete
}: {
  sig: Signature;
  isActive: boolean;
  onActivate: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onRename: (name: string) => void;
  labelUse: string;
  labelEdit: string;
  labelDelete: string;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(sig.name);

  return (
    <li className={styles.savedRow}>
      <div className={styles.savedPreviewBox}>
        <img src={sig.preview.dataUrl} alt="" className={styles.savedPreviewImg} />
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
          aria-label={labelEdit}
          title={labelEdit}
          onClick={onEdit}
        >
          <IconPencil />
        </button>
        <button
          type="button"
          className={styles.iconBtn}
          aria-label={labelDelete}
          title={labelDelete}
          onClick={onDelete}
        >
          <IconTrash />
        </button>
      </div>
    </li>
  );
}
