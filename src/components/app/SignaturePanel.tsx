import { useId, useMemo, useRef, useState } from "react";
import styles from "./SignaturePanel.module.css";
import RangeInput from "./RangeInput";
import type {
  AnchorPlacement,
  CustomKeyword,
  Locale,
  PageRule,
  PdfDocEntry,
  Signature
} from "./lib/types";
import { t } from "./lib/i18n";
import { pagesForRule } from "./lib/pageRanges";
import type { EffectiveState } from "./lib/placement";

interface Props {
  locale: Locale;
  pdf: PdfDocEntry | null;
  signature: Signature | null;
  /** Page shown in the viewer and the signature's effective state on it
   * (null when that page isn't signed). The position fields show and edit
   * THIS — what the user sees — rather than the hidden fallback coords. */
  page: number;
  effective: EffectiveState | null;
  onPlacementChange: (
    patch: { x?: number; y?: number; width?: number; height?: number; rotation?: number },
    options: { historyDebounce?: boolean; flushHistory?: boolean }
  ) => void;
  onResetPage: () => void;
  customKeywords: CustomKeyword[];
  onCustomKeywordsChange: (next: CustomKeyword[]) => void;
  onConfigChange: (
    next: Partial<PdfDocEntry["config"]>,
    options: { historyDebounce?: boolean; flushHistory?: boolean }
  ) => void;
  onClearAllPageOverrides: () => void;
  onOpenManager: () => void;
}

