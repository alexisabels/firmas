import type { AnchorPlacement, CustomKeyword, Signature } from "./types";

const KEY_SIGNATURES = "fdo:v1:signatures";
const KEY_ACTIVE = "fdo:v1:activeSignatureId";
const KEY_CUSTOM_KEYWORDS = "fdo:v1:customKeywords";

export class QuotaError extends Error {
  constructor() {
    super("QuotaExceeded");
    this.name = "QuotaError";
  }
}

function isQuotaError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === "QuotaExceededError" ||
    err.name === "NS_ERROR_DOM_QUOTA_REACHED"
  );
}

export function isStorageAvailable(): boolean {
  try {
    if (typeof window === "undefined") return false;
    const ls = window.localStorage;
    const probe = "__fdo_probe__";
    ls.setItem(probe, "1");
    ls.removeItem(probe);
    return true;
  } catch {
    return false;
  }
}

function safeWindow(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function getSignatures(): Signature[] {
  const ls = safeWindow();
  if (!ls) return [];
  try {
    const raw = ls.getItem(KEY_SIGNATURES);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (s: unknown): s is Signature =>
        !!s &&
        typeof (s as Signature).id === "string" &&
        typeof (s as Signature).name === "string" &&
        !!(s as Signature).source
    );
  } catch {
    return [];
  }
}

export function saveSignatures(list: Signature[]): void {
  const ls = safeWindow();
  if (!ls) return;
  try {
    ls.setItem(KEY_SIGNATURES, JSON.stringify(list));
  } catch (err) {
    if (isQuotaError(err)) throw new QuotaError();
    throw err;
  }
}

export function getActiveSignatureId(): string | null {
  const ls = safeWindow();
  if (!ls) return null;
  try {
    return ls.getItem(KEY_ACTIVE);
  } catch {
    return null;
  }
}

export function setActiveSignatureId(id: string | null): void {
  const ls = safeWindow();
  if (!ls) return;
  try {
    if (id === null) ls.removeItem(KEY_ACTIVE);
    else ls.setItem(KEY_ACTIVE, id);
  } catch (err) {
    if (isQuotaError(err)) throw new QuotaError();
  }
}

function isPlacement(v: unknown): v is AnchorPlacement {
  return v === "below" || v === "above" || v === "right";
}

export function getCustomKeywords(): CustomKeyword[] {
  const ls = safeWindow();
  if (!ls) return [];
  try {
    const raw = ls.getItem(KEY_CUSTOM_KEYWORDS);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    // Migrate the old string[] format on the fly: existing entries default
    // to placement "below".
    return parsed
      .map((item: unknown): CustomKeyword | null => {
        if (typeof item === "string") {
          const text = item.trim();
          return text ? { text, placement: "below" } : null;
        }
        if (item && typeof item === "object") {
          const o = item as { text?: unknown; placement?: unknown };
          if (typeof o.text !== "string") return null;
          const text = o.text.trim();
          if (!text) return null;
          const placement = isPlacement(o.placement) ? o.placement : "below";
          return { text, placement };
        }
        return null;
      })
      .filter((k): k is CustomKeyword => k !== null);
  } catch {
    return [];
  }
}

export function saveCustomKeywords(list: CustomKeyword[]): void {
  const ls = safeWindow();
  if (!ls) return;
  try {
    ls.setItem(KEY_CUSTOM_KEYWORDS, JSON.stringify(list));
  } catch (err) {
    if (isQuotaError(err)) throw new QuotaError();
  }
}

