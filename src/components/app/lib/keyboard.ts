const TEXT_INPUT_TYPES = new Set([
  "text",
  "search",
  "url",
  "tel",
  "email",
  "password",
  "number",
  "date",
  "time",
  "datetime-local",
  "month",
  "week"
]);

/** True when the element takes typed text, so every key belongs to it. */
export function isTextEntry(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  if (el instanceof HTMLTextAreaElement) return true;
  if (el instanceof HTMLInputElement) return TEXT_INPUT_TYPES.has(el.type);
  return false;
}

/**
 * True when the element is a control that gives plain keys (arrows, Home/End,
 * letters, Delete) a meaning of its own: sliders, radios, selects, text
 * fields… Global single-key shortcuts must stand down; Ctrl/⌘ combinations
 * only need to stand down for `isTextEntry`.
 */
export function ownsPlainKeys(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (isTextEntry(el)) return true;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "SELECT";
}

export function isMac(): boolean {
  return (
    typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.userAgent || "")
  );
}
