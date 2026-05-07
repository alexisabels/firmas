import styles from "./Topbar.module.css";
import type { Locale, Signature } from "./lib/types";
import { t } from "./lib/i18n";
import {
  IconPanelLeft,
  IconPanelRight,
  IconUndo,
  IconRedo,
  IconHelp
} from "./icons";

interface Props {
  locale: Locale;
  signatures: Signature[];
  activeSignatureId: string | null;
  canApplyAll: boolean;
  canSign: boolean;
  canAutofirma: boolean;
  pdfsCount: number;
  signableCount: number;
  leftCollapsed: boolean;
  rightCollapsed: boolean;
  canUndo: boolean;
  canRedo: boolean;
  applyAllReason?: string;
  signReason?: string;
  autofirmaReason?: string;
  onSelectSignature: (id: string | null) => void;
  onCreateNew: () => void;
  onOpenManager: () => void;
  onApplyAll: () => void;
  onSignDownload: () => void;
  onAutofirmaSign: () => void;
  onToggleLeft: () => void;
  onToggleRight: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onOpenHelp: () => void;
}

const CREATE_NEW_VALUE = "__create__";

export default function Topbar({
  locale,
  signatures,
  activeSignatureId,
  canApplyAll,
  canSign,
  canAutofirma,
  signableCount,
  leftCollapsed,
  rightCollapsed,
  canUndo,
  canRedo,
  applyAllReason,
  signReason,
  autofirmaReason,
  onSelectSignature,
  onCreateNew,
  onOpenManager,
  onApplyAll,
  onSignDownload,
  onAutofirmaSign,
  onToggleLeft,
  onToggleRight,
  onUndo,
  onRedo,
  onOpenHelp
}: Props) {
  const homeHref = locale === "es" ? "/es/" : "/en/";
  const isMac =
    typeof navigator !== "undefined" &&
    /Mac/i.test(navigator.userAgent || "");
  const cmd = isMac ? "⌘" : "Ctrl";

  return (
    <header className={styles.bar}>
      <a href={homeHref} className={styles.brand}>
        {t(locale, "topbar.brand")}
      </a>
      <button
        type="button"
        className={[styles.iconToggle, !leftCollapsed && styles.iconToggleActive]
          .filter(Boolean)
          .join(" ")}
        onClick={onToggleLeft}
        aria-label={
          locale === "es"
            ? leftCollapsed
              ? "Mostrar lista de PDFs"
              : "Ocultar lista de PDFs"
            : leftCollapsed
              ? "Show PDF list"
              : "Hide PDF list"
        }
        aria-pressed={!leftCollapsed}
        title={locale === "es" ? "Lista de PDFs" : "PDF list"}
      >
        <IconPanelLeft />
      </button>

      <span className={styles.iconSep} aria-hidden="true" />

      <button
        type="button"
        className={styles.iconToggle}
        onClick={onUndo}
        disabled={!canUndo}
        aria-label={locale === "es" ? "Deshacer" : "Undo"}
        title={`${locale === "es" ? "Deshacer" : "Undo"} (${cmd}Z)`}
      >
        <IconUndo />
      </button>
      <button
        type="button"
        className={styles.iconToggle}
        onClick={onRedo}
        disabled={!canRedo}
        aria-label={locale === "es" ? "Rehacer" : "Redo"}
        title={`${locale === "es" ? "Rehacer" : "Redo"} (${cmd}⇧Z)`}
      >
        <IconRedo />
      </button>

      <div className={styles.spacer} />

      <div className={styles.controls}>
        {signatures.length > 0 ? (
          <>
            <select
              className={styles.select}
              aria-label={t(locale, "topbar.activeSignature")}
              value={activeSignatureId ?? ""}
              onChange={(e) => {
                const v = e.target.value;
                if (v === CREATE_NEW_VALUE) {
                  onCreateNew();
                  return;
                }
                onSelectSignature(v || null);
              }}
            >
              <option value="">{t(locale, "topbar.noSignature")}</option>
              {signatures.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
              <option value={CREATE_NEW_VALUE}>
                {t(locale, "topbar.createNew")}
              </option>
            </select>
            <button
              type="button"
              className={styles.btnGhost}
              onClick={onOpenManager}
            >
              {t(locale, "topbar.manage")}
            </button>
          </>
        ) : (
          <button
            type="button"
            className={styles.btnGhost}
            onClick={onCreateNew}
          >
            {t(locale, "manager.createFirst")}
          </button>
        )}
        <span className={styles.sep} aria-hidden="true" />
        <button
          type="button"
          className={
            !canApplyAll && applyAllReason
              ? `${styles.btnGhost} ${styles.withTooltip}`
              : styles.btnGhost
          }
          disabled={!canApplyAll}
          onClick={onApplyAll}
          data-tooltip={!canApplyAll && applyAllReason ? applyAllReason : undefined}
          aria-label={!canApplyAll ? applyAllReason : undefined}
        >
          {t(locale, "topbar.applyAll")}
        </button>
        <button
          type="button"
          className={
            !canSign && signReason
              ? `${styles.btnGhost} ${styles.withTooltip}`
              : styles.btnGhost
          }
          disabled={!canSign}
          onClick={onSignDownload}
          data-tooltip={!canSign && signReason ? signReason : undefined}
          aria-label={!canSign ? signReason : undefined}
          title={t(locale, "topbar.signVisualTooltip")}
        >
          <span>{t(locale, "topbar.signVisual")}</span>
          {signableCount > 0 && (
            <span className={styles.btnBadgeGhost}>{signableCount}</span>
          )}
        </button>
        <button
          type="button"
          className={
            !canAutofirma && autofirmaReason
              ? `${styles.btnAutofirma} ${styles.withTooltip}`
              : styles.btnAutofirma
          }
          disabled={!canAutofirma}
          onClick={onAutofirmaSign}
          data-tooltip={
            !canAutofirma && autofirmaReason ? autofirmaReason : undefined
          }
          aria-label={
            !canAutofirma
              ? autofirmaReason
              : `${t(locale, "topbar.autofirmaPrefix")} Autofirma`
          }
          title={t(locale, "topbar.autofirmaTooltip")}
        >
          <span>{t(locale, "topbar.autofirmaPrefix")}</span>
          <img
            src="/AutofirmawebRed.png"
            alt="Autofirma"
            className={styles.autofirmaLogo}
            draggable={false}
          />
        </button>
        <button
          type="button"
          className={[styles.iconToggle, !rightCollapsed && styles.iconToggleActive]
            .filter(Boolean)
            .join(" ")}
          onClick={onToggleRight}
          aria-label={
            locale === "es"
              ? rightCollapsed
                ? "Mostrar panel de firma"
                : "Ocultar panel de firma"
              : rightCollapsed
                ? "Show signature panel"
                : "Hide signature panel"
          }
          aria-pressed={!rightCollapsed}
          title={locale === "es" ? "Panel de firma" : "Signature panel"}
        >
          <IconPanelRight />
        </button>
        <button
          type="button"
          className={styles.iconToggle}
          onClick={onOpenHelp}
          aria-label={locale === "es" ? "Ayuda" : "Help"}
          title={
            locale === "es"
              ? "Atajos de teclado (?)"
              : "Keyboard shortcuts (?)"
          }
        >
          <IconHelp />
        </button>
      </div>
    </header>
  );
}