export default function SignaturePanel({
  locale,
  pdf,
  signature,
  page,
  effective,
  onPlacementChange,
  onResetPage,
  customKeywords,
  onCustomKeywordsChange,
  onConfigChange,
  onClearAllPageOverrides,
  onOpenManager
}: Props) {
  const cfg = pdf?.config ?? null;
  const placed = effective && effective.kind !== "skip" ? effective : null;
  // Values on screen: the signature as it sits on the current page, or the
  // document-wide defaults when this page isn't signed.
  const pos = cfg
    ? {
        x: placed?.x ?? cfg.x,
        y: placed?.y ?? cfg.y,
        width: placed?.width ?? cfg.width,
        rotation: placed?.rotation ?? cfg.rotation,
        pageWidth: placed?.pageWidth ?? pdf?.firstPageWidth ?? 595,
        pageHeight: placed?.pageHeight ?? pdf?.firstPageHeight ?? 842
      }
    : null;
  const commit = () => onConfigChange({}, { flushHistory: true });
  const overrideCount = useMemo(() => {
    if (!cfg) return 0;
    return Object.keys(cfg.pageOverrides ?? {}).length;
  }, [cfg?.pageOverrides]);

  const willSignText = useMemo(() => {
    if (!pdf || !cfg) return null;
    const pages = pagesForRule(cfg.pageRule, pdf.pageCount);
    const n = pages.length;
    if (n === 0) return t(locale, "panel.willSignNone");
    if (n === 1) return t(locale, "panel.willSignOne", { total: pdf.pageCount });
    return t(locale, "panel.willSign", { n, total: pdf.pageCount });
  }, [pdf, cfg, locale]);

  // (Anchor detection now lives in PdfViewer as inline highlights.)

  return (
    <aside className={styles.panel}>
      <Block>
        <h3 className={styles.blockTitle}>{t(locale, "panel.activeSignature")}</h3>
        {signature ? (
          <div className={styles.activeSig}>
            <div className={styles.sigPreview}>
              <img src={signature.preview.dataUrl} alt="" />
            </div>
            <div className={styles.activeSigMeta}>
              <span className={styles.activeSigName} title={signature.name}>
                {signature.name}
              </span>
              <button
                type="button"
                className={styles.linkBtn}
                onClick={onOpenManager}
              >
                {t(locale, "panel.changeSignature")}
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            className={styles.fullBtn}
            onClick={onOpenManager}
          >
            {t(locale, "panel.selectSignature")}
          </button>
        )}
      </Block>

      <Block>
        <h3 className={styles.blockTitle}>{t(locale, "panel.position")}</h3>
        {!pdf || !cfg || !pos ? (
          <p className={styles.placeholder}>—</p>
        ) : (
          <>
            {placed?.kind === "manual" && (
              <p className={styles.pageScope}>
                <span>{t(locale, "panel.pageScope", { n: page })}</span>
                <button type="button" className={styles.linkBtn} onClick={onResetPage}>
                  {t(locale, "viewer.statusReset")}
                </button>
              </p>
            )}
            <Field
              label={t(locale, "panel.x")}
              suffix="pt"
              min={0}
              max={Math.round(pos.pageWidth)}
              step={1}
              value={pos.x}
              onChange={(v) => onPlacementChange({ x: v }, { historyDebounce: true })}
              onCommit={commit}
            />
            <Field
              label={t(locale, "panel.y")}
              suffix="pt"
              min={0}
              max={Math.round(pos.pageHeight)}
              step={1}
              value={pos.y}
              onChange={(v) => onPlacementChange({ y: v }, { historyDebounce: true })}
              onCommit={commit}
            />
            <Field
              label={t(locale, "panel.width")}
              suffix="pt"
              min={20}
              max={Math.round(pos.pageWidth)}
              step={1}
              value={pos.width}
              onChange={(v) => {
                const ar = signature?.preview.aspectRatio ?? cfg.height / cfg.width;
                onPlacementChange(
                  { width: v, height: v * ar },
                  { historyDebounce: true }
                );
              }}
              onCommit={commit}
            />
            <Field
              label={t(locale, "panel.rotation")}
              suffix="°"
              min={-180}
              max={180}
              step={1}
              value={pos.rotation}
              onChange={(v) =>
                onPlacementChange({ rotation: v }, { historyDebounce: true })
              }
              onCommit={commit}
            />
            <Field
              label={t(locale, "panel.opacity")}
              suffix=""
              min={0.1}
              max={1}
              step={0.05}
              value={cfg.opacity}
              valueFormatter={(v) => v.toFixed(2)}
              onChange={(v) =>
                onConfigChange({ opacity: v }, { historyDebounce: true })
              }
              onCommit={() => onConfigChange({}, { flushHistory: true })}
            />
          </>
        )}
      </Block>

      <Block>
        <h3 className={styles.blockTitle}>{t(locale, "panel.pages")}</h3>
        {!pdf || !cfg ? (
          <p className={styles.placeholder}>—</p>
        ) : (
          <>
            <RuleRadios
              locale={locale}
              rule={cfg.pageRule}
              onChange={(rule) =>
                onConfigChange({ pageRule: rule }, { flushHistory: true })
              }
            />
            {cfg.pageRule.kind === "custom" && (
              <RangeInput
                value={cfg.pageRule.expression}
                totalPages={pdf.pageCount}
                placeholder={t(locale, "panel.rangePlaceholder")}
                errorLabel={t(locale, "panel.rangeError")}
                onChange={(value) =>
                  onConfigChange(
                    { pageRule: { kind: "custom", expression: value } },
                    { historyDebounce: true }
                  )
                }
              />
            )}
            {willSignText && <p className={styles.willSign}>{willSignText}</p>}
          </>
        )}
      </Block>

      {cfg && (cfg.anchor || overrideCount > 0) && (
        <Block>
          <h3 className={styles.blockTitle}>
            {t(locale, "panel.anchorSection")}
          </h3>
          {cfg.anchor && (
            <>
              <div className={styles.anchorStatusRow}>
                <span className={styles.anchorStatusText}>
                  {t(locale, "panel.anchorTextLabel")}{" "}
                  <strong className={styles.anchorStatusKw}>
                    "{cfg.anchor.text}"
                  </strong>
                </span>
                <button
                  type="button"
                  className={styles.linkBtn}
                  onClick={() =>
                    onConfigChange({ anchor: null }, { flushHistory: true })
                  }
                >
                  {t(locale, "panel.anchorRemove")}
                </button>
              </div>
              <div className={styles.anchorStatusRow}>
                <span className={styles.anchorStatusText}>
                  {locale === "es"
                    ? "Posición respecto al texto"
                    : "Position relative to text"}
                </span>
                <PlacementPicker
                  value={cfg.anchor.placement}
                  onChange={(placement) =>
                    onConfigChange(
                      {
                        anchor: cfg.anchor
                          ? { text: cfg.anchor.text, placement }
                          : null
                      },
                      { flushHistory: true }
                    )
                  }
                  locale={locale}
                />
              </div>
            </>
          )}
          {overrideCount > 0 && (
            <div className={styles.anchorStatusRow}>
              <span className={styles.anchorStatusText}>
                {overrideCount === 1
                  ? t(locale, "panel.overridesCountOne")
                  : t(locale, "panel.overridesCountMany", {
                      n: overrideCount
                    })}
              </span>
              <button
                type="button"
                className={styles.linkBtn}
                onClick={onClearAllPageOverrides}
              >
                {t(locale, "panel.overridesReset")}
              </button>
            </div>
          )}
        </Block>
      )}

      <Block>
        <h3 className={styles.blockTitle}>
          {t(locale, "panel.customKeywordsTitle")}
        </h3>
        <CustomKeywordsBlock
          locale={locale}
          keywords={customKeywords}
          onChange={onCustomKeywordsChange}
        />
      </Block>

      <Block>
        <p className={styles.shortcuts}>{t(locale, "panel.shortcuts")}</p>
      </Block>
    </aside>
  );
}

