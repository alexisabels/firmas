import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState
} from "react";
import { nanoid } from "nanoid";
// jszip is loaded lazily on first sign-and-download to keep the initial
// bundle smaller (~100KB).
import type JSZipType from "jszip";
let jszipPromise: Promise<typeof JSZipType> | null = null;
function loadJSZip(): Promise<typeof JSZipType> {
  if (!jszipPromise) {
    jszipPromise = import("jszip").then(
      (m: { default?: typeof JSZipType }) =>
        (m.default ?? (m as unknown as typeof JSZipType))
    );
  }
  return jszipPromise;
}
import styles from "./SignerApp.module.css";
import Topbar from "./Topbar";
import PdfList from "./PdfList";
import PdfViewer from "./PdfViewer";
import Pagination from "./Pagination";
import SignaturePanel from "./SignaturePanel";
import SignatureManager from "./SignatureManager";
import ConfirmDialog from "./ConfirmDialog";
import HelpDialog from "./HelpDialog";
import ToastStack from "./Toast";
import type {
  AppState,
  CustomKeyword,
  Locale,
  PageOverride,
  PdfConfig,
  PdfDocEntry,
  Signature,
  ToastMessage
} from "./lib/types";
import type { EffectiveState } from "./lib/placement";
import { t } from "./lib/i18n";
import {
  QuotaError,
  getActiveSignatureId,
  getCustomKeywords,
  getSignatures,
  isStorageAvailable,
  saveCustomKeywords,
  saveSignatures,
  setActiveSignatureId
} from "./lib/storage";
import {
  EncryptedPdfError,
  CorruptPdfError,
  disposeAllPdfDocuments,
  disposePdfDocument,
  getPdfDocument,
  probePdf
} from "./lib/pdfRenderer";
import {
  normalizeRotate,
  resolvePagePlacement,
  visualPageSize,
  signPdf,
  suggestSignedFileName,
  todayStamp,
  downloadBlob
} from "./lib/pdfSigner";
import {
  AutofirmaError,
  signWithAutofirma,
  type AutofirmaErrorCode,
  type PlacementOptions
} from "./lib/autofirma";
import {
  findAnchorsOnPage,
  getRelatedKeywords,
  resolveAnchorPosition
} from "./lib/textAnchors";
import { renderSignature } from "./lib/signatureRenderer";
import {
  canRedo,
  canUndo,
  clearHistory,
  flushHistory,
  pushHistory,
  redo,
  undo
} from "./lib/history";
import { pagesForRule, ruleIncludesPage } from "./lib/pageRanges";
import { clamp, normalizeAngle } from "./lib/geometry";
import { isTextEntry, ownsPlainKeys } from "./lib/keyboard";

const MAX_FILE_BYTES = 50 * 1024 * 1024;

function autofirmaErrorKey(code: AutofirmaErrorCode): string {
  switch (code) {
    case "NOT_INSTALLED":
      return "autofirma.error.notInstalled";
    case "USER_CANCELLED":
      return "autofirma.error.cancelled";
    case "NO_CERT":
      return "autofirma.error.noCert";
    case "BAD_FORMAT":
      return "autofirma.error.badFormat";
    case "LOAD_FAILED":
      return "autofirma.error.loadFailed";
    case "TIMEOUT":
      return "autofirma.error.timeout";
    case "UNKNOWN":
    default:
      return "autofirma.error.unknown";
  }
}

interface Props {
  locale: Locale;
}

type Action =
  | { type: "addPdfs"; pdfs: PdfDocEntry[] }
  | { type: "removePdf"; id: string }
  | { type: "clearPdfs" }
  | { type: "selectPdf"; id: string | null }
  | { type: "reorderPdf"; fromId: string; toId: string }
  | {
      type: "patchConfig";
      pdfId: string;
      patch: Partial<PdfConfig>;
      markConfigured: boolean;
    }
  | {
      type: "setPageOverride";
      pdfId: string;
      pageNumber: number;
      override: PageOverride | null;
    }
  | { type: "clearAllPageOverrides"; pdfId: string }
  | { type: "applyConfigToAll"; sourceId: string }
  | { type: "setPdfs"; pdfs: PdfDocEntry[] }
  | { type: "setSignatures"; signatures: Signature[] }
  | { type: "addSignature"; signature: Signature }
  | { type: "updateSignature"; signature: Signature }
  | { type: "deleteSignature"; id: string }
  | { type: "renameSignature"; id: string; name: string }
  | { type: "setActiveSignature"; id: string | null }
  | { type: "markEncrypted"; id: string }
  | { type: "replaceConfig"; pdfId: string; config: PdfConfig };

function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case "addPdfs": {
      const pdfs = [...state.pdfs, ...action.pdfs];
      return {
        ...state,
        pdfs,
        // Prefer a non-encrypted PDF so the user lands on something they can
        // actually sign. If everything new is encrypted, fall back to the
        // first one anyway — selecting it surfaces the "protected" overlay
        // instead of leaving the viewer in the empty state.
        activePdfId:
          state.activePdfId ??
          action.pdfs.find((p) => !p.encrypted)?.id ??
          action.pdfs[0]?.id ??
          null
      };
    }
    case "removePdf": {
      const prevIdx = state.pdfs.findIndex((p) => p.id === action.id);
      const pdfs = state.pdfs.filter((p) => p.id !== action.id);
      let activePdfId: string | null = state.activePdfId;
      if (state.activePdfId === action.id) {
        if (pdfs.length === 0) {
          activePdfId = null;
        } else {
          // Land on the PDF that was just below the deleted one (or above
          // if we deleted the last). Skip encrypted neighbours since the
          // user can't sign them — fall back to the nearest non-encrypted,
          // and only to the absolute first if every neighbour is encrypted.
          const targetIdx = Math.min(prevIdx, pdfs.length - 1);
          const forward = pdfs.slice(targetIdx).find((p) => !p.encrypted);
          const backward = pdfs.slice(0, targetIdx).reverse().find((p) => !p.encrypted);
          activePdfId =
            forward?.id ?? backward?.id ?? pdfs[targetIdx]?.id ?? pdfs[0].id;
        }
      }
      return { ...state, pdfs, activePdfId };
    }
    case "clearPdfs":
      return { ...state, pdfs: [], activePdfId: null };
    case "selectPdf":
      return { ...state, activePdfId: action.id };
    case "reorderPdf": {
      const from = state.pdfs.findIndex((p) => p.id === action.fromId);
      const to = state.pdfs.findIndex((p) => p.id === action.toId);
      if (from < 0 || to < 0 || from === to) return state;
      const next = state.pdfs.slice();
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return { ...state, pdfs: next };
    }
    case "patchConfig": {
      return {
        ...state,
        pdfs: state.pdfs.map((p) =>
          p.id === action.pdfId
            ? {
                ...p,
                config: {
                  ...p.config,
                  ...action.patch,
                  configured: action.markConfigured ? true : p.config.configured
                }
              }
            : p
        )
      };
    }
    case "setPageOverride": {
      return {
        ...state,
        pdfs: state.pdfs.map((p) => {
          if (p.id !== action.pdfId) return p;
          const current = p.config.pageOverrides ?? {};
          let next: Record<number, PageOverride>;
          if (action.override === null) {
            // Clear: omit the page key from the new map.
            if (!(action.pageNumber in current)) return p;
            next = { ...current };
            delete next[action.pageNumber];
          } else {
            next = { ...current, [action.pageNumber]: action.override };
          }
          return {
            ...p,
            config: { ...p.config, pageOverrides: next, configured: true }
          };
        })
      };
    }
    case "clearAllPageOverrides": {
      return {
        ...state,
        pdfs: state.pdfs.map((p) =>
          p.id === action.pdfId
            ? { ...p, config: { ...p.config, pageOverrides: {} } }
            : p
        )
      };
    }
    case "applyConfigToAll": {
      const src = state.pdfs.find((p) => p.id === action.sourceId);
      if (!src) return state;
      return {
        ...state,
        pdfs: state.pdfs.map((p) =>
          p.id === src.id || p.encrypted
            ? p
            : {
                ...p,
                config: {
                  ...src.config,
                  // Per-page overrides are document-specific (different
                  // anchor positions on different PDFs), so we don't carry
                  // them across — only the global anchor + base coords.
                  pageOverrides: {},
                  configured: true
                }
              }
        )
      };
    }
    case "setPdfs":
      return { ...state, pdfs: action.pdfs };
    case "setSignatures":
      return { ...state, signatures: action.signatures };
    case "addSignature": {
      const signatures = [action.signature, ...state.signatures];
      return {
        ...state,
        signatures,
        activeSignatureId: action.signature.id
      };
    }
    case "updateSignature": {
      const old = state.signatures.find((s) => s.id === action.signature.id);
      if (!old) return state;
      const signatures = state.signatures.map((s) =>
        s.id === action.signature.id ? action.signature : s
      );
      // If the visual aspect ratio changed, recompute height on every PDF
      // config that references this signature so the placement isn't
      // visibly stretched after the swap. Width stays put — the user
      // chose it deliberately.
      const arChanged =
        Math.abs(old.preview.aspectRatio - action.signature.preview.aspectRatio) >
        0.001;
      const pdfs = arChanged
        ? state.pdfs.map((p) =>
            p.config.signatureId === action.signature.id
              ? {
                  ...p,
                  config: {
                    ...p.config,
                    height: p.config.width * action.signature.preview.aspectRatio
                  }
                }
              : p
          )
        : state.pdfs;
      return { ...state, signatures, pdfs };
    }
    case "deleteSignature": {
      const signatures = state.signatures.filter((s) => s.id !== action.id);
      const activeSignatureId =
        state.activeSignatureId === action.id ? null : state.activeSignatureId;
      // Clear ghost references on PDFs that pointed at the deleted
      // signature: leaving a stale id makes signableCount lie and at sign
      // time the code silently fell back to activeSignature, which the
      // user didn't expect.
      const pdfs = state.pdfs.map((p) =>
        p.config.signatureId === action.id
          ? {
              ...p,
              config: { ...p.config, signatureId: null, configured: false }
            }
          : p
      );
      return { ...state, signatures, activeSignatureId, pdfs };
    }
    case "renameSignature":
      return {
        ...state,
        signatures: state.signatures.map((s) =>
          s.id === action.id ? { ...s, name: action.name } : s
        )
      };
    case "setActiveSignature":
      return { ...state, activeSignatureId: action.id };
    case "markEncrypted":
      return {
        ...state,
        pdfs: state.pdfs.map((p) =>
          p.id === action.id ? { ...p, encrypted: true } : p
        )
      };
    case "replaceConfig":
      return {
        ...state,
        pdfs: state.pdfs.map((p) =>
          p.id === action.pdfId ? { ...p, config: action.config } : p
        )
      };
  }
}

