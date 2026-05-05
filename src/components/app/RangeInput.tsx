import { useId } from "react";
import styles from "./SignaturePanel.module.css";
import { parseCustomRange } from "./lib/pageRanges";

interface Props {
  value: string;
  totalPages: number;
  placeholder: string;
  errorLabel: string;
  onChange: (value: string) => void;
}

export default function RangeInput({
  value,
  totalPages,
  placeholder,
  errorLabel,
  onChange
}: Props) {
  const result = parseCustomRange(value, totalPages);
  const hasError =
    value.trim().length > 0 &&
    result.error !== null &&
    result.error !== "empty" &&
    result.error !== "partial";
  const errorId = useId();

  return (
    <div className={styles.rangeWrap}>
      <input
        type="text"
        className={[styles.rangeInput, hasError && styles.rangeInputError]
          .filter(Boolean)
          .join(" ")}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        aria-invalid={hasError}
        aria-describedby={hasError ? errorId : undefined}
      />
      {hasError && (
        <p id={errorId} role="alert" className={styles.rangeError}>
          {errorLabel}
        </p>
      )}
    </div>
  );
}
