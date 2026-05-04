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
  PdfConfig,
  PdfDocEntry,
  Signature,
  ToastMessage
} from "./lib/types";
import { t } from "./lib/i18n";
import {
  QuotaError,
  getActiveSignatureId,
  getCustomKeywords,
  getSignatures,
  saveCustomKeywords,
  saveSignatures,
  setActiveSignatureId
} from "./lib/storage";
import {
  EncryptedPdfError,
  CorruptPdfError,
  disposeAllPdfDocuments,
  disposePdfDocument,
  probePdf
} from "./lib/pdfRenderer";
import {
  signPdf,
  suggestSignedFileName,
  todayStamp,
  downloadBlob
} from "./lib/pdfSigner";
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
import { clamp } from "./lib/geometry";
import {
  type TextAnchor,
  findAnchorsOnPage,
  getKeywordsFor,
  placeAtAnchor,
  placementForCustomMatch
} from "./lib/textAnchors";

const MAX_FILE_BYTES = 50 * 1024 * 1024;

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
  | { type: "applyConfigToAll"; sourceId: string }
  | { type: "setSignatures"; signatures: Signature[] }
  | { type: "addSignature"; signature: Signature }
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
        activePdfId: state.activePdfId ?? action.pdfs.find((p) => !p.encrypted)?.id ?? null
      };
    }
    case "removePdf": {
      const pdfs = state.pdfs.filter((p) => p.id !== action.id);
      const activePdfId =
        state.activePdfId === action.id
          ? pdfs.find((p) => !p.encrypted)?.id ?? pdfs[0]?.id ?? null
          : state.activePdfId;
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
                  configured: true
                }
              }
        )
      };
    }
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
    case "deleteSignature": {
      const signatures = state.signatures.filter((s) => s.id !== action.id);
      const activeSignatureId =
        state.activeSignatureId === action.id ? null : state.activeSignatureId;
      return { ...state, signatures, activeSignatureId };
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
    configured: !!defaultSignatureId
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
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [viewportTooSmall, setViewportTooSmall] = useState(false);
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
      setToasts((cur) => [...cur, { id, kind, text, action }]);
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
    if (active) dispatch({ type: "setActiveSignature", id: active });
    if (kws.length) setCustomKeywords(kws);
  }, []);

  // ----- Persist custom keywords -----
  useEffect(() => {
    saveCustomKeywords(customKeywords);
  }, [customKeywords]);

  // ----- Persist signatures + active id -----
  useEffect(() => {
    try {
      saveSignatures(state.signatures);
    } catch (err) {
      if (err instanceof QuotaError) {
        pushToast("error", t(locale, "toast.quotaExceeded"));
      }
    }
  }, [state.signatures, locale, pushToast]);

  useEffect(() => {
    setActiveSignatureId(state.activeSignatureId);
  }, [state.activeSignatureId]);

  // When the active signature changes, propagate to the active pdf and
  // recompute the height from the new aspect ratio so the image is not
  // stretched/squashed when swapping a wide signature for a tall one.
  // Also mark the PDF as configured: picking a signature globally means
  // the user is intent on signing, so the default placement should be
  // enough to put the PDF in the sign batch without an extra "drag the
  // signature once" step.
  useEffect(() => {
    if (!activePdf || !state.activeSignatureId) return;
    if (activePdf.config.signatureId === state.activeSignatureId) return;
    const newSig = state.signatures.find(
      (s) => s.id === state.activeSignatureId
    );
    if (!newSig) return;
    const newHeight = activePdf.config.width * newSig.aspectRatio;
    dispatch({
      type: "patchConfig",
      pdfId: activePdf.id,
      patch: {
        signatureId: state.activeSignatureId,
        height: newHeight
      },
      markConfigured: true
    });
  }, [state.activeSignatureId, activePdf?.id, state.signatures]); // eslint-disable-line react-hooks/exhaustive-deps

  // When the active PDF changes, open it on the first page that will
  // actually be signed under its current rule, so the user sees the
  // signature placement straight away instead of an empty first page.
  useEffect(() => {
    if (!activePdf) {
      setPage(1);
      return;
    }
    const pages = pagesForRule(activePdf.config.pageRule, activePdf.pageCount);
    setPage(pages[0] ?? 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePdf?.id]);

  // ----- Viewport size guard -----
  useLayoutEffect(() => {
    function check() {
      setViewportTooSmall(window.innerWidth < 1024);
    }
    check();
    window.addEventListener("resize", check);
    return () => window.removeEventListener("resize", check);
  }, []);

  // ----- beforeunload guard when PDFs are loaded -----
  useEffect(() => {
    function onBefore(e: BeforeUnloadEvent) {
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
      const autoAnchorPromises: Promise<boolean>[] = [];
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
            sigForDefault?.aspectRatio ?? 0.4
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
          // Auto-anchor: if there's an active signature and the first page
          // has a recognizable signature label (e.g., "Firma del operador"),
          // place the signature below it as the default. The user can still
          // tweak afterwards.
          if (entry && !entry.encrypted && sigForDefault) {
            const entryForAnchor = entry;
            const sigForAnchor = sigForDefault;
            autoAnchorPromises.push(
              (async () => {
                try {
                  const max = Math.min(entryForAnchor.pageCount, 20);
                  const lastPage = entryForAnchor.pageCount;
                  // Walk last → first: signatures usually live near the end,
                  // so a header that repeats on every page should match the
                  // copy on the final page.
                  let foundAnchor: TextAnchor | null = null;
                  let foundPage = 0;
                  for (let p = lastPage; p >= Math.max(1, lastPage - max + 1); p--) {
                    const anchors = await findAnchorsOnPage(
                      entryForAnchor.id,
                      entryForAnchor.arrayBuffer,
                      p,
                      [
                        ...getKeywordsFor(locale),
                        ...customKeywords.map((k) => k.text)
                      ],
                      1
                    );
                    if (anchors.length > 0) {
                      foundAnchor = anchors[0];
                      foundPage = p;
                      break;
                    }
                  }
                  if (!foundAnchor) return false;
                  const sigW = entryForAnchor.config.width;
                  const sigH = entryForAnchor.config.height;
                  // Honour the placement the user picked for this custom
                  // keyword; fall back to the auto below/above heuristic
                  // for preset keywords.
                  const userPlacement = placementForCustomMatch(
                    foundAnchor,
                    customKeywords
                  );
                  let placement: "below" | "above" | "right";
                  if (userPlacement) {
                    placement = userPlacement;
                  } else {
                    const margin = 6;
                    const wantBelow = foundAnchor.y - margin - sigH / 2;
                    placement = wantBelow - sigH / 2 < 0 ? "above" : "below";
                  }
                  const { x, y } = placeAtAnchor(
                    foundAnchor,
                    sigW,
                    sigH,
                    placement
                  );
                  // Make sure the rule actually fires on the matched page.
                  // Default rule is "last", which is correct when the match
                  // is on the final page; otherwise, switch to that page.
                  const willSign = ruleIncludesPage(
                    entryForAnchor.config.pageRule,
                    foundPage,
                    entryForAnchor.pageCount
                  );
                  const rulePatch = willSign
                    ? {}
                    : {
                        pageRule: {
                          kind: "custom" as const,
                          expression: String(foundPage)
                        }
                      };
                  dispatch({
                    type: "patchConfig",
                    pdfId: entryForAnchor.id,
                    patch: {
                      x,
                      y,
                      signatureId: sigForAnchor.id,
                      ...rulePatch
                    },
                    markConfigured: true
                  });
                  return true;
                } catch {
                  return false;
                }
              })()
            );
          }
        }
      }
      setLoadingPdfs(null);
      if (autoAnchorPromises.length > 0) {
        const results = await Promise.all(autoAnchorPromises);
        const placed = results.filter(Boolean).length;
        if (placed > 0) {
          pushToast(
            "info",
            placed === 1
              ? t(locale, "toast.autoPlacedOne")
              : t(locale, "toast.autoPlaced", { n: placed })
          );
        }
      }
    },
    [activeSignature, locale, pushToast, customKeywords]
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

  // ----- Stable list-handlers (used by memoized PdfItem) -----
  const handleSelectPdf = useCallback((id: string) => {
    dispatch({ type: "selectPdf", id });
  }, []);
  const handleReorderPdf = useCallback((fromId: string, toId: string) => {
    dispatch({ type: "reorderPdf", fromId, toId });
  }, []);

  // ----- Apply to all -----
  const handleApplyAll = useCallback(() => {
    if (!activePdf || state.pdfs.length <= 1) return;
    dispatch({ type: "applyConfigToAll", sourceId: activePdf.id });
    const otherCount = state.pdfs.filter(
      (p) => p.id !== activePdf.id && !p.encrypted
    ).length;
    pushToast(
      "success",
      t(locale, "toast.appliedAll", { n: otherCount })
    );
  }, [activePdf, state.pdfs, pushToast, locale]);

  // ----- Custom keywords: on add, jump to the matching page and place -----
  const handleCustomKeywordsChange = useCallback(
    async (next: CustomKeyword[]) => {
      const added = next.find(
        (k) => !customKeywords.some((c) => c.text === k.text)
      );
      setCustomKeywords(next);
      if (!added) return;
      if (!activePdf || activePdf.encrypted) return;
      const cfg = activePdf.config;
      const pages = Math.min(activePdf.pageCount, 20);
      for (let p = 1; p <= pages; p++) {
        let found: Awaited<ReturnType<typeof findAnchorsOnPage>>;
        try {
          found = await findAnchorsOnPage(
            activePdf.id,
            activePdf.arrayBuffer,
            p,
            [added.text],
            1
          );
        } catch {
          continue;
        }
        if (found.length === 0) continue;
        const a = found[0];
        const { x, y } = placeAtAnchor(
          a,
          cfg.width,
          cfg.height,
          added.placement
        );
        dispatch({
          type: "patchConfig",
          pdfId: activePdf.id,
          patch: { x, y },
          markConfigured: true
        });
        if (p !== page) setPage(p);
        pushToast(
          "info",
          t(locale, "toast.customAnchorPlaced", { page: p })
        );
        return;
      }
      pushToast(
        "info",
        t(locale, "toast.customAnchorNotFound", { kw: added.text })
      );
    },
    [customKeywords, activePdf, page, locale, pushToast]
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
    const candidates = state.pdfs.filter((p) => p.config.configured && !p.encrypted);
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
      for (const file of ok) {
        zip.file(suggestSignedFileName(file.name), file.bytes);
      }
      const blob = await zip.generateAsync({ type: "blob" });
      downloadBlob(blob, `firmados-${todayStamp()}.zip`);
    }
    setSignProgress(null);
    signingRef.current = false;
    cancelSignRef.current = false;
    setCancelRequested(false);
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
  }, [activeSignature, state.pdfs, state.signatures, pushToast, locale]);

  // ----- Keyboard shortcuts (only when focus is not in input/textarea) -----
  useEffect(() => {
    function isTypingTarget(el: EventTarget | null): boolean {
      if (!(el instanceof HTMLElement)) return false;
      const tag = el.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
      if (el.isContentEditable) return true;
      return false;
    }

    function onKey(e: KeyboardEvent) {
      if (isTypingTarget(e.target)) return;
      if (signProgress) return;

      const meta = e.metaKey || e.ctrlKey;

      // Ctrl/Cmd + Z (undo) / Shift+Z (redo)
      if (meta && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (!activePdf) return;
        if (e.shiftKey) {
          if (canRedo(activePdf.id)) {
            const next = redo(activePdf.id, activePdf.config);
            if (next) dispatch({ type: "replaceConfig", pdfId: activePdf.id, config: next });
          }
        } else {
          if (canUndo(activePdf.id)) {
            const prev = undo(activePdf.id, activePdf.config);
            if (prev) dispatch({ type: "replaceConfig", pdfId: activePdf.id, config: prev });
          }
        }
        return;
      }
      if (meta && e.key.toLowerCase() === "y") {
        e.preventDefault();
        if (!activePdf) return;
        if (canRedo(activePdf.id)) {
          const next = redo(activePdf.id, activePdf.config);
          if (next) dispatch({ type: "replaceConfig", pdfId: activePdf.id, config: next });
        }
        return;
      }

      // Ctrl/Cmd + A : apply to all (with confirm)
      if (meta && e.key.toLowerCase() === "a") {
        e.preventDefault();
        if (state.pdfs.length > 1 && activePdf?.config.configured) {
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

      if (e.key === "PageUp") {
        e.preventDefault();
        if (activePdf && page > 1) setPage(page - 1);
        return;
      }
      if (e.key === "PageDown") {
        e.preventDefault();
        if (activePdf && page < activePdf.pageCount) setPage(page + 1);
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
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        let dx = 0;
        let dy = 0;
        if (e.key === "ArrowLeft") dx = -step;
        if (e.key === "ArrowRight") dx = step;
        if (e.key === "ArrowUp") dy = step;
        if (e.key === "ArrowDown") dy = -step;
        onConfigChange(
          {
            x: clamp(cfg.x + dx, 0, activePdf.firstPageWidth),
            y: clamp(cfg.y + dy, 0, activePdf.firstPageHeight)
          },
          { flushHistory: false }
        );
        flushHistory(activePdf.id);
        return;
      }

      if (e.key.toLowerCase() === "r") {
        e.preventDefault();
        const delta = e.shiftKey ? -90 : 90;
        onConfigChange(
          { rotation: cfg.rotation + delta },
          { flushHistory: true }
        );
        return;
      }

      if (e.key === "Backspace" || e.key === "Delete") {
        e.preventDefault();
        if (cfg.signatureId) {
          onConfigChange({ signatureId: null }, { flushHistory: true });
        }
        return;
      }
    }

    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    activePdf,
    handleSignDownload,
    onConfigChange,
    page,
    signProgress,
    state.pdfs,
    state.activePdfId
  ]);

  // ----- Derived flags for top bar -----
  const canApplyAll = !!activePdf && state.pdfs.length > 1 && activePdf.config.configured && !activePdf.encrypted;
  const signableCount = state.pdfs.filter(
    (p) => p.config.configured && !p.encrypted
  ).length;
  // canSign also gates while a signing batch is running so the topbar
  // button blocks repeat presses.
  const canSign = !!activeSignature && signableCount > 0 && !signProgress;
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

  if (viewportTooSmall) {
    return (
      <div className={styles.tooSmall}>
        <p>{t(locale, "viewer.tooSmall")}</p>
        <p>
          <a href={locale === "es" ? "/es/" : "/en/"}>{t(locale, "topbar.backToSite")}</a>
        </p>
      </div>
    );
  }

  return (
    <div className={styles.shell}>
      <Topbar
        locale={locale}
        signatures={state.signatures}
        activeSignatureId={state.activeSignatureId}
        canApplyAll={canApplyAll}
        canSign={canSign}
        pdfsCount={state.pdfs.length}
        signableCount={signableCount}
        leftCollapsed={leftCollapsed}
        rightCollapsed={rightCollapsed}
        canUndo={canUndoNow}
        canRedo={canRedoNow}
        onToggleLeft={() => setLeftCollapsed((v) => !v)}
        onToggleRight={() => setRightCollapsed((v) => !v)}
        onUndo={handleUndo}
        onRedo={handleRedo}
        onOpenHelp={() => setHelpOpen(true)}
        applyAllReason={applyAllReason}
        signReason={signReason}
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
              registerEncrypted={handleRegisterEncrypted}
            />
          </div>
          <div className={styles.paginationBar}>
            {activePdf && activePdf.pageCount > 0 && !activePdf.encrypted && (
              <Pagination
                locale={locale}
                page={page}
                totalPages={activePdf.pageCount}
                onChange={setPage}
              />
            )}
          </div>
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
            customKeywords={customKeywords}
            onCustomKeywordsChange={handleCustomKeywordsChange}
            onConfigChange={onConfigChange}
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
        }}
        onDelete={(id) => {
          dispatch({ type: "deleteSignature", id });
          pushToast("info", t(locale, "toast.signatureDeleted"));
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
