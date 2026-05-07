export type Locale = "es" | "en";

/** Capa visual de imagen: trazo dibujado, imagen subida, o ninguna (firma
 * sólo de texto). El campo `origin` se conserva para mostrar el origen en
 * la lista de firmas guardadas; al firmar es indistinto. */
export type SignatureBase =
  | {
      kind: "image";
      dataUrl: string;
      aspectRatio: number;
      origin: "drawn" | "upload";
    }
  | { kind: "none" };

/** Capa de texto opcional. Se renderiza debajo de la imagen base (o sola
 * si la base es "none"). Cualquier campo vacío se omite del render. La
 * fecha — cuando `showDate` está activo — se inyecta en el momento de
 * firmar, no se congela al crear la firma. */
export interface SignatureTextLayer {
  prefixFdo: boolean;
  name: string;
  dni: string;
  role: string;
  city: string;
  freeText: string;
  showDate: boolean;
  align: "left" | "center" | "right";
  fontSize: "small" | "medium" | "large";
  /** Posición del bloque de texto respecto a la imagen base. Sólo
   *  relevante cuando ambas capas existen. "below" reproduce el formato
   *  típico tipo "scribble + Fdo. nombre"; "right" cubre cartas
   *  administrativas; "above" e "left" son menos comunes pero útiles. */
  position: "below" | "above" | "right" | "left";
}

export interface Signature {
  id: string;
  name: string;
  base: SignatureBase;
  text: SignatureTextLayer | null;
  /** Pre-renderizada al guardar (sin fecha dinámica). Se usa para
   * thumbnails en la lista y para la vista del viewer. El render real
   * al firmar se vuelve a hacer con la fecha del momento si la firma
   * tiene `text.showDate`. */
  preview: { dataUrl: string; aspectRatio: number };
  createdAt: number;
}

export type PageRule =
  | { kind: "first" }
  | { kind: "last" }
  | { kind: "all" }
  | { kind: "odd" }
  | { kind: "even" }
  | { kind: "custom"; expression: string };

export interface PdfConfig {
  signatureId: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  opacity: number;
  pageRule: PageRule;
  configured: boolean;
  /** Global anchor rule: signer + viewer re-locate the signature on every
   * targeted page by searching for `text`. Per-page exceptions live in
   * `pageOverrides`. When the anchor is active and the text is NOT found on
   * a page, that page is silently skipped (no signature drawn) — matches
   * how DocuSign / Adobe Sign behave with `anchorIgnoreIfNotPresent`. */
  anchor: { text: string; placement: AnchorPlacement } | null;
  /** Per-page exceptions to the global rule. A "manual" override pins a fixed
   * position/size/rotation on that page only; "skip" excludes the page from
   * signing even if the page rule includes it. Manipulating the signature
   * (drag/resize/rotate/arrows) on a page while an anchor is active writes
   * here instead of clearing the anchor — so other pages keep following the
   * rule. */
  pageOverrides: Record<number, PageOverride>;
}

export type PageOverride =
  | {
      kind: "manual";
      x: number;
      y: number;
      /** Optional: when omitted, fall back to cfg.width/height/rotation. */
      width?: number;
      height?: number;
      rotation?: number;
    }
  | { kind: "skip" };

export interface PdfDocEntry {
  id: string;
  fileName: string;
  fileSize: number;
  arrayBuffer: ArrayBuffer;
  pageCount: number;
  firstPageWidth: number;
  firstPageHeight: number;
  config: PdfConfig;
  encrypted: boolean;
  mixedOrientations: boolean;
  hasRotatedPages: boolean;
  /** True when the PDF already contains a digital signature (PAdES). Re-saving
   * with pdf-lib will invalidate that signature, so we warn the user. */
  alreadySigned: boolean;
}

export interface AppState {
  pdfs: PdfDocEntry[];
  activePdfId: string | null;
  signatures: Signature[];
  activeSignatureId: string | null;
  locale: Locale;
}

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastMessage {
  id: string;
  kind: "success" | "error" | "info";
  text: string;
  /** Optional action button rendered next to the close control. Takes
   * priority over auto-dismiss: toasts with an action stay visible 6s
   * (vs the 4s default) so the user has time to react. */
  action?: ToastAction;
}

export type AnchorPlacement = "below" | "above" | "right";

export interface CustomKeyword {
  text: string;
  placement: AnchorPlacement;
}
