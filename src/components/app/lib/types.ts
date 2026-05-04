export type Locale = "es" | "en";

export type SignatureSource =
  | { kind: "upload"; dataUrl: string }
  | { kind: "drawn"; dataUrl: string };

export interface Signature {
  id: string;
  name: string;
  source: SignatureSource;
  aspectRatio: number;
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
}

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
