import type { AnchorPlacement, CustomKeyword, Signature } from "./types";

/** Forma legacy en localStorage anterior al modelo base+text. La conservamos
 *  aquí únicamente para migrar al cargar — nunca se escribe. */
interface LegacySignature {
  id: string;
  name: string;
  source: { kind: "upload" | "drawn"; dataUrl: string };
  aspectRatio: number;
  createdAt: number;
}

function migrateSignature(raw: unknown): Signature | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Partial<Signature> & Partial<LegacySignature>;
  if (typeof r.id !== "string" || typeof r.name !== "string") return null;
  if (typeof r.createdAt !== "number") return null;
  // Forma nueva: ya tiene base + preview, devolver tal cual con saneo.
  if (r.base && r.preview) {
    // Capa de texto: rellenar campos opcionales que se hayan añadido
    // después (e.g. `position`) — firmas guardadas antes del cambio
    // simplemente no lo tienen y caen al default.
    const text = r.text
      ? {
          ...r.text,
          position: r.text.position ?? "below"
        }
      : null;
    return {
      id: r.id,
      name: r.name,
      base: r.base,
      text,
      preview: r.preview,
      createdAt: r.createdAt
    };
  }
  // Forma legacy: { source: { kind, dataUrl }, aspectRatio }.
  const src = r.source;
  if (
    !src ||
    typeof src !== "object" ||
    typeof (src as { dataUrl?: unknown }).dataUrl !== "string"
  ) {
    return null;
  }
  const dataUrl = (src as { dataUrl: string }).dataUrl;
  const kind = (src as { kind?: unknown }).kind;
  const origin: "drawn" | "upload" = kind === "drawn" ? "drawn" : "upload";
  const ar = typeof r.aspectRatio === "number" ? r.aspectRatio : 0.4;
  return {
    id: r.id,
    name: r.name,
    base: { kind: "image", dataUrl, aspectRatio: ar, origin },
    text: null,
    preview: { dataUrl, aspectRatio: ar },
    createdAt: r.createdAt
  };
}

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
    const out: Signature[] = [];
    for (const item of parsed) {
      const m = migrateSignature(item);
      if (m) out.push(m);
    }
    return out;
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