function defaultPdfConfig(
  pageWidth: number,
  _pageHeight: number,
  defaultSignatureId: string | null,
  signatureAspectRatio: number
): PdfConfig {
  const width = clamp(pageWidth * 0.25, 80, pageWidth * 0.6);
  const height = width * (signatureAspectRatio || 0.4);
  return {
    signatureId: defaultSignatureId,
    x: pageWidth - width / 2 - 36,
    y: 60 + height / 2,
    width,
    height,
    rotation: 0,
    opacity: 1,
    pageRule: { kind: "last" },
    // If the user already has an active signature, the default placement
    // (bottom-right of the last page) is enough to count as configured.
    // Otherwise the user has to pick a signature first, which forces the
    // configured state via the active-signature propagation effect.
    configured: !!defaultSignatureId,
    anchor: null,
    pageOverrides: {}
  };
}

export default function SignerApp({ locale }: Props) {
  const [state, dispatch] = useReducer(reducer, undefined, (): AppState => ({
    pdfs: [],
    activePdfId: null,
    signatures: [],
    activeSignatureId: null,
    locale
  }));

  const [page, setPage] = useState(1);
  const [managerOpen, setManagerOpen] = useState(false);
  const [managerInitialTab, setManagerInitialTab] = useState<"saved" | "create">(
    "saved"
  );
  const [confirmApplyAll, setConfirmApplyAll] = useState(false);
  const [signProgress, setSignProgress] = useState<{
    current: number;
    total: number;
    label: string;
  } | null>(null);
  // Estado independiente del flujo "Sólo sello visual" porque Autofirma
  // no se puede cancelar a mitad (la app nativa controla el diálogo de
  // certificado / PIN). Sin barra de progreso: Autofirma corre fuera del
  // navegador y el tiempo total depende del usuario (selección de cert,
  // PIN, etc.) — sólo mostramos un estado "esperando".
  const [autofirmaStage, setAutofirmaStage] = useState<"signing" | null>(null);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  // Narrow screens (tablet / phone): the side panels become slide-over
  // drawers instead of columns.
  const [compact, setCompact] = useState(false);
  const [globalDragOver, setGlobalDragOver] = useState(false);
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [rightCollapsed, setRightCollapsed] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [customKeywords, setCustomKeywords] = useState<CustomKeyword[]>([]);
  const [loadingPdfs, setLoadingPdfs] = useState<{
    current: number;
    total: number;
  } | null>(null);
  const dragCounter = useRef(0);
  const handleAddFilesRef = useRef<(files: File[]) => void>(() => {});
  // Persist effects fire on first commit with the initial empty state and
  // overwrite stored data before hydration finishes — gate them until the
  // hydration effect has run.
  const hydratedRef = useRef(false);

  const activePdf = state.pdfs.find((p) => p.id === state.activePdfId) ?? null;
  const activeSignature =
    state.signatures.find((s) => s.id === state.activeSignatureId) ?? null;

  // ----- Toast helpers -----
  const pushToast = useCallback(
    (
      kind: ToastMessage["kind"],
      text: string,
      action?: ToastMessage["action"]
    ) => {
      const id = nanoid(8);
      setToasts((cur) => {
        const trimmed = cur.length >= 5 ? cur.slice(1) : cur;
        return [...trimmed, { id, kind, text, action }];
      });
    },
    []
  );

  const dismissToast = useCallback((id: string) => {
    setToasts((cur) => cur.filter((t) => t.id !== id));
  }, []);

  // ----- Hydrate from localStorage on mount -----
  useEffect(() => {
    const sigs = getSignatures();
    const active = getActiveSignatureId();
    const kws = getCustomKeywords();
    if (sigs.length) dispatch({ type: "setSignatures", signatures: sigs });
    // Drop the persisted active id if the signature is no longer there —
    // another tab may have deleted it. Otherwise we'd carry a phantom
    // active id and the propagation effect would wedge.
    if (active && sigs.some((s) => s.id === active)) {
      dispatch({ type: "setActiveSignature", id: active });
    }
    if (kws.length) setCustomKeywords(kws);
    hydratedRef.current = true;
    if (!isStorageAvailable()) {
      pushToast(
        "error",
        locale === "es"
          ? "Tu navegador no permite guardar firmas. Lo que crees no se conservará al recargar."
          : "Your browser blocks storage. Anything you create won't be kept after reload."
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ----- Persist custom keywords -----
  useEffect(() => {
    if (!hydratedRef.current) return;
    try {
      saveCustomKeywords(customKeywords);
    } catch (err) {
      if (err instanceof QuotaError) {
        pushToast("error", t(locale, "toast.quotaExceeded"));
      }
    }
  }, [customKeywords, locale, pushToast]);

  // ----- Persist signatures + active id -----
  useEffect(() => {
    if (!hydratedRef.current) return;
    try {
      saveSignatures(state.signatures);
    } catch (err) {
      if (err instanceof QuotaError) {
        pushToast("error", t(locale, "toast.quotaExceeded"));
      }
    }
  }, [state.signatures, locale, pushToast]);

  useEffect(() => {
    if (!hydratedRef.current) return;
    try {
      setActiveSignatureId(state.activeSignatureId);
    } catch (err) {
      if (err instanceof QuotaError) {
        pushToast("error", t(locale, "toast.quotaExceeded"));
      }
    }
  }, [state.activeSignatureId, locale, pushToast]);

  // When the active signature changes, propagate to the active pdf and
  // recompute the height from the new aspect ratio so the image is not
  // stretched/squashed when swapping a wide signature for a tall one.
  // Also mark the PDF as configured: picking a signature globally means
  // the user is intent on signing, so the default placement should be
  // enough to put the PDF in the sign batch without an extra "drag the
  // signature once" step.
  // Documents loaded BEFORE any signature existed have none assigned; they
  // pick up the active one too, so "load 30 PDFs, then create the signature"
  // leaves all 30 ready instead of only the one on screen.
  useEffect(() => {
    const sigId = state.activeSignatureId;
    if (!sigId) return;
    const newSig = state.signatures.find((s) => s.id === sigId);
    if (!newSig) return;
    for (const p of state.pdfs) {
      if (p.encrypted) continue;
      const isActive = p.id === activePdf?.id;
      const known =
        p.config.signatureId != null &&
        state.signatures.some((s) => s.id === p.config.signatureId);
      if (p.config.signatureId === sigId) continue;
      if (!isActive && known) continue;
      dispatch({
        type: "patchConfig",
        pdfId: p.id,
        patch: {
          signatureId: sigId,
          height: p.config.width * newSig.preview.aspectRatio
        },
        markConfigured: true
      });
    }
  }, [state.activeSignatureId, activePdf?.id, state.signatures, state.pdfs.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // When the active PDF changes, open it on the first page that will
  // actually be signed under its current rule, so the user sees the
  // signature placement straight away instead of an empty first page.
  // When the rule changes on the SAME PDF, only jump if the current page
  // is no longer covered — otherwise the user would get yanked off a page
  // they were inspecting just because they tweaked something else.
  const lastPdfIdRef = useRef<string | null>(null);
  const ruleKind = activePdf?.config.pageRule.kind;
  const ruleExpr =
    activePdf?.config.pageRule.kind === "custom"
      ? activePdf.config.pageRule.expression
      : "";
  useEffect(() => {
    if (!activePdf) {
      setPage(1);
      lastPdfIdRef.current = null;
      return;
    }
    const pages = pagesForRule(activePdf.config.pageRule, activePdf.pageCount);
    if (lastPdfIdRef.current !== activePdf.id) {
      lastPdfIdRef.current = activePdf.id;
      setPage(pages[0] ?? 1);
      return;
    }
    setPage((cur) => (pages.includes(cur) ? cur : pages[0] ?? cur));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePdf?.id, ruleKind, ruleExpr, activePdf?.pageCount]);

  // ----- Compact layout -----
  const pdfCountRef = useRef(0);
  pdfCountRef.current = state.pdfs.length;
  useLayoutEffect(() => {
    const mq = window.matchMedia("(max-width: 1023px)");
    function apply() {
      setCompact(mq.matches);
      if (mq.matches) {
        // Drawers start closed, except the list when there is nothing
        // loaded yet (that is where the first steps live).
        setLeftCollapsed(pdfCountRef.current > 0);
        setRightCollapsed(true);
      } else {
        setLeftCollapsed(false);
        setRightCollapsed(false);
      }
    }
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, []);
  // Once a document is loaded on a narrow screen, get the list out of the way.
  const hadPdfsRef = useRef(false);
  useEffect(() => {
    const has = state.pdfs.length > 0;
    if (compact && has !== hadPdfsRef.current) setLeftCollapsed(has);
    hadPdfsRef.current = has;
  }, [compact, state.pdfs.length]);

  // Cuando lanzamos el protocolo `afirma://` el navegador reporta el
  // cambio de location como "navegación saliente", lo que dispara el
  // `beforeunload`. Esta ref deja que el handler ignore el aviso durante
  // el ciclo de Autofirma (set en `handleAutofirmaSign`, reset en
  // `finally`). Es seguro: la pestaña no se cierra realmente, sólo el
  // browser pide a Autofirma que despierte.
  const launchingProtocolRef = useRef(false);

  // ----- beforeunload guard when PDFs are loaded -----
  useEffect(() => {
    function onBefore(e: BeforeUnloadEvent) {
      if (launchingProtocolRef.current) return;
      if (state.pdfs.length === 0) return;
      e.preventDefault();
      // Some Chromium versions still need returnValue to display the
      // confirm prompt; preventDefault alone is enough on modern Firefox/
      // Safari but not universally supported yet.
      e.returnValue = "";
    }
    window.addEventListener("beforeunload", onBefore);
    return () => window.removeEventListener("beforeunload", onBefore);
  }, [state.pdfs.length]);

  // ----- Cleanup pdf.js documents on unmount -----
  useEffect(() => {
    return () => {
      disposeAllPdfDocuments();
    };
  }, []);

  // ----- Global drag-and-drop overlay -----
  useEffect(() => {
    function hasFiles(e: DragEvent): boolean {
      return Array.from(e.dataTransfer?.types || []).includes("Files");
    }
    function onEnter(e: DragEvent) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragCounter.current++;
      setGlobalDragOver(true);
    }
    function onOver(e: DragEvent) {
      if (!hasFiles(e)) return;
      e.preventDefault();
    }
    function onLeave(e: DragEvent) {
      if (!hasFiles(e)) return;
      dragCounter.current = Math.max(0, dragCounter.current - 1);
      if (dragCounter.current === 0) setGlobalDragOver(false);
    }
    function onDrop(e: DragEvent) {
      if (!hasFiles(e)) return;
      dragCounter.current = 0;
      setGlobalDragOver(false);
      // If a local handler already accepted the drop, don't re-add.
      if (e.defaultPrevented) return;
      e.preventDefault();
      const files = Array.from(e.dataTransfer?.files || []);
      const pdfs = files.filter(
        (f) => f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf")
      );
      if (pdfs.length) handleAddFilesRef.current(pdfs);
    }
    window.addEventListener("dragenter", onEnter);
    window.addEventListener("dragover", onOver);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onEnter);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, []);

  // ----- PDF loading flow -----
  const handleAddFiles = useCallback(
    async (files: File[]) => {
      const sigForDefault = activeSignature;
      const accepted = files.filter(
        (f) => f.type === "application/pdf" || f.name.toLowerCase().endsWith(".pdf")
      );
      const rejected = files.filter((f) => !accepted.includes(f));
      for (const r of rejected) {
        pushToast("error", t(locale, "toast.notPdf", { file: r.name }));
      }
      if (accepted.length === 0) return;
      setLoadingPdfs({ current: 0, total: accepted.length });
      let processed = 0;
      for (const file of accepted) {
        processed++;
        setLoadingPdfs({ current: processed, total: accepted.length });
        if (file.size > MAX_FILE_BYTES) {
          pushToast("info", t(locale, "toast.tooLarge", { file: file.name }));
        }
        const id = nanoid(10);
        let entry: PdfDocEntry | null = null;
        try {
          const buf = await file.arrayBuffer();
          const meta = await probePdf(id, buf);
          const cfg = defaultPdfConfig(
            meta.firstPageWidth,
            meta.firstPageHeight,
            sigForDefault?.id ?? null,
            sigForDefault?.preview.aspectRatio ?? 0.4
          );
          entry = {
            id,
            fileName: file.name,
            fileSize: file.size,
            arrayBuffer: buf,
            pageCount: meta.pageCount,
            firstPageWidth: meta.firstPageWidth,
            firstPageHeight: meta.firstPageHeight,
            config: cfg,
            encrypted: false,
            mixedOrientations: meta.mixedOrientations,
            hasRotatedPages: meta.hasRotatedPages,
            alreadySigned: meta.alreadySigned
          };
          if (meta.alreadySigned) {
            pushToast(
              "info",
              t(locale, "toast.alreadySigned", { file: file.name })
            );
          }
        } catch (err) {
          if (err instanceof EncryptedPdfError) {
            const buf = await file.arrayBuffer();
            entry = {
              id,
              fileName: file.name,
              fileSize: file.size,
              arrayBuffer: buf,
              pageCount: 0,
              firstPageWidth: 595,
              firstPageHeight: 842,
              config: defaultPdfConfig(595, 842, null, 0.4),
              encrypted: true,
              mixedOrientations: false,
              hasRotatedPages: false,
              alreadySigned: false
            };
          } else if (err instanceof CorruptPdfError) {
            pushToast("error", t(locale, "toast.corrupted", { file: file.name }));
          } else {
            pushToast("error", t(locale, "toast.corrupted", { file: file.name }));
          }
        }
        if (entry) {
          dispatch({ type: "addPdfs", pdfs: [entry] });
        }
      }
      setLoadingPdfs(null);
    },
    [activeSignature, locale, pushToast]
  );

  useEffect(() => {
    handleAddFilesRef.current = handleAddFiles;
  }, [handleAddFiles]);

  const handleRemovePdf = useCallback(
    (id: string) => {
      disposePdfDocument(id);
      clearHistory(id);
      dispatch({ type: "removePdf", id });
    },
    []
  );

  const handleClearPdfs = useCallback(() => {
    if (state.pdfs.length === 0) return;
    // Snapshot before disposing — pdf.js docs are torn down, but the raw
    // arrayBuffers stay in JS heap as long as we hold a ref, so undo can
    // restore the entries verbatim. Re-rendering will rebuild the pdf.js
    // doc cache lazily via getPdfDocument.
    const snapshot = state.pdfs;
    const snapshotActive = state.activePdfId;
    for (const p of snapshot) {
      disposePdfDocument(p.id);
      clearHistory(p.id);
    }
    dispatch({ type: "clearPdfs" });
    pushToast(
      "info",
      locale === "es"
        ? snapshot.length === 1
          ? "Lista vaciada · 1 PDF"
          : `Lista vaciada · ${snapshot.length} PDFs`
        : snapshot.length === 1
          ? "List cleared · 1 PDF"
          : `List cleared · ${snapshot.length} PDFs`,
      {
        label: locale === "es" ? "Deshacer" : "Undo",
        onClick: () => {
          dispatch({ type: "addPdfs", pdfs: snapshot });
          if (snapshotActive) {
            dispatch({ type: "selectPdf", id: snapshotActive });
          }
        }
      }
    );
  }, [state.pdfs, state.activePdfId, locale, pushToast]);

  const handleRegisterEncrypted = useCallback((id: string) => {
    dispatch({ type: "markEncrypted", id });
  }, []);

  // ----- Config change with history -----
  const onConfigChange = useCallback(
    (
      patch: Partial<PdfConfig>,
      options: { historyDebounce?: boolean; flushHistory?: boolean }
    ) => {
      if (!activePdf) return;
      const prev = activePdf.config;
      const isEmptyPatch = Object.keys(patch).length === 0;
      if (isEmptyPatch && options.flushHistory) {
        flushHistory(activePdf.id);
        return;
      }
      if (!isEmptyPatch) {
        if (options.historyDebounce) {
          pushHistory(activePdf.id, prev, true);
        } else {
          pushHistory(activePdf.id, prev, false);
        }
        dispatch({
          type: "patchConfig",
          pdfId: activePdf.id,
          patch,
          markConfigured: true
        });
        if (options.flushHistory) flushHistory(activePdf.id);
      }
    },
    [activePdf]
  );

  // ----- Per-page override (with the same history hooks as onConfigChange) -----
  const onPageOverrideChange = useCallback(
    (
      pageNumber: number,
      override: PageOverride | null,
      options: { historyDebounce?: boolean; flushHistory?: boolean }
    ) => {
      if (!activePdf) return;
      const prev = activePdf.config;
      pushHistory(activePdf.id, prev, !!options.historyDebounce);
      dispatch({
        type: "setPageOverride",
        pdfId: activePdf.id,
        pageNumber,
        override
      });
      if (options.flushHistory) flushHistory(activePdf.id);
    },
    [activePdf]
  );

  // ----- Latest effective state from the viewer, used by the global keyboard
  // ----- handler so arrow-key nudges add their delta to the right origin
  // ----- (resolved-from-anchor coords, override coords, or cfg coords).
  const effectiveRef = useRef<EffectiveState | null>(null);
  const [effective, setEffective] = useState<EffectiveState | null>(null);
  const handleEffectiveChange = useCallback((state: EffectiveState | null) => {
    effectiveRef.current = state;
    setEffective(state);
  }, []);

  // ----- Move / resize / rotate the signature on the CURRENT page, from the
  // ----- side panel or the keyboard. Same routing as dragging in the viewer:
  // ----- with an anchor active (or an override already on this page) the
  // ----- change is pinned to this page only; otherwise it edits the
  // ----- document-wide position.
  const onPlacementChange = useCallback(
    (
      patch: {
        x?: number;
        y?: number;
        width?: number;
        height?: number;
        rotation?: number;
      },
      options: { historyDebounce?: boolean; flushHistory?: boolean }
    ) => {
      if (!activePdf) return;
      const cfg = activePdf.config;
      const writesToOverride =
        !!cfg.anchor || cfg.pageOverrides?.[page] != null;
      if (!writesToOverride) {
        onConfigChange(patch, options);
        return;
      }
      const eff = effectiveRef.current;
      if (!eff || eff.kind === "skip") return;
      onPageOverrideChange(
        page,
        {
          kind: "manual",
          x: patch.x ?? eff.x,
          y: patch.y ?? eff.y,
          width: patch.width ?? eff.width,
          height: patch.height ?? eff.height,
          rotation: patch.rotation ?? eff.rotation
        },
        options
      );
    },
    [activePdf, page, onConfigChange, onPageOverrideChange]
  );

  // ----- Stable list-handlers (used by memoized PdfItem) -----
  const handleSelectPdf = useCallback((id: string) => {
    dispatch({ type: "selectPdf", id });
    if (window.matchMedia("(max-width: 1023px)").matches) setLeftCollapsed(true);
  }, []);
  const handleReorderPdf = useCallback((fromId: string, toId: string) => {
    dispatch({ type: "reorderPdf", fromId, toId });
  }, []);

  // ----- Apply to all -----
  const handleApplyAll = useCallback(() => {
    if (!activePdf || state.pdfs.length <= 1) return;
    const snapshot = state.pdfs;
    dispatch({ type: "applyConfigToAll", sourceId: activePdf.id });
    const otherCount = state.pdfs.filter(
      (p) => p.id !== activePdf.id && !p.encrypted
    ).length;
    pushToast(
      "success",
      t(locale, "toast.appliedAll", { n: otherCount }),
      {
        label: locale === "es" ? "Deshacer" : "Undo",
        onClick: () => dispatch({ type: "setPdfs", pdfs: snapshot })
      }
    );
  }, [activePdf, state.pdfs, pushToast, locale]);

  // ----- Custom keywords: on add or placement change we activate per-page
  // anchoring on the active PDF — the signer and the viewer will then re-
  // resolve the keyword on each signed page. We deliberately do NOT touch
  // cfg.x/cfg.y here: those represent the user's manual default, used as
  // the fallback position on pages where the anchor isn't found. Letting
  // the activation overwrite them with the first matched anchor's coords
  // turned them into a per-page-specific position that was nonsensical on
  // pages of different size/orientation.
  const handleCustomKeywordsChange = useCallback(
    async (next: CustomKeyword[]) => {
      const added = next.find(
        (k) => !customKeywords.some((c) => c.text === k.text)
      );
      const placementChanged = added
        ? null
        : next.find((k) => {
            const old = customKeywords.find((c) => c.text === k.text);
            return old && old.placement !== k.placement;
          }) ?? null;
      const removed = customKeywords.find(
        (k) => !next.some((n) => n.text === k.text)
      );
      setCustomKeywords(next);

      // If the user removed a keyword that was driving the active anchor on
      // any PDF, drop the anchor on those configs so signing reverts to the
      // single (x, y) fallback instead of silently using a now-stale text.
      if (removed) {
        for (const p of state.pdfs) {
          if (p.config.anchor?.text === removed.text) {
            dispatch({
              type: "patchConfig",
              pdfId: p.id,
              patch: { anchor: null },
              markConfigured: false
            });
          }
        }
      }

      const trigger = added ?? placementChanged;
      if (!trigger) return;
      if (!activePdf || activePdf.encrypted) return;
      const cfg = activePdf.config;
      // Only search within pages the rule allows. If the rule yields no
      // pages the panel already shows willSignNone — pinging the user with
      // a "not found" toast on top would be redundant.
      const allowed = new Set(pagesForRule(cfg.pageRule, activePdf.pageCount));
      if (allowed.size === 0) return;
      const pages = Math.min(activePdf.pageCount, 100);
      const triggerVariants = getRelatedKeywords(trigger.text);
      for (let p = 1; p <= pages; p++) {
        if (!allowed.has(p)) continue;
        let found: Awaited<ReturnType<typeof findAnchorsOnPage>>;
        try {
          found = await findAnchorsOnPage(
            activePdf.id,
            activePdf.arrayBuffer,
            p,
            triggerVariants,
            triggerVariants.length
          );
        } catch {
          continue;
        }
        if (found.length === 0) continue;
        // Activate the anchor without touching cfg.x/y — the user's
        // manual default stays as the fallback for pages where the
        // text doesn't appear. Just hop the viewer to the first page
        // that has a match so the user sees the placement immediately.
        dispatch({
          type: "patchConfig",
          pdfId: activePdf.id,
          patch: {
            anchor: { text: trigger.text, placement: trigger.placement }
          },
          markConfigured: true
        });
        if (p !== page) setPage(p);
        pushToast(
          "info",
          t(locale, "toast.customAnchorPlaced", { kw: trigger.text })
        );
        return;
      }
      // Even if no match exists right now (e.g. the keyword targets a page
      // outside the current rule), record the anchor on the config so the
      // moment the rule expands or a matching page surfaces, signing picks
      // it up. Skip the "placed" toast though — nothing was actually moved.
      dispatch({
        type: "patchConfig",
        pdfId: activePdf.id,
        patch: {
          anchor: { text: trigger.text, placement: trigger.placement }
        },
        markConfigured: false
      });
      pushToast(
        "info",
        t(locale, "toast.customAnchorNotFound", { kw: trigger.text })
      );
    },
    [customKeywords, activePdf, page, locale, pushToast, state.pdfs]
  );


  // ----- Sign and download -----
  const signingRef = useRef(false);
  const cancelSignRef = useRef(false);
  const [cancelRequested, setCancelRequested] = useState(false);
  const handleCancelSign = useCallback(() => {
    if (!signingRef.current) return;
    cancelSignRef.current = true;
    setCancelRequested(true);
  }, []);
  const handleSignDownload = useCallback(async () => {
    // Guard against rapid double-clicks: a second invocation while the
    // first batch is still streaming would download two ZIPs and fight
    // over the canvases.
    if (signingRef.current) return;
    if (!activeSignature) {
      pushToast("error", t(locale, "sign.noSignatureSelected"));
      return;
    }
    const candidates = state.pdfs.filter(
      (p) =>
        p.config.configured &&
        !p.encrypted &&
        pagesForRule(p.config.pageRule, p.pageCount).length > 0
    );
    if (candidates.length === 0) {
      pushToast("error", t(locale, "sign.nothingConfigured"));
      return;
    }
    signingRef.current = true;
    cancelSignRef.current = false;
    setCancelRequested(false);
    setSignProgress({ current: 0, total: candidates.length, label: "" });
    const ok: { name: string; bytes: Uint8Array }[] = [];
    const errs: { name: string; reason: string }[] = [];
    let cancelled = false;
    // Wrap everything past the flag flip so that JSZip / pdf-lib failures
    // don't strand the modal and lock the sign button forever.
    try {
      for (let i = 0; i < candidates.length; i++) {
        if (cancelSignRef.current) {
          cancelled = true;
          break;
        }
        const entry = candidates[i];
        setSignProgress({
          current: i + 1,
          total: candidates.length,
          label: cancelSignRef.current
            ? t(locale, "sign.cancelling")
            : t(locale, "sign.progress", {
                current: i + 1,
                total: candidates.length
              })
        });
        try {
          const sigForThisPdf =
            state.signatures.find((s) => s.id === entry.config.signatureId) ??
            activeSignature;
          const result = await signPdf(entry, sigForThisPdf);
          if (result.ok) {
            ok.push({ name: entry.fileName, bytes: result.bytes });
          } else if (result.reason === "encrypted") {
            errs.push({ name: entry.fileName, reason: "encrypted" });
          } else {
            errs.push({ name: entry.fileName, reason: result.reason });
          }
        } catch {
          errs.push({ name: entry.fileName, reason: "unknown" });
        }
      }
      if (ok.length === 1 && errs.length === 0 && !cancelled) {
        downloadBlob(ok[0].bytes, suggestSignedFileName(ok[0].name));
      } else if (ok.length > 0) {
        setSignProgress({
          current: candidates.length,
          total: candidates.length,
          label: t(locale, "sign.zipping")
        });
        const JSZip = await loadJSZip();
        const zip = new JSZip();
        // Two documents can share a file name (different folders); keep both.
        const used = new Set<string>();
        for (const file of ok) {
          const wanted = suggestSignedFileName(file.name);
          let name = wanted;
          for (let n = 2; used.has(name.toLowerCase()); n++) {
            name = wanted.replace(/(\.pdf)$/i, ` (${n})$1`);
          }
          used.add(name.toLowerCase());
          zip.file(name, file.bytes);
        }
        const blob = await zip.generateAsync({ type: "blob" });
        downloadBlob(blob, `firmados-${todayStamp()}.zip`);
      }
      if (cancelled) {
        pushToast(
          ok.length > 0 ? "info" : "info",
          ok.length > 0
            ? t(locale, "sign.cancelled", { ok: ok.length })
            : t(locale, "sign.cancelledNothing")
        );
        return;
      }
      if (ok.length > 0 && errs.length === 0) {
        pushToast(
          "success",
          ok.length === 1
            ? t(locale, "sign.successOne")
            : t(locale, "sign.success", { n: ok.length })
        );
      } else if (ok.length > 0 && errs.length > 0) {
        pushToast(
          "info",
          t(locale, "sign.partial", { ok: ok.length, bad: errs.length })
        );
      }
      for (const e of errs) {
        if (e.reason === "encrypted") {
          pushToast("error", t(locale, "sign.errorEncrypted", { file: e.name }));
        } else {
          pushToast("error", t(locale, "sign.error", { file: e.name }));
        }
      }
    } finally {
      signingRef.current = false;
      setSignProgress(null);
      cancelSignRef.current = false;
      setCancelRequested(false);
    }
  }, [activeSignature, state.pdfs, state.signatures, pushToast, locale]);

  // ----- Sign with Autofirma (PAdES, single active PDF) -----
  // Producimos una firma PAdES con apariencia VISIBLE en la posición que
  // el usuario configuró (la misma que el sello visual). Autofirma recibe
  // el PDF original + rectángulo + imagen de rúbrica (la firma renderizada
  // con su texto y fecha del día), y a la vuelta tenemos un PDF
  // legalmente firmado donde la rúbrica sale exactamente donde el usuario
  // colocó la firma. Sin doble estampado: la imagen visible la pinta
  // Autofirma como parte de la firma criptográfica.
  const autofirmaRef = useRef(false);
  const handleAutofirmaSign = useCallback(async () => {
    if (autofirmaRef.current) return;
    if (!activePdf) {
      pushToast("error", t(locale, "autofirma.error.noPdf"));
      return;
    }
    if (activePdf.encrypted) {
      pushToast("error", t(locale, "autofirma.error.encrypted"));
      return;
    }
    if (!activeSignature) {
      pushToast("error", t(locale, "sign.noSignatureSelected"));
      return;
    }
    if (!activePdf.config.configured) {
      pushToast("error", t(locale, "sign.nothingConfigured"));
      return;
    }
    const pages = pagesForRule(activePdf.config.pageRule, activePdf.pageCount);
    if (pages.length === 0) {
      pushToast("error", t(locale, "sign.nothingConfigured"));
      return;
    }
    autofirmaRef.current = true;
    launchingProtocolRef.current = true;
    setAutofirmaStage("signing");
    try {
      const sigForThisPdf =
        state.signatures.find((s) => s.id === activePdf.config.signatureId) ??
        activeSignature;
      // Render con la fecha del día — si la firma tiene `showDate`, sale
      // la fecha actual, no la del día en que se creó la firma guardada.
      const rendered = await renderSignature(sigForThisPdf, {
        signDate: new Date(),
        locale,
        targetWidth: 600
      });

      const cfg = activePdf.config;

      // Resolvemos el rectángulo de la rúbrica en coordenadas INTRÍNSECAS
      // (origen abajo-izda de la página SIN rotar) — el mismo sistema que usa
      // el sellado con imagen (pdf-lib) y el param `signaturePositionOnPage*`
      // de Autofirma. Así la firma visible de Autofirma cae exactamente donde
      // la colocó el editor (y el PDF descargado con imagen), incluyendo
      // páginas rotadas/horizontales, anclajes y overrides por página — todo
      // lo que la versión anterior ignoraba (de ahí "se colocó en otro sitio"
      // en un PDF horizontal con /Rotate 90).
      const doc = await getPdfDocument(activePdf.id, activePdf.arrayBuffer);
      const overrides = cfg.pageOverrides ?? {};
      const placedPages: number[] = [];
      let rect: PlacementOptions["rect"] | null = null;
      for (const pageNumber of pages) {
        const pageProxy = await doc.getPage(pageNumber);
        // Dims SIN rotar (rotation: 0 ignora el /Rotate) + el /Rotate crudo.
        const base = pageProxy.getViewport({ scale: 1, rotation: 0 });
        const Wi = base.width;
        const Hi = base.height;
        const rawAngle = (pageProxy as unknown as { rotate?: number }).rotate ?? 0;
        const override = overrides[pageNumber] ?? null;

        let anchorVisual: { x: number; y: number } | null = null;
        if (
          cfg.anchor &&
          override?.kind !== "manual" &&
          override?.kind !== "skip"
        ) {
          try {
            const variants = getRelatedKeywords(cfg.anchor.text);
            const found = await findAnchorsOnPage(
              activePdf.id,
              activePdf.arrayBuffer,
              pageNumber,
              variants,
              variants.length
            );
            anchorVisual = resolveAnchorPosition(
              found,
              cfg.anchor.text,
              cfg.width,
              cfg.height,
              cfg.anchor.placement,
              visualPageSize(Wi, Hi, rawAngle)
            );
          } catch {
            anchorVisual = null;
          }
        }

        const placed = resolvePagePlacement({
          intrinsicWidth: Wi,
          intrinsicHeight: Hi,
          rotation: rawAngle,
          cfg,
          override,
          anchorVisual
        });
        if (!placed) continue; // override "skip" → no firmar esta página
        placedPages.push(pageNumber);

        // Autofirma aplica UN único rectángulo a todas las páginas de
        // `signaturePages`, así que lo fijamos con la primera página firmada.
        // En 90/270 la huella intrínseca de la rúbrica va girada, así que
        // intercambiamos ancho/alto (coincide con cómo pdf-lib la dibuja).
        // Limitación de Autofirma: documentos que mezclan orientación/anclaje
        // entre páginas sólo serán exactos en las que compartan esta
        // geometría (antes fallaba en TODAS las rotadas).
        if (!rect) {
          const Rn = normalizeRotate(rawAngle);
          const swap = Rn === 90 || Rn === 270;
          const rectW = swap ? placed.h : placed.w;
          const rectH = swap ? placed.w : placed.h;
          rect = {
            lowerLeftX: placed.cx - rectW / 2,
            lowerLeftY: placed.cy - rectH / 2,
            upperRightX: placed.cx + rectW / 2,
            upperRightY: placed.cy + rectH / 2
          };
        }
      }

      if (!rect || placedPages.length === 0) {
        pushToast("error", t(locale, "sign.nothingConfigured"));
        return;
      }

      const placement: PlacementOptions = {
        // CSV de páginas firmadas (excluye las "skip"). Autofirma acepta este
        // formato en `signaturePages` (números/"last", según docs @firma).
        pages: placedPages.join(","),
        rect,
        rubricImage: rendered.dataUrl
      };

      const pdfBytes = new Uint8Array(activePdf.arrayBuffer);
      const signed = await signWithAutofirma(pdfBytes, {
        locale,
        placement
      });

      downloadBlob(signed, suggestSignedFileName(activePdf.fileName));
      pushToast("success", t(locale, "autofirma.success"));
    } catch (err) {
      if (err instanceof AutofirmaError) {
        const key = autofirmaErrorKey(err.code);
        pushToast(
          err.code === "USER_CANCELLED" ? "info" : "error",
          t(locale, key)
        );
      } else {
        pushToast("error", t(locale, "autofirma.error.unknown"));
      }
    } finally {
      setAutofirmaStage(null);
      autofirmaRef.current = false;
      launchingProtocolRef.current = false;
    }
  }, [activePdf, activeSignature, state.signatures, locale, pushToast]);

  // ----- Keyboard shortcuts (only when focus is not in input/textarea) -----
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.isComposing) return;
      if (isTextEntry(e.target)) return;
      if (signProgress) return;
      // Don't compete with modal/dialog handlers — they own Escape, Enter,
      // and Tab focus.
      if (helpOpen || managerOpen || confirmApplyAll) return;

      const meta = e.metaKey || e.ctrlKey;

      // Ctrl/Cmd + Z (undo) / Shift+Z (redo)
      if (meta && e.key.toLowerCase() === "z") {
        if (!activePdf) return;
        if (e.shiftKey) {
          if (canRedo(activePdf.id)) {
            e.preventDefault();
            const next = redo(activePdf.id, activePdf.config);
            if (next) dispatch({ type: "replaceConfig", pdfId: activePdf.id, config: next });
          }
        } else {
          if (canUndo(activePdf.id)) {
            e.preventDefault();
            const prev = undo(activePdf.id, activePdf.config);
            if (prev) dispatch({ type: "replaceConfig", pdfId: activePdf.id, config: prev });
          }
        }
        return;
      }
      if (meta && e.key.toLowerCase() === "y") {
        if (!activePdf) return;
        if (canRedo(activePdf.id)) {
          e.preventDefault();
          const next = redo(activePdf.id, activePdf.config);
          if (next) dispatch({ type: "replaceConfig", pdfId: activePdf.id, config: next });
        }
        return;
      }

      // Ctrl/Cmd + A : apply to all (with confirm)
      if (meta && e.key.toLowerCase() === "a") {
        if (state.pdfs.length > 1 && activePdf?.config.configured) {
          e.preventDefault();
          setConfirmApplyAll(true);
        }
        return;
      }

      // Ctrl/Cmd + Enter : sign+download
      if (meta && e.key === "Enter") {
        e.preventDefault();
        handleSignDownload();
        return;
      }

      // Everything below is a plain-key shortcut: leave those to a focused
      // slider / radio / select, which use the same keys natively.
      if (!meta && ownsPlainKeys(e.target)) return;

      // ? : show help
      if (!meta && (e.key === "?" || (e.key === "/" && e.shiftKey))) {
        e.preventDefault();
        setHelpOpen((v) => !v);
        return;
      }

      // Alt+ArrowUp/ArrowDown : navigate active PDF in the list
      if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        if (state.pdfs.length === 0) return;
        e.preventDefault();
        const cur = state.pdfs.findIndex((p) => p.id === state.activePdfId);
        const dir = e.key === "ArrowUp" ? -1 : 1;
        const next = Math.max(0, Math.min(state.pdfs.length - 1, cur + dir));
        if (next !== cur) {
          dispatch({ type: "selectPdf", id: state.pdfs[next].id });
        }
        return;
      }

      if (e.key === "PageUp" || e.key === "PageDown") {
        if (e.repeat) return;
        e.preventDefault();
        if (!activePdf) return;
        const dir = e.key === "PageUp" ? -1 : 1;
        const ruled = pagesForRule(activePdf.config.pageRule, activePdf.pageCount);
        if (ruled.length > 0) {
          const target = dir === 1
            ? ruled.find((p) => p > page)
            : [...ruled].reverse().find((p) => p < page);
          if (target) {
            setPage(target);
            return;
          }
        }
        if (dir === -1 && page > 1) setPage(page - 1);
        else if (dir === 1 && page < activePdf.pageCount) setPage(page + 1);
        return;
      }

      // Page nav with left/right when no signature is being edited.
      // Arrow keys move signature otherwise.
      if (!activePdf) return;
      const cfg = activePdf.config;
      const onCurrentPage =
        cfg.signatureId &&
        ruleIncludesPage(cfg.pageRule, page, activePdf.pageCount);

      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        if (!onCurrentPage) {
          if (e.repeat) return;
          e.preventDefault();
          if (e.key === "ArrowLeft" && page > 1) setPage(page - 1);
          if (e.key === "ArrowRight" && page < activePdf.pageCount) setPage(page + 1);
          return;
        }
      }

      if (
        e.key === "ArrowLeft" ||
        e.key === "ArrowRight" ||
        e.key === "ArrowUp" ||
        e.key === "ArrowDown"
      ) {
        const eff = effectiveRef.current;
        // Nothing to nudge on a page that isn't signed.
        if (!onCurrentPage || !eff || eff.kind === "skip") return;
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
        const dy = e.key === "ArrowDown" ? -step : e.key === "ArrowUp" ? step : 0;
        // Holding the key coalesces into one undo step.
        onPlacementChange(
          {
            x: clamp(eff.x + dx, 0, eff.pageWidth),
            y: clamp(eff.y + dy, 0, eff.pageHeight)
          },
          { historyDebounce: true }
        );
        return;
      }

      if (e.key.toLowerCase() === "r") {
        // Don't steal Ctrl/Cmd+R — the user hits it to reload the page.
        if (meta) return;
        const eff = effectiveRef.current;
        if (!onCurrentPage || !eff || eff.kind === "skip") return;
        e.preventDefault();
        onPlacementChange(
          { rotation: normalizeAngle(eff.rotation + (e.shiftKey ? -90 : 90)) },
          { flushHistory: true }
        );
        return;
      }

      if (e.key === "Backspace" || e.key === "Delete") {
        if (cfg.signatureId) {
          e.preventDefault();
          onConfigChange({ signatureId: null }, { flushHistory: true });
        }
        return;
      }
    }

    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    activePdf,
    confirmApplyAll,
    handleSignDownload,
    helpOpen,
    managerOpen,
    onConfigChange,
    onPlacementChange,
    page,
    signProgress,
    state.pdfs,
    state.activePdfId
  ]);

  // ----- Derived flags for top bar -----
  const canApplyAll = !!activePdf && state.pdfs.length > 1 && activePdf.config.configured && !activePdf.encrypted;
  // A PDF only counts as signable if its page rule actually resolves to at
  // least one page. Otherwise pdfSigner ships the original bytes unchanged
  // but reports "1 PDF signed" — silent failure where the user gets back an
  // unsigned file but a green toast.
  const signableCount = state.pdfs.filter(
    (p) =>
      p.config.configured &&
      !p.encrypted &&
      pagesForRule(p.config.pageRule, p.pageCount).length > 0
  ).length;
  // canSign also gates while a signing batch is running so the topbar
  // button blocks repeat presses.
  const canSign = !!activeSignature && signableCount > 0 && !signProgress;
  // Autofirma firma sólo el PDF activo: no requiere haber configurado el
  // sello visual (la firma criptográfica vale por sí sola en eIDAS),
  // sólo que el PDF esté abierto y no esté protegido por contraseña.
  // Mismo gating que el flujo visual: sin firma activa o sin PDF
  // configurado no hay nada que mandar a Autofirma como rúbrica.
  const canAutofirma =
    !!activePdf &&
    !activePdf.encrypted &&
    !!activeSignature &&
    signableCount > 0 &&
    !signProgress &&
    autofirmaStage === null;
  const canUndoNow = !!activePdf && canUndo(activePdf.id);
  const canRedoNow = !!activePdf && canRedo(activePdf.id);

  const handleUndo = () => {
    if (!activePdf) return;
    const prev = undo(activePdf.id, activePdf.config);
    if (prev) dispatch({ type: "replaceConfig", pdfId: activePdf.id, config: prev });
  };
  const handleRedo = () => {
    if (!activePdf) return;
    const next = redo(activePdf.id, activePdf.config);
    if (next) dispatch({ type: "replaceConfig", pdfId: activePdf.id, config: next });
  };

  let applyAllReason: string | undefined;
  if (!canApplyAll) {
    if (state.pdfs.length <= 1) {
      applyAllReason =
        locale === "es"
          ? "Necesitas al menos dos PDFs en la lista."
          : "You need at least two PDFs in the list.";
    } else if (!activePdf || activePdf.encrypted) {
      applyAllReason =
        locale === "es"
          ? "Selecciona un PDF no protegido como referencia."
          : "Select a non-protected PDF as the source.";
    } else {
      applyAllReason =
        locale === "es"
          ? "Configura primero la firma en el PDF actual."
          : "Configure the signature on the current PDF first.";
    }
  }
  let signReason: string | undefined;
  if (!canSign) {
    if (!activeSignature) {
      signReason =
        locale === "es"
          ? "Selecciona o crea una firma primero."
          : "Pick or create a signature first.";
    } else {
      signReason =
        locale === "es"
          ? "Configura al menos un PDF (mueve la firma sobre la página)."
          : "Configure at least one PDF (place the signature on the page).";
    }
  }
  let autofirmaReason: string | undefined;
  if (!canAutofirma) {
    if (autofirmaStage !== null || signProgress) {
      autofirmaReason = undefined;
    } else if (!activePdf) {
      autofirmaReason = t(locale, "autofirma.disabled.noPdf");
    } else if (activePdf.encrypted) {
      autofirmaReason = t(locale, "autofirma.disabled.encrypted");
    } else if (!activeSignature) {
      autofirmaReason =
        locale === "es"
          ? "Selecciona o crea una firma primero."
          : "Pick or create a signature first.";
    } else {
      autofirmaReason =
        locale === "es"
          ? "Configura el PDF (mueve la firma sobre la página)."
          : "Configure the PDF (place the signature on the page).";
    }
  }

  return (
    <div className={styles.shell}>
      <Topbar
        locale={locale}
        signatures={state.signatures}
        activeSignatureId={state.activeSignatureId}
        canApplyAll={canApplyAll}
        canSign={canSign}
        canAutofirma={canAutofirma}
        pdfsCount={state.pdfs.length}
        signableCount={signableCount}
        leftCollapsed={leftCollapsed}
        rightCollapsed={rightCollapsed}
        canUndo={canUndoNow}
        canRedo={canRedoNow}
        onToggleLeft={() => {
          setLeftCollapsed((v) => !v);
          if (compact) setRightCollapsed(true);
        }}
        onToggleRight={() => {
          setRightCollapsed((v) => !v);
          if (compact) setLeftCollapsed(true);
        }}
        onUndo={handleUndo}
        onRedo={handleRedo}
        onOpenHelp={() => setHelpOpen(true)}
        applyAllReason={applyAllReason}
        signReason={signReason}
        autofirmaReason={autofirmaReason}
        onSelectSignature={(id) => dispatch({ type: "setActiveSignature", id })}
        onCreateNew={() => {
          setManagerInitialTab("create");
          setManagerOpen(true);
        }}
        onOpenManager={() => {
          setManagerInitialTab(state.signatures.length > 0 ? "saved" : "create");
          setManagerOpen(true);
        }}
        onApplyAll={() => setConfirmApplyAll(true)}
        onSignDownload={handleSignDownload}
        onAutofirmaSign={handleAutofirmaSign}
      />
      <div
        className={[
          styles.body,
          leftCollapsed && styles.bodyLeftCollapsed,
          rightCollapsed && styles.bodyRightCollapsed
        ]
          .filter(Boolean)
          .join(" ")}
      >
        {compact && (!leftCollapsed || !rightCollapsed) && (
          <div
            className={styles.drawerBackdrop}
            onClick={() => {
              setLeftCollapsed(true);
              setRightCollapsed(true);
            }}
          />
        )}
        <aside className={styles.left}>
          <PdfList
            locale={locale}
            pdfs={state.pdfs}
            activePdfId={state.activePdfId}
            loading={loadingPdfs}
            hasSignatures={state.signatures.length > 0}
            onAdd={handleAddFiles}
            onRemove={handleRemovePdf}
            onClear={handleClearPdfs}
            onSelect={handleSelectPdf}
            onReorder={handleReorderPdf}
            onCreateSignature={() => {
              setManagerInitialTab("create");
              setManagerOpen(true);
            }}
          />
        </aside>
        <main className={styles.center}>
          <div className={styles.viewerWrap}>
            <PdfViewer
              locale={locale}
              pdf={activePdf}
              signature={
                activePdf && activePdf.config.signatureId
                  ? state.signatures.find((s) => s.id === activePdf.config.signatureId) ?? null
                  : activeSignature
              }
              page={page}
              customKeywords={customKeywords}
              onPageChange={setPage}
              onConfigChange={onConfigChange}
              onPageOverrideChange={onPageOverrideChange}
              onEffectiveChange={handleEffectiveChange}
              registerEncrypted={handleRegisterEncrypted}
              onNeedSignature={() => {
                setManagerInitialTab(
                  state.signatures.length > 0 ? "saved" : "create"
                );
                setManagerOpen(true);
              }}
            />
          </div>
          {activePdf && activePdf.pageCount > 0 && !activePdf.encrypted && (
            <div className={styles.paginationBar}>
              <Pagination
                locale={locale}
                page={page}
                totalPages={activePdf.pageCount}
                onChange={setPage}
              />
            </div>
          )}
        </main>
        <aside className={styles.right}>
          <SignaturePanel
            locale={locale}
            pdf={activePdf}
            signature={
              activePdf && activePdf.config.signatureId
                ? state.signatures.find((s) => s.id === activePdf.config.signatureId) ?? null
                : activeSignature
            }
            page={page}
            effective={effective}
            onPlacementChange={onPlacementChange}
            onResetPage={() =>
              onPageOverrideChange(page, null, { flushHistory: true })
            }
            customKeywords={customKeywords}
            onCustomKeywordsChange={handleCustomKeywordsChange}
            onConfigChange={onConfigChange}
            onClearAllPageOverrides={() => {
              if (!activePdf) return;
              pushHistory(activePdf.id, activePdf.config, false);
              dispatch({ type: "clearAllPageOverrides", pdfId: activePdf.id });
              flushHistory(activePdf.id);
            }}
            onOpenManager={() => {
              setManagerInitialTab(state.signatures.length > 0 ? "saved" : "create");
              setManagerOpen(true);
            }}
          />
        </aside>
      </div>

      <SignatureManager
        locale={locale}
        open={managerOpen}
        signatures={state.signatures}
        activeSignatureId={state.activeSignatureId}
        initialTab={managerInitialTab}
        onClose={() => setManagerOpen(false)}
        onSave={(sig) => {
          dispatch({ type: "addSignature", signature: sig });
          pushToast("success", t(locale, "toast.signatureSaved"));
          setManagerOpen(false);
        }}
        onUpdate={(sig) => {
          dispatch({ type: "updateSignature", signature: sig });
          pushToast("success", t(locale, "toast.signatureUpdated"));
          setManagerOpen(false);
        }}
        onDelete={(id) => {
          const orphaned = state.pdfs.filter(
            (p) => p.config.signatureId === id
          ).length;
          dispatch({ type: "deleteSignature", id });
          pushToast("info", t(locale, "toast.signatureDeleted"));
          if (orphaned > 0) {
            pushToast(
              "info",
              locale === "es"
                ? orphaned === 1
                  ? "1 PDF perdió su firma asignada"
                  : `${orphaned} PDFs perdieron su firma asignada`
                : orphaned === 1
                  ? "1 PDF lost its assigned signature"
                  : `${orphaned} PDFs lost their assigned signature`
            );
          }
        }}
        onActivate={(id) => dispatch({ type: "setActiveSignature", id })}
        onRename={(id, name) => dispatch({ type: "renameSignature", id, name })}
      />

      <ConfirmDialog
        open={confirmApplyAll}
        title={t(locale, "topbar.applyAllConfirmTitle")}
        description={t(locale, "topbar.applyAllConfirmText")}
        confirmLabel={t(locale, "topbar.applyAllConfirmOk")}
        cancelLabel={t(locale, "common.cancel")}
        onCancel={() => setConfirmApplyAll(false)}
        onConfirm={() => {
          setConfirmApplyAll(false);
          handleApplyAll();
        }}
      />

      {signProgress && (
        <div className={styles.progressOverlay} role="status" aria-live="polite">
          <div className={styles.progressBox}>
            <p className={styles.progressLabel}>
              {cancelRequested
                ? t(locale, "sign.cancelling")
                : signProgress.label}
            </p>
            <div className={styles.progressTrack}>
              <div
                className={styles.progressFill}
                style={{
                  width: `${(signProgress.current / Math.max(1, signProgress.total)) * 100}%`
                }}
              />
            </div>
            <button
              type="button"
              className={styles.progressCancel}
              onClick={handleCancelSign}
              disabled={cancelRequested}
            >
              {t(locale, "sign.cancel")}
            </button>
          </div>
        </div>
      )}

      {autofirmaStage !== null && (
        <div className={styles.progressOverlay} role="status" aria-live="polite">
          <div className={styles.progressBox}>
            <p className={styles.progressLabel}>
              {t(locale, "autofirma.progress.signing")}
            </p>
            <p className={styles.progressHint}>
              {t(locale, "autofirma.progress.hint")}
            </p>
          </div>
        </div>
      )}

      {globalDragOver && (
        <div className={styles.dropOverlay} aria-hidden="true">
          <div className={styles.dropOverlayInner}>
            <p className={styles.dropOverlayTitle}>
              {locale === "es" ? "Suelta tus PDFs aquí" : "Drop your PDFs here"}
            </p>
            <p className={styles.dropOverlaySub}>
              {locale === "es"
                ? "Solo PDF · Múltiples archivos"
                : "PDF only · Multiple files"}
            </p>
          </div>
        </div>
      )}

      <HelpDialog
        open={helpOpen}
        locale={locale}
        onClose={() => setHelpOpen(false)}
      />

      <ToastStack toasts={toasts} locale={locale} onDismiss={dismissToast} />
    </div>
  );
}
