import { useState } from "react";
import styles from "./Pagination.module.css";
import { IconChevronLeft, IconChevronRight } from "./icons";
import type { Locale } from "./lib/types";
import { t } from "./lib/i18n";

interface Props {
  locale: Locale;
  page: number;
  totalPages: number;
  onChange: (page: number) => void;
  signablePages?: number[];
}

export default function Pagination({
  locale,
  page,
  totalPages,
  onChange,
  signablePages
}: Props) {
  const [draft, setDraft] = useState<string | null>(null);

  const showInput = totalPages > 1;
  const outOfRule =
    signablePages !== undefined && !signablePages.includes(page);
  return (
    <div className={styles.bar} data-out-of-rule={outOfRule || undefined}>
      <button
        type="button"
        className={styles.iconBtn}
        aria-label={t(locale, "pagination.prev")}
        disabled={page <= 1}
        onClick={() => onChange(page - 1)}
      >
        <IconChevronLeft />
      </button>
      <span className={styles.label}>
        {showInput ? (
          <>
            <input
              type="text"
              inputMode="numeric"
              className={styles.pageInput}
              aria-label={t(locale, "pagination.goTo")}
              value={draft ?? String(page)}
              onChange={(e) => {
                const v = e.target.value.replace(/\D/g, "");
                setDraft(v);
              }}
              onFocus={(e) => {
                setDraft(String(page));
                e.target.select();
              }}
              onBlur={() => {
                if (draft) {
                  const n = parseInt(draft, 10);
                  if (!isNaN(n)) onChange(Math.max(1, Math.min(totalPages, n)));
                }
                setDraft(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  (e.target as HTMLInputElement).blur();
                }
              }}
            />
            <span> {t(locale, "pagination.of")} {totalPages}</span>
          </>
        ) : (
          <span>
            {t(locale, "pagination.page")} {page} {t(locale, "pagination.of")} {totalPages}
          </span>
        )}
      </span>
      <button
        type="button"
        className={styles.iconBtn}
        aria-label={t(locale, "pagination.next")}
        disabled={page >= totalPages}
        onClick={() => onChange(page + 1)}
      >
        <IconChevronRight />
      </button>
    </div>
  );
}
