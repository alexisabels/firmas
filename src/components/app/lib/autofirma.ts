/**
 * Wrapper sobre el cliente oficial @firma (Autofirma) JavaScript.
 *
 * El fichero `public/autofirma/autoscript.js` se carga perezosamente al
 * pulsar "Firmar con Autofirma" — no aparece en el bundle inicial.
 *
 * Modo de comunicación: WebSocket local (Autofirma 1.6.5+). El cliente
 * lanza el protocolo `afirma://`, el navegador despierta a Autofirma, y
 * éste expone un servidor `wss://127.0.0.1:PORT` con cert firmado por la
 * CA local que instala el propio Autofirma. Sin servidor de storage
 * remoto.
 *
 * Pre-requisitos en el equipo del usuario (ver public/autofirma/README.md):
 *   1. Autofirma instalado, versión 1.6.5+
 *   2. Al menos un certificado digital válido en el almacén del sistema
 *   3. CSP de fdo permite connect-src a wss://127.0.0.1:* y https://127.0.0.1:*
 */
import type { Locale } from "./types";

/* ------------------------------------------------------------------ *
 * Tipado mínimo de la API expuesta por autoscript.js (window.AutoScript)
 * ------------------------------------------------------------------ */

type SuccessCallback = (
  signatureB64: string,
  certificateB64: string,
  extraData?: string
) => void;
type ErrorCallback = (errorType: string, errorMessage: string) => void;

interface AutoScriptApi {
  cargarAppAfirma: (clientAddress?: string | null, keystore?: string | null) => void;
  setForceWSMode: (force: boolean) => void;
  setStickySignatory: (sticky: boolean) => void;
  setLocale: (locale: string) => void;
  sign: (
    dataB64: string,
    algorithm: string,
    format: string,
    extraParams: string,
    success: SuccessCallback,
    error: ErrorCallback
  ) => void;
  KEYSTORE_WINDOWS: string;
  KEYSTORE_APPLE: string;
  KEYSTORE_MOZILLA: string;
}

declare global {
  interface Window {
    AutoScript?: AutoScriptApi;
  }
}

/* ------------------------------------------------------------------ *
 * Errores tipados
 * ------------------------------------------------------------------ */

export type AutofirmaErrorCode =
  | "NOT_INSTALLED"
  | "USER_CANCELLED"
  | "NO_CERT"
  | "BAD_FORMAT"
  | "LOAD_FAILED"
  | "TIMEOUT"
  | "UNKNOWN";

export class AutofirmaError extends Error {
  readonly code: AutofirmaErrorCode;
  /** Mensaje crudo recibido de Autofirma, útil para depurar. */
  readonly raw?: string;
  constructor(code: AutofirmaErrorCode, message: string, raw?: string) {
    super(message);
    this.name = "AutofirmaError";
    this.code = code;
    this.raw = raw;
  }
}

/* ------------------------------------------------------------------ *
 * Carga del script
 * ------------------------------------------------------------------ */

let scriptPromise: Promise<AutoScriptApi> | null = null;
let initialized = false;

const SCRIPT_URL = "/autofirma/autoscript.js";

function loadAutoScript(): Promise<AutoScriptApi> {
  if (window.AutoScript) return Promise.resolve(window.AutoScript);
  if (scriptPromise) return scriptPromise;
  scriptPromise = new Promise<AutoScriptApi>((resolve, reject) => {
    const tag = document.createElement("script");
    tag.src = SCRIPT_URL;
    tag.async = true;
    tag.onload = () => {
      // autoscript.js declara `var AutoScript = (...)()` a nivel de
      // script-tag, así que tras el load el global ya existe.
      if (window.AutoScript) resolve(window.AutoScript);
      else
        reject(
          new AutofirmaError(
            "LOAD_FAILED",
            "autoscript.js cargó pero no expone window.AutoScript"
          )
        );
    };
    tag.onerror = () => {
      // Reset para reintentos posteriores: si el siguiente intento sucede
      // (p. ej. tras desbloquear el adblocker) no queremos quedar pegados
      // con la promesa rechazada.
      scriptPromise = null;
      reject(
        new AutofirmaError(
          "LOAD_FAILED",
          "No se pudo cargar autoscript.js — comprueba public/autofirma/"
        )
      );
    };
    document.head.appendChild(tag);
  });
  return scriptPromise;
}

