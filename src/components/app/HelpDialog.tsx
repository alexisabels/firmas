import { useEffect, useRef } from "react";
import styles from "./HelpDialog.module.css";
import { IconClose } from "./icons";
import type { Locale } from "./lib/types";
import { useFocusTrap } from "./lib/useFocusTrap";

interface Props {
  open: boolean;
  locale: Locale;
  onClose: () => void;
}

interface Group {
  title: string;
  items: Array<{ keys: string[]; label: string }>;
}

export default function HelpDialog({ open, locale, onClose }: Props) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(dialogRef, open);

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

  const isMac =
    typeof navigator !== "undefined" &&
    /Mac/i.test(navigator.userAgent || "");
  const cmd = isMac ? "⌘" : "Ctrl";

  const groups: Group[] = locale === "es"
    ? [
        {
          title: "Vista y zoom",
          items: [
            { keys: [`${cmd} 0`], label: "Ajustar a la página" },
            { keys: [`${cmd} 1`], label: "Tamaño real (100%)" },
            { keys: [`${cmd} 2`], label: "Ajustar al ancho" },
            { keys: [`${cmd} +`, `${cmd} =`], label: "Aumentar zoom" },
            { keys: [`${cmd} −`], label: "Reducir zoom" },
            { keys: ["Doble click"], label: "Restablecer vista" }
          ]
        },
        {
          title: "Páginas y PDFs",
          items: [
            { keys: ["Page Up", "Page Down"], label: "Página anterior / siguiente" },
            { keys: ["←", "→"], label: "Anterior / siguiente (sin firma activa)" },
            { keys: ["Alt", "+", "↑↓"], label: "PDF anterior / siguiente en la lista" }
          ]
        },
        {
          title: "Firma",
          items: [
            { keys: ["←", "→", "↑", "↓"], label: "Mover 1 pt" },
            { keys: ["Shift", "+", "↑↓←→"], label: "Mover 10 pt" },
            { keys: ["R"], label: "Rotar 90° (Shift+R: antihorario)" },
            { keys: ["Shift", "+", "arrastrar"], label: "Mover sin imán" },
            { keys: ["⌫", "Supr"], label: "Deseleccionar firma" }
          ]
        },
        {
          title: "Acciones",
          items: [
            { keys: [`${cmd} Z`], label: "Deshacer" },
            { keys: [`${cmd} ⇧ Z`], label: "Rehacer" },
            { keys: [`${cmd} A`], label: "Aplicar a todos los PDFs" },
            { keys: [`${cmd} ⏎`], label: "Firmar y descargar" },
            { keys: ["?"], label: "Mostrar este menú" }
          ]
        }
      ]
    : [
        {
          title: "View and zoom",
          items: [
            { keys: [`${cmd} 0`], label: "Fit page" },
            { keys: [`${cmd} 1`], label: "Actual size (100%)" },
            { keys: [`${cmd} 2`], label: "Fit width" },
            { keys: [`${cmd} +`, `${cmd} =`], label: "Zoom in" },
            { keys: [`${cmd} −`], label: "Zoom out" },
            { keys: ["Double-click"], label: "Reset view" }
          ]
        },
        {
          title: "Pages and PDFs",
          items: [
            { keys: ["Page Up", "Page Down"], label: "Previous / next page" },
            { keys: ["←", "→"], label: "Previous / next (when signature not on page)" },
            { keys: ["Alt", "+", "↑↓"], label: "Previous / next PDF in the list" }
          ]
        },
        {
          title: "Signature",
          items: [
            { keys: ["←", "→", "↑", "↓"], label: "Move 1 pt" },
            { keys: ["Shift", "+", "↑↓←→"], label: "Move 10 pt" },
            { keys: ["R"], label: "Rotate 90° (Shift+R: counter-clockwise)" },
            { keys: ["Shift", "+", "drag"], label: "Drag without snap" },
            { keys: ["⌫", "Del"], label: "Deselect signature" }
          ]
        },
        {
          title: "Actions",
          items: [
            { keys: [`${cmd} Z`], label: "Undo" },
            { keys: [`${cmd} ⇧ Z`], label: "Redo" },
            { keys: [`${cmd} A`], label: "Apply to all PDFs" },
            { keys: [`${cmd} ⏎`], label: "Sign and download" },
            { keys: ["?"], label: "Show this menu" }
          ]
        }
      ];

  const title = locale === "es" ? "Atajos de teclado" : "Keyboard shortcuts";
  const closeLabel = locale === "es" ? "Cerrar" : "Close";

  return (
    <div className={styles.overlay} onMouseDown={onClose} role="presentation">
      <div
        ref={dialogRef}
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="help-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className={styles.header}>
          <h2 id="help-title" className={styles.title}>
            {title}
          </h2>
          <button
            type="button"
            className={styles.closeBtn}
            onClick={onClose}
            aria-label={closeLabel}
          >
            <IconClose />
          </button>
        </div>
        <div className={styles.body}>
          {groups.map((g) => (
            <section key={g.title} className={styles.group}>
              <h3 className={styles.groupTitle}>{g.title}</h3>
              <dl className={styles.list}>
                {g.items.map((it, i) => (
                  <div key={i} className={styles.row}>
                    <dt className={styles.keys}>
                      {it.keys.map((k, j) => (
                        <kbd key={j} className={styles.key}>
                          {k}
                        </kbd>
                      ))}
                    </dt>
                    <dd className={styles.label}>{it.label}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
