import { useEffect } from "react";
import styles from "./Toast.module.css";
import type { Locale, ToastMessage } from "./lib/types";
import { IconClose } from "./icons";

interface Props {
  toasts: ToastMessage[];
  locale?: Locale;
  onDismiss: (id: string) => void;
}

export default function ToastStack({ toasts, locale = "es", onDismiss }: Props) {
  return (
    <div className={styles.stack} role="region" aria-live="polite">
      {toasts.map((tt) => (
        <Toast
          key={tt.id}
          toast={tt}
          locale={locale}
          onDismiss={() => onDismiss(tt.id)}
        />
      ))}
    </div>
  );
}

function Toast({
  toast,
  locale,
  onDismiss
}: {
  toast: ToastMessage;
  locale: Locale;
  onDismiss: () => void;
}) {
  useEffect(() => {
    // Errors stick until the user dismisses them — auto-dismissing them
    // means a flash of red text the user couldn't read in time.
    if (toast.kind === "error") return;
    const ttl = toast.action ? 6000 : 4000;
    const id = setTimeout(onDismiss, ttl);
    return () => clearTimeout(id);
  }, [onDismiss, toast.action, toast.kind]);
  const cls = [
    styles.toast,
    toast.kind === "success" && styles.success,
    toast.kind === "error" && styles.error,
    toast.kind === "info" && styles.info
  ]
    .filter(Boolean)
    .join(" ");
  // Errors are urgent — assertive surfaces them immediately, polite waits
  // for screen-reader idle. Toast container is also live, but its outer
  // region uses polite for non-error stacking.
  const liveRole = toast.kind === "error" ? "alert" : "status";
  const closeLabel = locale === "es" ? "Cerrar aviso" : "Dismiss";
  return (
    <div className={cls} role={liveRole}>
      <span className={styles.text}>{toast.text}</span>
      {toast.action && (
        <button
          type="button"
          className={styles.actionBtn}
          onClick={() => {
            toast.action?.onClick();
            onDismiss();
          }}
        >
          {toast.action.label}
        </button>
      )}
      <button
        type="button"
        className={styles.closeBtn}
        onClick={onDismiss}
        aria-label={closeLabel}
      >
        <IconClose />
      </button>
    </div>
  );
}