function detectKeystore(api: AutoScriptApi): string | null {
  if (typeof navigator === "undefined") return null;
  const ua = navigator.userAgent || "";
  if (/Mac/i.test(ua)) return api.KEYSTORE_APPLE;
  if (/Windows/i.test(ua)) return api.KEYSTORE_WINDOWS;
  // Linux / otros: Mozilla NSS suele estar disponible si Firefox/Thunderbird
  // están instalados. Sin almacén explícito autoscript usa el por defecto.
  return null;
}

async function ensureReady(locale: Locale): Promise<AutoScriptApi> {
  const api = await loadAutoScript();
  if (initialized) return api;
  // cargarAppAfirma firma la inicialización dentro de autoscript.js. Sin
  // clientAddress (primer arg null) usa window.location.origin como base
  // de servlets — pero como forzamos WS no se llega a contactar con esa URL.
  api.cargarAppAfirma(null, detectKeystore(api));
  // WS-only: evita el modo legacy con servlets HTTP/S a 127.0.0.1, que
  // requiere que el usuario acepte un cert auto-firmado en el navegador.
  api.setForceWSMode(true);
  // Mantener el certificado seleccionado entre llamadas dentro de la
  // misma sesión. Útil cuando el usuario firma varios PDFs seguidos.
  api.setStickySignatory(true);
  // Localiza los diálogos nativos de Autofirma cuando es posible.
  api.setLocale(locale === "es" ? "es_ES" : "en_US");
  initialized = true;
  return api;
}

/* ------------------------------------------------------------------ *
 * Conversión Uint8Array <-> base64 (chunked para no reventar la pila)
 * ------------------------------------------------------------------ */

const B64_CHUNK = 0x8000; // 32 KiB por chunk

function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += B64_CHUNK) {
    out += String.fromCharCode.apply(
      null,
      Array.from(bytes.subarray(i, i + B64_CHUNK))
    );
  }
  return btoa(out);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/* ------------------------------------------------------------------ *
 * Mapeo de errores
 * ------------------------------------------------------------------ */

function classifyError(errorType: string, errorMessage: string): AutofirmaError {
  const blob = `${errorType} ${errorMessage}`.toLowerCase();
  if (blob.includes("aocancelledoperation") || blob.includes("cancel")) {
    return new AutofirmaError("USER_CANCELLED", "Firma cancelada", errorMessage);
  }
  if (
    blob.includes("aocertificatesnotfound") ||
    blob.includes("certificadosnoencontrados") ||
    blob.includes("no se han encontrado certificados")
  ) {
    return new AutofirmaError(
      "NO_CERT",
      "No se ha encontrado ningún certificado digital válido",
      errorMessage
    );
  }
  if (
    blob.includes("aoformatfileexception") ||
    blob.includes("aoinvalidformat") ||
    blob.includes("formatonosoportado")
  ) {
    return new AutofirmaError(
      "BAD_FORMAT",
      "El PDF tiene un formato que Autofirma no acepta",
      errorMessage
    );
  }
  if (
    blob.includes("as420002") ||
    blob.includes("as620017") ||
    blob.includes("websocket") ||
    blob.includes("not running") ||
    blob.includes("no se puede conectar")
  ) {
    return new AutofirmaError(
      "NOT_INSTALLED",
      "No se ha podido contactar con Autofirma — comprueba que está instalado",
      errorMessage
    );
  }
  return new AutofirmaError(
    "UNKNOWN",
    errorMessage || "Error inesperado al firmar",
    errorMessage
  );
}

/* ------------------------------------------------------------------ *
 * API pública
 * ------------------------------------------------------------------ */

export interface PlacementOptions {
  /** Páginas donde colocar la firma visible. Formato `signaturePages` de
   *  Autofirma: número, "last", lista separada por comas, rangos `2-5`. */
  pages: string;
  /** Rectángulo de la apariencia visible, en puntos PDF (origen abajo-izda). */
  rect: {
    lowerLeftX: number;
    lowerLeftY: number;
    upperRightX: number;
    upperRightY: number;
  };
  /** PNG con la rúbrica visible (la imagen + texto que el usuario compuso).
   *  Acepta dataUrl (`data:image/png;base64,...`) o base64 puro. */
  rubricImage: string;
}