function Block({ children }: { children: React.ReactNode }) {
  return <section className={styles.block}>{children}</section>;
}

interface FieldProps {
  label: string;
  suffix?: string;
  min: number;
  max: number;
  step: number;
  value: number;
  valueFormatter?: (v: number) => string;
  onChange: (v: number) => void;
  onCommit: () => void;
}

function Field({
  label,
  suffix,
  min,
  max,
  step,
  value,
  valueFormatter,
  onChange,
  onCommit
}: FieldProps) {
  const id = useId();
  const display = valueFormatter ? valueFormatter(value) : Math.round(value).toString();
  // While the number box has focus the user's raw text is kept as typed, so
  // "150" can be entered digit by digit without "1" being clamped to the
  // minimum first. Valid in-range values apply live; the rest on blur.
  const [draft, setDraft] = useState<string | null>(null);
  const clampValue = (v: number) => Math.max(min, Math.min(max, v));
  return (
    <div className={styles.field}>
      <label className={styles.fieldLabel} htmlFor={id}>
        {label}
      </label>
      <input
        type="range"
        className={styles.range}
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={clampValue(value)}
        onChange={(e) => onChange(parseFloat(e.target.value))}
        onPointerUp={onCommit}
        onKeyUp={onCommit}
        onBlur={onCommit}
      />
      <span className={styles.fieldValue}>
        <input
          id={id}
          type="number"
          className={styles.numInput}
          min={min}
          max={max}
          step={step}
          value={draft ?? display}
          onFocus={(e) => {
            setDraft(display);
            e.target.select();
          }}
          onChange={(e) => {
            setDraft(e.target.value);
            const v = parseFloat(e.target.value);
            if (!isNaN(v) && v >= min && v <= max) onChange(v);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
          onBlur={() => {
            if (draft !== null) {
              const v = parseFloat(draft);
              if (!isNaN(v) && clampValue(v) !== v) onChange(clampValue(v));
            }
            setDraft(null);
            onCommit();
          }}
        />
        {suffix && <span className={styles.suffix}>{suffix}</span>}
      </span>
    </div>
  );
}

function RuleRadios({
  locale,
  rule,
  onChange
}: {
  locale: Locale;
  rule: PageRule;
  onChange: (next: PageRule) => void;
}) {
  const opts: Array<{ kind: PageRule["kind"]; label: string }> = [
    { kind: "first", label: t(locale, "panel.rule.first") },
    { kind: "last", label: t(locale, "panel.rule.last") },
    { kind: "all", label: t(locale, "panel.rule.all") },
    { kind: "odd", label: t(locale, "panel.rule.odd") },
    { kind: "even", label: t(locale, "panel.rule.even") },
    { kind: "custom", label: t(locale, "panel.rule.custom") }
  ];
  return (
    <div className={styles.radioGroup} role="radiogroup">
      {opts.map((o) => (
        <label key={o.kind} className={styles.radioRow}>
          <input
            type="radio"
            name="page-rule"
            checked={rule.kind === o.kind}
            onChange={() => {
              if (o.kind === "custom") {
                onChange({
                  kind: "custom",
                  expression:
                    rule.kind === "custom" ? rule.expression : ""
                });
              } else {
                onChange({ kind: o.kind } as PageRule);
              }
            }}
          />
          <span>{o.label}</span>
        </label>
      ))}
    </div>
  );
}

function CustomKeywordsBlock({
  locale,
  keywords,
  onChange
}: {
  locale: Locale;
  keywords: CustomKeyword[];
  onChange: (next: CustomKeyword[]) => void;
}) {
  const [draft, setDraft] = useState("");
  const [draftPlacement, setDraftPlacement] =
    useState<AnchorPlacement>("below");
  const inputRef = useRef<HTMLInputElement>(null);

  function add() {
    const value = draft.trim();
    if (!value) return;
    if (
      keywords.some((k) => k.text.toLowerCase() === value.toLowerCase())
    ) {
      setDraft("");
      return;
    }
    onChange([...keywords, { text: value, placement: draftPlacement }]);
    setDraft("");
    // Drop focus from the input so arrow keys nudge the signature instead of
    // being swallowed by the now-empty text field.
    inputRef.current?.blur();
  }

  function remove(text: string) {
    onChange(keywords.filter((k) => k.text !== text));
  }

  function setPlacement(text: string, placement: AnchorPlacement) {
    onChange(
      keywords.map((k) => (k.text === text ? { ...k, placement } : k))
    );
  }

  return (
    <>
      <p className={styles.anchorHint}>
        {t(locale, "panel.customKeywordsHint")}
      </p>
      {keywords.length > 0 && (
        <ul className={styles.kwList}>
          {keywords.map((kw) => (
            <li key={kw.text} className={styles.kwItem}>
              <span className={styles.kwText} title={kw.text}>
                {kw.text}
              </span>
              <PlacementPicker
                value={kw.placement}
                onChange={(p) => setPlacement(kw.text, p)}
                locale={locale}
              />
              <button
                type="button"
                className={styles.kwRemove}
                aria-label={t(locale, "panel.customKeywordsRemove")}
                title={t(locale, "panel.customKeywordsRemove")}
                onClick={() => remove(kw.text)}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className={styles.kwAddRow}>
        <input
          ref={inputRef}
          type="text"
          className={styles.kwInput}
          value={draft}
          placeholder={t(locale, "panel.customKeywordsPlaceholder")}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
        />
        <button
          type="button"
          className={styles.kwAddBtn}
          onClick={add}
          disabled={!draft.trim()}
        >
          {t(locale, "panel.customKeywordsAdd")}
        </button>
      </div>
      <div className={styles.kwAddRowSecondary}>
        <span className={styles.kwAddRowLabel}>
          {t(locale, "panel.customKeywordsNewPlacement")}
        </span>
        <PlacementPicker
          value={draftPlacement}
          onChange={setDraftPlacement}
          locale={locale}
        />
      </div>
    </>
  );
}

function PlacementPicker({
  value,
  onChange,
  locale
}: {
  value: AnchorPlacement;
  onChange: (next: AnchorPlacement) => void;
  locale: Locale;
}) {
  const opts: Array<{ kind: AnchorPlacement; label: string; aria: string }> = [
    {
      kind: "above",
      label: "↑",
      aria: t(locale, "panel.anchorAbove")
    },
    {
      kind: "below",
      label: "↓",
      aria: t(locale, "panel.anchorBelow")
    },
    {
      kind: "right",
      label: "→",
      aria: t(locale, "panel.anchorRight")
    }
  ];
  return (
    <div
      className={styles.placementPicker}
      role="radiogroup"
      aria-label={t(locale, "panel.customKeywordsPlacementLabel")}
    >
      {opts.map((o) => (
        <button
          key={o.kind}
          type="button"
          role="radio"
          aria-checked={value === o.kind}
          aria-label={o.aria}
          title={o.aria}
          className={
            value === o.kind
              ? `${styles.placementBtn} ${styles.placementBtnActive}`
              : styles.placementBtn
          }
          onClick={() => onChange(o.kind)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