export interface SignOptions {
  /** Algoritmo de hash. Por defecto SHA512withRSA (recomendado >= 2024). */
  algorithm?: "SHA256withRSA" | "SHA384withRSA" | "SHA512withRSA";
  /** Razón legal de la firma, se incrusta en el campo PAdES. */
  reason?: string;
  /** Localidad declarada por el firmante. */
  city?: string;
  /** Datos de contacto del firmante (e-mail, etc). */
  contact?: string;
  /** Identificador del campo de firma a crear/usar en el PDF. */
  signatureField?: string;
  /** Posicionamiento visible de la firma PAdES en el PDF. Sin esto la
   *  firma queda invisible (sólo metadata cripto). */
  placement?: PlacementOptions;
  /** Tiempo máximo de espera para que Autofirma responda, ms. */
  timeoutMs?: number;
  /** Locale para los diálogos de Autofirma. */
  locale?: Locale;
}

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000; // 5 min: incluye introducir PIN del DNIe

function buildExtraParams(opts: SignOptions): string {
  const lines: string[] = [];
  // PAdES-BES detached: estándar legal para PDF en eIDAS.
  lines.push("signatureSubFilter=ETSI.CAdES.detached");
  if (opts.reason) lines.push(`signReason=${escapeProp(opts.reason)}`);
  if (opts.city) lines.push(`signatureProductionCity=${escapeProp(opts.city)}`);
  if (opts.contact) lines.push(`signatureContact=${escapeProp(opts.contact)}`);
  if (opts.signatureField)
    lines.push(`signatureField=${escapeProp(opts.signatureField)}`);
  if (opts.placement) {
    const p = opts.placement;
    lines.push(`signaturePages=${p.pages}`);
    lines.push(`signaturePositionOnPageLowerLeftX=${Math.round(p.rect.lowerLeftX)}`);
    lines.push(`signaturePositionOnPageLowerLeftY=${Math.round(p.rect.lowerLeftY)}`);
    lines.push(`signaturePositionOnPageUpperRightX=${Math.round(p.rect.upperRightX)}`);
    lines.push(`signaturePositionOnPageUpperRightY=${Math.round(p.rect.upperRightY)}`);
    // Autofirma acepta el dataUrl entero o sólo la parte base64 — quitamos
    // el prefijo `data:...;base64,` si viene incluido para evitar ambigüedad.
    const b64 = p.rubricImage.replace(/^data:image\/[^;]+;base64,/, "");
    lines.push(`signatureRubricImage=${b64}`);
  }
  return lines.join("\n");
}

// Formato "Java properties" — los \n y los = del valor sí necesitan escape.
function escapeProp(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/=/g, "\\=");
}

/**
 * Firma un PDF con Autofirma (PAdES-BES detached) y devuelve los bytes
 * firmados. La promesa rechaza con `AutofirmaError` (cuyo `.code` es uno
 * de los `AutofirmaErrorCode`) ante cualquier fallo conocido o desconocido.
 */
export async function signWithAutofirma(
  pdfBytes: Uint8Array,
  opts: SignOptions = {}
): Promise<Uint8Array> {
  const api = await ensureReady(opts.locale ?? "es");

  const algorithm = opts.algorithm ?? "SHA512withRSA";
  const extraParams = buildExtraParams(opts);
  const dataB64 = bytesToBase64(pdfBytes);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return new Promise<Uint8Array>((resolve, reject) => {
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(
        new AutofirmaError(
          "TIMEOUT",
          "Autofirma no respondió a tiempo. ¿Has llegado a firmar?"
        )
      );
    }, timeoutMs);

    const onSuccess: SuccessCallback = (signatureB64) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      try {
        resolve(base64ToBytes(signatureB64));
      } catch (err) {
        reject(
          new AutofirmaError(
            "UNKNOWN",
            "No se pudo decodificar el PDF firmado",
            String(err)
          )
        );
      }
    };

    const onError: ErrorCallback = (errorType, errorMessage) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      reject(classifyError(errorType || "", errorMessage || ""));
    };

    try {
      api.sign(dataB64, algorithm, "PAdES", extraParams, onSuccess, onError);
    } catch (err) {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      reject(
        new AutofirmaError(
          "UNKNOWN",
          "Fallo al invocar Autofirma",
          err instanceof Error ? err.message : String(err)
        )
      );
    }
  });
}

/**
 * Pre-carga autoscript.js sin firmar nada. Útil para activar la UI
 * únicamente cuando autoscript está accesible (404 en producción
 * = botón deshabilitado con mensaje claro).
 */
export async function precheckAutofirma(): Promise<void> {
  await loadAutoScript();
}
