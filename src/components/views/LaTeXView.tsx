import React, { useEffect, useRef, useCallback } from 'react';
import * as Y from 'yjs';
import { isTauri, resolveCompileBackend } from '../../api';
import { Awareness } from 'y-protocols/awareness';
import { yCollab } from 'y-codemirror.next';
import { guardRemoteAwareness } from '../../p2p/peerIdentity';
import { api } from '../../api';
import type { CompileError } from '../../api';
import { getCompilationService } from '../../compiler/CompilationService';
import {
  useAppStore,
  EDITOR_WIDTH_RANGE, FILE_TREE_WIDTH_RANGE, LOGS_HEIGHT_RANGE, PREVIEW_ZOOM_RANGE,
} from '../../store/useAppStore';
import { Resizer } from '../Resizer';
import { SyncClient } from '../../collab/SyncClient';
import { texRoomId } from '../../collab/workspaceApi';
import { authToken, canWrite } from '../../api/projects';
import { fileBackend, DEFAULT_FILES } from '../../editor/projectFiles';
import { editSource } from '../../editor/commands';
import { enableCitationLinks } from '../../editor/citationLinks';
import { richTextMode } from '../../editor/visual/richText';
import 'katex/dist/katex.min.css';
import { EditorToolbar } from '../latex/EditorToolbar';
import { DocumentSettingsPanel } from '../latex/DocumentSettingsPanel';
import { PresenceBar } from '../latex/PresenceBar';
import { EngineStatusIndicator } from '../latex/EngineStatusIndicator';
import { CompileLogPanel } from '../latex/CompileLogPanel';
import { PreviewPlaceholder } from '../latex/PreviewPlaceholder';
import { publishCompiledPdf } from '../latex/nativePdf';
import { matchProjectFile, useSyncTex } from '../latex/useSyncTex';
import { ShareDialog } from '../share/ShareDialog';
import { SecureShareDialog } from '../share/SecureShareDialog';
import { capabilityKind, useSecureLinkStore } from '../../p2p/linkStore';
import { useSecureSession } from '../../p2p/useSecureSession';
import { selfHosted } from '../../p2p/config';
import { ProjectSwitcher } from '../latex/ProjectSwitcher';
import { CompiledPDFViewer, type CompiledPDFViewerHandle } from '../CompiledPDFViewer';
import { CitationSourceDialog } from '../latex/CitationSourceDialog';
import { CitationDraftPicker } from '../latex/CitationDraftPicker';
import { citationUses, findCitationDrafts, type CitationDraftLocation } from '../latex/citationDrafts';
import { readCitationReferences, resolveCitationSources, type CitationSource } from '../latex/citationSources';
import {
  EditorView, keymap, lineNumbers, highlightActiveLineGutter,
  drawSelection, dropCursor, rectangularSelection, highlightActiveLine,
} from '@codemirror/view';
import { Compartment, EditorState } from '@codemirror/state';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import {
  indentOnInput, syntaxHighlighting,
  bracketMatching, foldGutter, foldKeymap, indentUnit,
} from '@codemirror/language';
import { oneDarkHighlightStyle } from '@codemirror/theme-one-dark';
import { closeBrackets, closeBracketsKeymap, autocompletion, completionKeymap } from '@codemirror/autocomplete';
import { searchKeymap } from '@codemirror/search';
import { lintKeymap } from '@codemirror/lint';
import { StreamLanguage } from '@codemirror/language';
import { stex } from '@codemirror/legacy-modes/mode/stex';

/** Predefined palette for user cursor colors (hue-shifted, accessible on both
 * dark and light backgrounds). Each entry has a saturated color for the cursor
 * line and a lighter variant for selection highlighting. */
const USER_COLORS = [
  { color: '#30bced', colorLight: '#30bced33' },
  { color: '#6eeb83', colorLight: '#6eeb8333' },
  { color: '#ffbc42', colorLight: '#ffbc4233' },
  { color: '#e84855', colorLight: '#e8485533' },
  { color: '#8b5cf6', colorLight: '#8b5cf633' },
  { color: '#ec4899', colorLight: '#ec489933' },
  { color: '#14b8a6', colorLight: '#14b8a633' },
  { color: '#f97316', colorLight: '#f9731633' },
];

/** Derive a stable cursor color from a display name via simple hash. */
function nameToColor(name: string): { color: string; colorLight: string } {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = name.charCodeAt(i) + ((hash << 5) - hash);
  }
  const idx = Math.abs(hash) % USER_COLORS.length;
  return USER_COLORS[idx];
}

const LATEX_COMPLETIONS = [
  { label: '\\section{}', type: 'keyword' },
  { label: '\\subsection{}', type: 'keyword' },
  { label: '\\cite{}', type: 'function', detail: 'Citation' },
  { label: '\\ref{}', type: 'function' },
  { label: '\\label{}', type: 'function' },
  { label: '\\textbf{}', type: 'function' },
  { label: '\\textit{}', type: 'function' },
  { label: '\\begin{figure}', type: 'keyword' },
  { label: '\\begin{table}', type: 'keyword' },
  { label: '\\begin{equation}', type: 'keyword' },
  { label: '\\footnote{}', type: 'function' },
  { label: '\\printbibliography', type: 'keyword' },
  { label: '\\maketitle', type: 'keyword' },
  { label: '\\tableofcontents', type: 'keyword' },
];

function latexAC(ctx: any) {
  const word = ctx.matchBefore(/\\[\w]*/);
  if (!word || (word.from === word.to && !ctx.explicit)) return null;
  const citCompletions = useAppStore.getState().citations.map(c => ({
    label: `\\cite{${c.bibtexKey}}`, type: 'function', detail: `${c.author}, ${c.year}`,
  }));
  return { from: word.from, options: [...LATEX_COMPLETIONS, ...citCompletions] };
}

export function LaTeXView({ citationDraftTarget, onCitationDraftHandled }: {
  citationDraftTarget?: CitationDraftLocation | null;
  onCitationDraftHandled?: () => void;
}) {
  const {
    editorContent, setEditorContent,
    isCompiling, compileErrors,
    rawCompileLog,
    activeTexProject, setActiveTexProject,
    texProjects, createTexProject,
    isLoading,
    collabWorkspaceId, collabToken, collabServerUrl, collabDisplayName,
    collabStatus, setCollabStatus,
    compiledPdfPath,
    compiledPdfBlobUrl, compiledPdfProjectId, compiledCitationReferences,
    citations, documents, highlights,
    engineState, engineError, engineProgress, useNativePdflatex,
    centerMode, setCenterMode,
    editorWidth, setEditorWidth,
    fileTreeWidth, setFileTreeWidth,
    logsHeight, setLogsHeight,
    previewZoom, setPreviewZoom,
    zoomMode, setZoomMode,
    editorMode, setEditorMode,
    activeSharedProjectId, sharedProjectRole,
    shareDialogOpen, setShareDialogOpen,
    ensureServerProject, isPublishing,
  } = useAppStore();

  // Which engine a compile goes to, decided in one place (#82). The
  // in-browser engine's lifecycle (init on mount, its status indicator,
  // every `engineState` gate below) only applies when it is the backend in
  // use. On desktop with native pdflatex it is not, and it never loads
  // (#35), so gating on it disabled a compile that works.
  const wasmActive = resolveCompileBackend(isTauri, useNativePdflatex) === 'wasm';
  const recompileDisabled = isCompiling
    || (wasmActive && engineState !== 'ready' && engineState !== 'unloaded');
  const cleanDisabled = isCompiling
    || (wasmActive && (engineState === 'loading' || engineState === 'unloaded'));

  const shareableProjectId = activeSharedProjectId;
  const [shareError, setShareError] = React.useState<string | null>(null);

  // Secure links (#92): a local project shared through an end-to-end
  // encrypted room. A server project (opened through the account-based
  // share flow) keeps its own sync, and the two never apply to the same
  // project at once.
  const secureRecord = useSecureLinkStore(s => (activeTexProject ? s.links[activeTexProject.id] : undefined));
  const secureActive = !!secureRecord && !activeSharedProjectId && !!activeTexProject;
  const { session: secureSession, snapshot: secureSnapshot } = useSecureSession(
    secureActive ? activeTexProject!.id : null,
    secureActive ? secureRecord : undefined,
  );
  // In a member room (#107) the role comes from the owner's list and can
  // change, so the session decides; it stays read-only until the relay has
  // admitted this device, and after the owner removes it.
  const secureKind = capabilityKind(secureRecord);
  const secureViewOnly = secureActive && (secureKind === 'view'
    || (secureKind === 'member' && !secureSnapshot?.canWrite));
  const secureDenied = secureActive ? secureSnapshot?.denied ?? null : null;
  const [secureDialogOpen, setSecureDialogOpen] = React.useState(false);

  // Files come from the server for a shared/published project and from
  // local storage otherwise. A document opened through a share link has no
  // local copy at all, so reading locally would show the wrong file.
  const files = React.useMemo(
    () => fileBackend(activeSharedProjectId, activeTexProject?.id ?? null),
    [activeSharedProjectId, activeTexProject?.id],
  );
  const filesRef = useRef(files);
  const [initialFileBackend, setInitialFileBackend] = React.useState<typeof files>(null);
  useEffect(() => { filesRef.current = files; }, [files]);

  // The desktop build produces a real PDF file path; the browser WASM compile
  // produces a blob URL. Offer the download action when either is available.
  // The store holds one compiled PDF, for whichever project was built last,
  // so it only counts when that is the project on screen: otherwise the
  // button opened another document's PDF (#83).
  const pdfIsForActiveProject = !!activeTexProject && compiledPdfProjectId === activeTexProject.id;
  const citationSources = React.useMemo(() => pdfIsForActiveProject && compiledCitationReferences
    ? resolveCitationSources(compiledCitationReferences, citations, documents, highlights)
    : new Map<string, CitationSource>(), [pdfIsForActiveProject, compiledCitationReferences, citations, documents, highlights]);
  const citationLabels = React.useMemo(() => new Map<string, string>(Array.from(citationSources, ([key, source]) => [
    key, source.highlight ? `${source.document.title}, page ${source.highlight.page}` : source.document.title,
  ])), [citationSources]);
  const [openCitation, setOpenCitation] = React.useState<{ key: string; pdfUrl: string | null } | null>(null);
  const [findingCitationDraft, setFindingCitationDraft] = React.useState(false);
  const [draftJump, setDraftJump] = React.useState(citationDraftTarget ?? null);
  const [draftJumpFailed, setDraftJumpFailed] = React.useState(false);
  const [citationLinkCheck, setCitationLinkCheck] = React.useState<{ pdfUrl: string; available: boolean } | null>(null);
  const [citationLinkErrorUrl, setCitationLinkErrorUrl] = React.useState<string | null>(null);
  const activeCitationSource = openCitation && openCitation.pdfUrl === compiledPdfBlobUrl
    ? citationSources.get(openCitation.key) : undefined;
  const handleOpenCitation = useCallback((key: string) => {
    setOpenCitation({ key, pdfUrl: compiledPdfBlobUrl });
  }, [compiledPdfBlobUrl]);
  const handleCitationLinksAvailable = useCallback((available: boolean) => {
    if (!compiledPdfBlobUrl) return;
    setCitationLinkCheck({ pdfUrl: compiledPdfBlobUrl, available });
  }, [compiledPdfBlobUrl]);
  const canOpenPdf = pdfIsForActiveProject
    && ((!!compiledPdfPath && isTauri) || !!compiledPdfBlobUrl);

  // compile_latex returns the real path to main.pdf on desktop; in the browser
  // a blob URL is available after a successful WASM compilation.
  const handleDownloadPdf = useCallback(async () => {
    const state = useAppStore.getState();
    try {
      if (isTauri && state.compiledPdfPath) {
        const { openPath } = await import('@tauri-apps/plugin-opener');
        await openPath(state.compiledPdfPath);
      } else if (state.compiledPdfBlobUrl) {
        // Browser download via a temporary anchor element
        const projectName = state.activeTexProject?.name ?? 'document';
        const a = document.createElement('a');
        a.href = state.compiledPdfBlobUrl;
        a.download = `${projectName}.pdf`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      }
    } catch (e) {
      console.error('Could not download compiled PDF:', e);
    }
  }, []);

  const [projectFileList, setProjectFileList] = React.useState<string[]>(['main.tex', 'references.bib']);
  const [activeFile, setActiveFile] = React.useState(citationDraftTarget?.file ?? 'main.tex');
  const [fileTreeOpen, setFileTreeOpen] = React.useState(() => window.innerWidth > 1100);
  useEffect(() => {
    const compact = window.matchMedia?.('(max-width: 1100px)');
    if (!compact) return;
    const onChange = (event: MediaQueryListEvent) => setFileTreeOpen(!event.matches);
    compact.addEventListener('change', onChange);
    return () => compact.removeEventListener('change', onChange);
  }, []);
  const [showLogs, setShowLogs] = React.useState(false);
  const [creatingFile, setCreatingFile] = React.useState(false);
  const [newFileName, setNewFileName] = React.useState('');
  const [newFileError, setNewFileError] = React.useState<string | null>(null);
  const [docSettingsOpen, setDocSettingsOpen] = React.useState(false);
  /**
   * Whether a compilation has actually run in this session.
   *
   * The preview pane and both toasts key off this. Without it there is no
   * way to tell "no errors because it compiled cleanly" from "no errors
   * because nothing has been compiled", and the UI previously read the
   * second as the first.
   */
  // Held per project: a compile of one project says nothing about another,
  // and the store's errors and PDF are a single slot shared by all of them
  // (#83).
  const [attemptedProjectId, setAttemptedProjectId] = React.useState<string | null>(null);
  const compileAttempted = attemptedProjectId !== null
    && attemptedProjectId === activeTexProject?.id;
  // The compile result lists warnings alongside errors. Only an entry of
  // type 'error' means the compile failed; counting warnings as failures
  // reported "2 errors" and withheld the PDF for a document that built
  // fine (#83).
  const realErrors = compileErrors.filter(e => e.type === 'error');

  // Whether the toolbar's Ready / "N errors" label has something true to
  // report: the engine being ready for the in-browser backend, a finished
  // compile for the native one (#82).
  const statusReady = wasmActive ? engineState === 'ready' : compileAttempted;
  const splitRef = useRef<HTMLDivElement>(null);
  const editorPaneRef = useRef<HTMLDivElement>(null);
  const previewPaneRef = useRef<HTMLDivElement>(null);
  const pdfViewerRef = useRef<CompiledPDFViewerHandle>(null);
  const syncTex = useSyncTex(activeTexProject?.id ?? null);
  const forwardSearchRef = useRef<() => void>(() => {});

  const editorRef    = useRef<HTMLDivElement>(null);
  const viewRef      = useRef<EditorView | null>(null);
  const activeTexProjectRef = useRef(activeTexProject);
  const activeFileRef = useRef(activeFile);
  const collabCompartmentRef = useRef(new Compartment());
  const visualCompartmentRef = useRef(new Compartment());
  const readOnlyCompartmentRef = useRef(new Compartment());
  const collabActiveRef = useRef(false);
  const syncClientRef = useRef<SyncClient | null>(null);
  // Held in state, not a ref, so PresenceBar re-subscribes when the room
  // changes (switching file or project rebuilds the awareness instance).
  const [awareness, setAwareness] = React.useState<Awareness | null>(null);

  /** Stable accessor so toolbar callbacks reach the live EditorView without
   * re-rendering every time the editor is recreated. */
  const getView = useCallback(() => viewRef.current, []);

  /** Applies a pure source rewrite from the settings panel as a minimal
   * transaction, so collaborators' cursors and concurrent edits survive. */
  const editDocumentSource = useCallback((fn: (src: string) => string) => {
    const view = viewRef.current;
    if (view) editSource(view, fn);
  }, []);

  useEffect(() => { activeTexProjectRef.current = activeTexProject; }, [activeTexProject]);

  // Switching project drops the previous project's compile outcome. Its
  // errors, log and "compiled" state would otherwise be shown against a
  // document they do not describe (#83). The PDF itself is left in the store,
  // tagged with its project, and the viewer hides it until that project is
  // active again.
  const lastProjectIdRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const id = activeTexProject?.id ?? null;
    const previous = lastProjectIdRef.current;
    lastProjectIdRef.current = id;
    if (previous === undefined || previous === id) return;
    setAttemptedProjectId(null);
    const store = useAppStore.getState();
    store.setCompileErrors([]);
    store.setRawCompileLog('');
  }, [activeTexProject?.id]);
  useEffect(() => { activeFileRef.current = activeFile; }, [activeFile]);

  // Initialize or load project once data is ready
  useEffect(() => {
    if (isLoading) return;
    if (texProjects.length === 0) {
      createTexProject('Untitled').then(p => setActiveTexProject(p)).catch(console.error);
    } else if (!activeTexProject) {
      setActiveTexProject(texProjects[0]);
    }
  }, [isLoading]); // eslint-disable-line react-hooks/exhaustive-deps

  // Auto-initialize the WASM compilation engine in the background on mount.
  // The service updates engineState in the Zustand store, which drives the
  // EngineStatusIndicator UI. Errors are handled by the service internally.
  // Only when that engine is the active backend: on desktop with native
  // pdflatex, starting it produced a guaranteed failure and a toolbar error
  // about an engine the app was not going to use (#82).
  useEffect(() => {
    if (!wasmActive) return;
    getCompilationService().initialize().catch(() => {
      // Error state is handled by the service via the store
    });
  }, [wasmActive]);

  // When the open project changes, load its file list + initial content.
  useEffect(() => {
    if (!files) return;
    let cancelled = false;
    const initialFile = citationDraftTarget?.projectId === activeTexProject?.id && citationDraftTarget
      ? citationDraftTarget.file : 'main.tex';
    files.list()
      .then(list => {
        if (!cancelled) setProjectFileList(list.length > 0 ? list : DEFAULT_FILES);
      })
      .catch(() => {});
    files.read(initialFile)
      .then(content => {
        if (cancelled) return;
        // Collab binding owns the doc's content once active for this file
        // (see the sync effect below) — a plain-text replace here would
        // fight with the Y.Text driving the same CodeMirror instance.
        if (viewRef.current && !collabActiveRef.current) {
          const len = viewRef.current.state.doc.length;
          viewRef.current.dispatch({ changes: { from: 0, to: len, insert: content } });
        }
        setInitialFileBackend(files);
      })
      .catch(() => {});
    setActiveFile(initialFile);
    return () => { cancelled = true; };
  }, [files]); // eslint-disable-line react-hooks/exhaustive-deps

  // Pointer position → pane size. Each of these is handed to a <Resizer>,
  // which owns the pointer capture and clamping; they only do the geometry.
  const editorWidthFromPointer = useCallback((clientX: number) => {
    const rect = splitRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return EDITOR_WIDTH_RANGE.default;
    return ((clientX - rect.left) / rect.width) * 100;
  }, []);

  const fileTreeWidthFromPointer = useCallback((clientX: number) => clientX, []);

  const logsHeightFromPointer = useCallback((_clientX: number, clientY: number) => {
    const rect = editorPaneRef.current?.getBoundingClientRect();
    if (!rect) return LOGS_HEIGHT_RANGE.default;
    return rect.bottom - clientY;
  }, []);

  // The viewer does the fitting: it is the one that knows the page sizes,
  // read from the PDF, and its own scrollport width. This used to be worked
  // out here from a paper size guessed out of the open file's source, at
  // 1 px per point against pages drawn at 1.5, so a fitted page was 150% of
  // the pane (#84). A no-op while there is no PDF or the pane is hidden.
  const fitToWidth = useCallback(() => {
    pdfViewerRef.current?.fitToWidth();
  }, []);

  /** Refit only while the user hasn't taken manual control of the zoom. */
  const refitIfAuto = useCallback(() => {
    if (useAppStore.getState().zoomMode === 'fit') fitToWidth();
  }, [fitToWidth]);

  const zoomBy = useCallback((delta: number) => {
    setZoomMode('manual');
    // A fitted zoom is fractional; step from it in whole percents.
    const current = useAppStore.getState().previewZoom;
    setPreviewZoom(Math.max(PREVIEW_ZOOM_RANGE.min, Math.min(PREVIEW_ZOOM_RANGE.max, Math.round(current + delta))));
  }, [setPreviewZoom, setZoomMode]);

  const handleFitToWidth = useCallback(() => {
    setZoomMode('fit');
    fitToWidth();
  }, [fitToWidth, setZoomMode]);

  // Refit on layout changes that aren't a live drag. Drags call refitIfAuto
  // once on release instead, via each Resizer's onCommit — recomputing zoom
  // on every pointermove made dragging visibly stutter.
  // The document-settings panel takes its width out of the same split, so
  // it counts. A change of page size is handled by the viewer itself when
  // the rebuilt PDF loads.
  React.useLayoutEffect(() => {
    refitIfAuto();
  }, [fileTreeOpen, centerMode, docSettingsOpen, refitIfAuto]);

  useEffect(() => {
    window.addEventListener('resize', refitIfAuto);
    return () => window.removeEventListener('resize', refitIfAuto);
  }, [refitIfAuto]);

  // The editor pane is display:none'd rather than unmounted in preview-only
  // mode, so CodeMirror's cached geometry is stale when it comes back.
  useEffect(() => {
    if (centerMode !== 'pdf') viewRef.current?.requestMeasure();
  }, [centerMode, editorWidth]);

  /**
   * Opens the share dialog, registering the document with the server first
   * if it only exists locally. Without this step there is no project id to
   * hang membership off, so nothing could be shared.
   */
  /** Every file's content, with the open file taken from the editor rather
   * than the last save, so a collaborator opens what is actually on screen. */
  const collectFiles = useCallback(async () => {
    const files: Record<string, string> = {};
    const liveText = viewRef.current?.state.doc.toString();
    for (const name of projectFileList) {
      if (name === activeFileRef.current && liveText !== undefined) {
        files[name] = liveText;
      } else {
        files[name] = await filesRef.current?.read(name).catch(() => '') ?? '';
      }
    }
    return files;
  }, [projectFileList]);

  const handleShare = useCallback(async () => {
    setShareError(null);
    try {
      if (!useAppStore.getState().activeSharedProjectId) {
        await ensureServerProject(await collectFiles());
      }
      setShareDialogOpen(true);
    } catch (e) {
      setShareError(e instanceof Error ? e.message : String(e));
    }
  }, [ensureServerProject, collectFiles, setShareDialogOpen]);

  const handleCreateFile = async () => {
    const project = activeTexProjectRef.current;
    const name = newFileName.trim();
    if (!project || !name) return;
    try {
      const backend = filesRef.current;
      if (!backend) return;
      const created = await backend.create(name);
      // In a secure room the file has to be registered for collaborators to
      // see it at all (#92).
      secureSession?.addFile(created, '');
      const list = await backend.list().catch(() => [] as string[]);
      if (list.length) setProjectFileList(list);
      setCreatingFile(false);
      setNewFileName('');
      setNewFileError(null);
      switchFile(created);
    } catch (e) {
      setNewFileError(String(e).replace(/^Error:\s*/, ''));
    }
  };

  const switchFile = async (newFile: string) => {
    if (newFile === activeFile) return;
    const backend = filesRef.current;
    // When collaboration is active, the binding effect (keyed on activeFile)
    // takes over loading/binding content for newFile via its own room; a
    // manual dispatch here would race it.
    const collabWillHandle = collabActiveRef.current;
    if (viewRef.current && backend) {
      const currentContent = viewRef.current.state.doc.toString();
      await backend.save(activeFileRef.current, currentContent).catch(() => {});
      if (activeFileRef.current === 'main.tex') setEditorContent(currentContent);

      if (!collabWillHandle) {
        const newContent = await backend.read(newFile).catch(() => '');
        viewRef.current.dispatch({
          changes: { from: 0, to: currentContent.length, insert: newContent },
        });
      }
    }
    setActiveFile(newFile);
  };

  const jumpToCitation = async (target: CitationDraftLocation) => {
    setFindingCitationDraft(false);
    setOpenCitation(null);
    setDraftJumpFailed(false);
    if (centerMode === 'pdf') setCenterMode('split');
    setEditorMode('code');
    await switchFile(target.file);
    setDraftJump(target);
  };

  useEffect(() => {
    const view = viewRef.current;
    if (!draftJump || !activeTexProject || draftJump.projectId !== activeTexProject.id
      || !view || initialFileBackend !== files || draftJump.file !== activeFile
      || centerMode === 'pdf' || editorMode !== 'code') return;
    const candidates = citationUses(view.state.doc.toString(), new Set([draftJump.key]), activeTexProject, activeFile);
    const exact = candidates.find(value => value.from === draftJump.from && value.excerpt === draftJump.excerpt);
    const match = exact ?? (candidates.length === 1 ? candidates[0] : null);
    if (!match) return;
    view.dispatch({
      selection: { anchor: match.from, head: match.to },
      effects: EditorView.scrollIntoView(match.from, { y: 'center' }),
    });
    view.focus();
    setDraftJump(null);
    onCitationDraftHandled?.();
  }, [draftJump, activeTexProject, activeFile, files, initialFileBackend, editorContent, centerMode, editorMode, onCitationDraftHandled]);

  useEffect(() => {
    if (!draftJump) return;
    const timeout = window.setTimeout(() => {
      setDraftJump(null);
      setDraftJumpFailed(true);
      onCitationDraftHandled?.();
    }, 3500);
    return () => window.clearTimeout(timeout);
  }, [draftJump, onCitationDraftHandled]);

  // Real compilation, through whichever backend the API layer selects.
  // `clean` first discards what the previous compile left behind.
  const runCompile = useCallback(async (clean: boolean) => {
    const project = activeTexProjectRef.current;
    // Without a project there are no files to compile. There used to be a
    // regex "preview compile" here that reported success regardless; saying
    // nothing is more accurate than saying something false.
    if (!project) return;

    const store = useAppStore.getState();
    // One compile at a time, counted from the click. The flag used to be
    // set only after the save below, so until that resolved the button was
    // still enabled and a second click ran a second pdflatex over the first.
    if (store.isCompiling) return;
    const native = resolveCompileBackend(isTauri, store.useNativePdflatex) === 'native';
    store.setIsCompiling(true);
    store.setCompileErrors([]);

    const content = viewRef.current?.state.doc.toString() ?? '';
    const backend = filesRef.current;
    await backend?.save(activeFileRef.current, content).catch(() => {});
    const references = await readCitationReferences(backend, store.citations);

    let errors: CompileError[];
    try {
      if (clean) {
        if (native) {
          // Really remove the root file's .aux/.bbl/.toc/... from the
          // project directory. This used to clear only the in-browser
          // engine's cache, a no-op for pdflatex, and then compile against
          // the same stale files (#83).
          await api.cleanTexAux(project.id);
        } else {
          // Discard cached aux files for this project. That cache belongs to
          // the in-browser engine (#82).
          await getCompilationService().cleanCompile(project.id);
        }
      }
      const result = await api.compileLatex(project.id);
      errors = result.errors;
      // Warnings come back in the same list and are not a failed compile
      // (#83): a document that still has an undefined reference has a PDF.
      if (!errors.some(e => e.type === 'error')) {
        store.setCompiledPdfPath(result.pdfPath);
        store.setCompiledContentText(content);
        // The in-browser engine publishes its own blob URL. A native
        // compile only returns a path, so load the bytes into the store for
        // the preview pane; without this it kept saying "Not compiled yet"
        // next to the "Compiled" toast (#83).
        if (native && result.pdfPath) {
          try {
            await publishCompiledPdf(project.id);
          } catch (e) {
            // The compile worked but there is nothing to show for it.
            // Reporting it as an error keeps the success toast away.
            const reason = e instanceof Error ? e.message : String(e);
            errors = [{
              line: 0,
              message: `Compiled, but the PDF could not be loaded into the preview: ${reason}`,
              type: 'error',
            }, ...errors];
          }
        }
        const compiled = useAppStore.getState();
        if (compiled.compiledPdfProjectId === project.id && compiled.compiledPdfBlobUrl
          && compiled.compiledPdfBlobUrl !== store.compiledPdfBlobUrl && references.size > 0) {
          // A concurrent bibliography edit must not make a previous PDF point at a new source.
          const currentReferences = await readCitationReferences(backend, store.citations);
          for (const [key, id] of references) {
            if (currentReferences.get(key) !== id) references.delete(key);
          }
          if (useAppStore.getState().compiledPdfBlobUrl === compiled.compiledPdfBlobUrl) {
            useAppStore.setState({ compiledCitationReferences: references });
          }
        }
      }
    } catch (e) {
      errors = [{ line: 0, message: e instanceof Error ? e.message : String(e), type: 'error' }];
    }

    store.setIsCompiling(false);
    // The user may have switched project while this ran. The result then
    // describes a document that is no longer on screen, so it is not
    // reported against the one that is.
    if (activeTexProjectRef.current?.id === project.id) {
      store.setCompileErrors(errors);
      setAttemptedProjectId(project.id);
      // A failed compile opens the log. The toolbar count and the toast say
      // that something went wrong; the panel is where the line numbers and
      // the rest of the errors are, and it used to stay shut (#83).
      // Warnings alone do not open it: the document built.
      if (errors.some(e => e.type === 'error')) setShowLogs(true);
    }
  }, []);

  const handleRecompile = useCallback(() => runCompile(false), [runCompile]);

  // Clean compile: discard aux files and run a full recompilation
  const handleCleanCompile = useCallback(() => runCompile(true), [runCompile]);

  // Forward search (Source -> PDF) via Rust papyr-core SyncTeX WASM (#2).
  const handleForwardSearch = useCallback(() => {
    const view = viewRef.current;
    if (!view || !syncTex.available) return;
    const cursorLine = view.state.doc.lineAt(view.state.selection.main.head).number;
    const hit = syncTex.forwardSearch(activeFileRef.current, cursorLine);
    if (!hit) return;
    if (useAppStore.getState().centerMode === 'editor') {
      useAppStore.getState().setCenterMode('split');
    }
    pdfViewerRef.current?.scrollToLocation(hit);
  }, [syncTex]);
  forwardSearchRef.current = handleForwardSearch;

  // Inverse search (PDF -> Source) via Rust papyr-core SyncTeX WASM (#2).
  const projectFileListRef = useRef(projectFileList);
  projectFileListRef.current = projectFileList;
  const handleInverseSearch = useCallback(async (page: number, xPt: number, yPt: number) => {
    const hit = syncTex.inverseSearch(page, xPt, yPt);
    if (!hit) return;
    const targetFile = matchProjectFile(hit.file, projectFileListRef.current);
    if (targetFile && targetFile !== activeFileRef.current) {
      await switchFile(targetFile);
    }
    if (useAppStore.getState().centerMode === 'pdf') {
      useAppStore.getState().setCenterMode('split');
    }
    const view = viewRef.current;
    if (!view) return;
    const clampedLine = Math.max(1, Math.min(hit.line, view.state.doc.lines));
    const lineInfo = view.state.doc.line(clampedLine);
    view.dispatch({
      selection: { anchor: lineInfo.from },
      effects: EditorView.scrollIntoView(lineInfo.from, { y: 'center' }),
    });
    view.focus();
  }, [syncTex]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!editorRef.current || viewRef.current) return;

    const state = EditorState.create({
      doc: editorContent,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        foldGutter(),
        drawSelection(),
        dropCursor(),
        EditorState.allowMultipleSelections.of(true),
        indentOnInput(),
        syntaxHighlighting(oneDarkHighlightStyle, { fallback: true }),
        bracketMatching(),
        closeBrackets(),
        autocompletion({ override: [latexAC] }),
        rectangularSelection(),
        highlightActiveLine(),
        history(),
        StreamLanguage.define(stex),
        indentUnit.of('  '),
        collabCompartmentRef.current.of([]),
        visualCompartmentRef.current.of([]),
        readOnlyCompartmentRef.current.of([]),
        keymap.of([
          {
            key: 'Mod-Shift-j',
            run: () => {
              forwardSearchRef.current();
              return true;
            },
          },
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...searchKeymap,
          ...historyKeymap,
          ...foldKeymap,
          ...completionKeymap,
          ...lintKeymap,
          indentWithTab,
        ]),
        EditorView.updateListener.of(update => {
          if (!update.docChanged) return;
          // Typing no longer triggers anything that claims to compile. The
          // debounce here used to run the regex preview on every keystroke,
          // which is what kept the success toast permanently lit.
          setEditorContent(update.state.doc.toString());
        }),
        EditorView.theme({
          '&': { height: '100%', fontSize: '13px', background: 'var(--surface-container-lowest)' },
          '.cm-scroller': { overflow: 'auto', fontFamily: 'var(--font-mono)' },
          '.cm-content': { padding: '16px 0', caretColor: 'var(--accent)' },
          '.cm-line': { padding: '0 20px', lineHeight: '1.7' },
          '.cm-gutters': {
            background: 'var(--surface-container-low)',
            border: 'none',
            borderRight: '1px solid var(--outline-variant)',
            color: 'var(--outline)',
            minWidth: '40px',
            paddingRight: '8px',
          },
          '.cm-activeLineGutter': { background: 'var(--surface-container)', color: 'var(--secondary)' },
          '.cm-activeLine': { background: 'rgba(38,65,96,0.03)' },
          '.cm-selectionBackground': { background: 'rgba(38,65,96,0.12) !important' },
          '&.cm-focused .cm-selectionBackground': { background: 'rgba(38,65,96,0.15) !important' },
          '.cm-cursor': { borderLeftColor: 'var(--accent)' },
          '.cm-foldGutter': { width: '12px' },
        }),
      ],
    });

    const view = new EditorView({ state, parent: editorRef.current });
    viewRef.current = view;

    (window as any).__papyrInsert = (text: string) => {
      const { from } = view.state.selection.main;
      view.dispatch({
        changes: { from, insert: text },
        selection: { anchor: from + text.length },
      });
      view.focus();
    };

    return () => {
      syncClientRef.current?.destroy();
      syncClientRef.current = null;
      collabActiveRef.current = false;
      view.destroy();
      viewRef.current = null;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Read-only access ────────────────────────────────────────
  // Reflects the role the server granted, so a viewer sees a document they
  // plainly cannot type into rather than edits that vanish on refresh. This
  // is presentation only — the Durable Object drops write frames from
  // read-only peers, and that is what actually enforces it.
  // A view link is read-only by cryptography: nothing typed here could be
  // signed, and peers drop what is not signed (#92). Locking the editor says
  // so plainly instead of letting edits pile up that no one will receive.
  const readOnly = (sharedProjectRole !== null && !canWrite(sharedProjectRole)) || secureViewOnly;
  const rootFile = activeTexProject?.rootFile ?? 'main.tex';
  const showCitationLinkHelp = citationLabels.size > 0 && citationLinkCheck?.pdfUrl === compiledPdfBlobUrl
    && !citationLinkCheck.available && !isCompiling;
  const citationLinkError = compiledPdfBlobUrl !== null && citationLinkErrorUrl === compiledPdfBlobUrl;
  const handleEnableCitationLinks = () => {
    if (readOnly || isCompiling) return;
    if (activeFile !== rootFile) {
      void switchFile(rootFile);
      return;
    }
    const view = viewRef.current;
    const updated = view && enableCitationLinks(view.state.doc.toString());
    if (!view || updated === null) {
      setCitationLinkErrorUrl(compiledPdfBlobUrl);
      return;
    }
    setCitationLinkErrorUrl(null);
    editSource(view, () => updated);
    void runCompile(false);
  };
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: readOnlyCompartmentRef.current.reconfigure(
        readOnly ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : [],
      ),
    });
  }, [readOnly]);

  // ── Visual mode ─────────────────────────────────────────────
  // A compartment reconfigure, not a document rewrite: the buffer stays
  // byte-identical LaTeX, so the collab binding and undo history survive
  // the toggle untouched.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: visualCompartmentRef.current.reconfigure(
        editorMode === 'visual' ? richTextMode() : [],
      ),
    });
  }, [editorMode]);

  // ── Collaboration binding ───────────────────────────────────
  // Opt-in: only takes effect once a workspace is joined (collabWorkspaceId
  // + collabToken set via Settings). Until then this effect is a no-op and
  // the editor behaves exactly as it did before collab existed.
  useEffect(() => {
    const view = viewRef.current;
    const project = activeTexProject;
    // A shared project connects as the signed-in user (or as the guest a
    // share link minted); the legacy workspace path is the fallback until a
    // project has been created server-side.
    const sharedId = activeSharedProjectId;
    const sessionToken = authToken();

    const unbind = () => {
      syncClientRef.current?.destroy();
      syncClientRef.current = null;
      collabActiveRef.current = false;
      setAwareness(null);
      if (view) {
        view.dispatch({ effects: collabCompartmentRef.current.reconfigure([]) });
      }
    };

    // A secure-link project is bound by the effect below. This one stays
    // out of the way, without touching the compartment that one fills.
    if (secureActive) return;

    const roomProjectId = sharedId ?? (collabWorkspaceId && project ? project.id : null);
    const token = sharedId ? sessionToken : collabToken;
    if (!view || !roomProjectId || !token) {
      unbind();
      return;
    }

    const ydoc = new Y.Doc();
    const ytext = ydoc.getText('content');
    const awareness = new Awareness(ydoc);
    // Remote peers' colours end up in a style attribute (#101).
    guardRemoteAwareness(awareness);
    setAwareness(awareness);
    // Generate a deterministic color from the display name for cursor rendering
    const userColor = nameToColor(collabDisplayName || 'Anonymous');
    awareness.setLocalStateField('user', {
      name: collabDisplayName || 'Anonymous',
      color: userColor.color,
      colorLight: userColor.colorLight,
    });

    const roomId = texRoomId(roomProjectId, activeFile);
    const client = new SyncClient({
      serverUrl: collabServerUrl,
      roomId,
      token,
      doc: ydoc,
      awareness,
      onStatusChange: setCollabStatus,
    });

    syncClientRef.current = client;
    collabActiveRef.current = true;
    client.connect();

    view.dispatch({ effects: collabCompartmentRef.current.reconfigure(yCollab(ytext, awareness)) });

    // A brand-new room has no history to replay, so give any in-flight
    // replay a moment to arrive before deciding this file's room is empty
    // and seeding it from the on-disk copy. If the room already has
    // content, the replayed update wins and this is a no-op.
    // Seed from the backend that owns *this* project — the server copy for a
    // shared document, local storage for a local one. Reading from local
    // storage while connected to a shared room would push this machine's
    // copy of main.tex into someone else's document.
    const backend = fileBackend(sharedId, project?.id ?? null);
    // A read-only peer must never seed: their write would be dropped by the
    // server anyway, and attempting it is how an empty room ends up looking
    // like a failed load.
    const maySeed = !!backend && (sharedProjectRole === null || canWrite(sharedProjectRole));
    const seedTimer = setTimeout(() => {
      if (ytext.length > 0 || !maySeed) return;
      backend.read(activeFile).then(seedContent => {
        if (ytext.length === 0 && seedContent) {
          ytext.insert(0, seedContent);
        }
      }).catch(() => {});
    }, 400);

    return () => {
      clearTimeout(seedTimer);
      unbind();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTexProject?.id, activeFile, activeSharedProjectId, collabWorkspaceId, collabToken, collabServerUrl, secureActive]);

  // -- Secure-link binding (#92) -----------------------------------
  // One session per project (it outlives file switches); this binds the open
  // file's text in it to the editor.
  useEffect(() => {
    const view = viewRef.current;
    const session = secureSession;
    if (!view || !session) return;
    const ytext = session.text(activeFile);
    const { awareness } = session;
    const userColor = nameToColor(collabDisplayName || 'Anonymous');
    awareness.setLocalStateField('user', {
      name: collabDisplayName || 'Anonymous',
      color: userColor.color,
      colorLight: userColor.colorLight,
    });

    // Show the room's text before binding. The binding only carries changes
    // from here on, so a buffer still holding the local file would sit next
    // to the room's copy of it, unreconciled.
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: ytext.toString() } });
    collabActiveRef.current = true;
    setAwareness(awareness);
    view.dispatch({ effects: collabCompartmentRef.current.reconfigure(yCollab(ytext, awareness)) });

    // The sharer's own files that the room lacks (made before sharing, or on
    // another device) are added once the room's history is in. A joined
    // project never does this: its local files only mirror the room.
    let cancelled = false;
    const joined = useSecureLinkStore.getState().links[session.projectId]?.joined;
    if (session.canWrite && !joined) {
      session.whenSynced().then(async () => {
        if (cancelled || session.hasFile(activeFile)) return;
        const content = ytext.length > 0 ? '' : await filesRef.current?.read(activeFile).catch(() => '') ?? '';
        if (!cancelled) session.addFile(activeFile, content);
      });
    }

    return () => {
      cancelled = true;
      collabActiveRef.current = false;
      setAwareness(null);
      viewRef.current?.dispatch({ effects: collabCompartmentRef.current.reconfigure([]) });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [secureSession, activeFile]);

  // Files collaborators add show up in the file list. Their content reaches
  // local storage through the session's mirror.
  const secureFiles = secureSnapshot?.files;
  useEffect(() => {
    if (!secureFiles?.length) return;
    setProjectFileList(prev => {
      const merged = Array.from(new Set([...prev, ...secureFiles]));
      return merged.length === prev.length ? prev : merged;
    });
  }, [secureFiles]);

  return (
    <div className="latex-view" style={{ flexDirection: 'row' }}>

      {/* File Tree Panel */}
      {fileTreeOpen && (
        <div id="latex-file-outline" className="latex-file-outline" style={{ width: fileTreeWidth }}>
          <ProjectSwitcher localName={activeTexProject?.name ?? 'Untitled'} />

          <div style={{ padding: '12px 16px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: 'var(--ghost-border)' }}>
            <span style={{ fontFamily: 'var(--font-headline)', fontSize: 13, fontWeight: 600, color: 'var(--secondary)' }}>File Outline</span>
            <div style={{ display: 'flex', gap: 4 }}>
              <button
                className="icon-action"
                style={{ padding: 2 }}
                title="New file"
                onClick={() => { setNewFileName(''); setNewFileError(null); setCreatingFile(true); }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: 14 }}>note_add</span>
              </button>
            </div>
          </div>
          {creatingFile && (
            <div style={{ padding: '8px 12px', borderBottom: 'var(--ghost-border)' }}>
              <input
                autoFocus
                value={newFileName}
                onChange={e => setNewFileName(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') handleCreateFile();
                  if (e.key === 'Escape') { setCreatingFile(false); setNewFileError(null); }
                }}
                onBlur={() => { if (!newFileName.trim()) { setCreatingFile(false); setNewFileError(null); } }}
                placeholder="chapter2.tex"
                style={{
                  width: '100%', padding: '5px 8px', border: 'var(--ghost-border)',
                  borderRadius: 'var(--r-sm)', background: 'var(--surface-container-lowest)',
                  color: 'var(--on-surface)', fontFamily: 'var(--font-mono)', fontSize: 12, outline: 'none',
                }}
              />
              {newFileError && (
                <div style={{ marginTop: 4, fontSize: 11, color: 'var(--error, #b3261e)' }}>{newFileError}</div>
              )}
            </div>
          )}
          <div style={{ flex: 1, overflowY: 'auto', padding: '8px 0' }}>
            {projectFileList.map(f => (
              <div
                key={f}
                style={{
                  padding: '6px 14px', display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer',
                  background: activeFile === f ? 'rgba(59, 130, 246, 0.2)' : 'transparent',
                  borderLeft: activeFile === f ? '2px solid var(--accent-strong)' : '2px solid transparent',
                  color: activeFile === f ? '#ffffff' : 'var(--on-surface-variant)',
                  fontFamily: 'var(--font-label)', fontSize: 12, fontWeight: activeFile === f ? 600 : 400,
                }}
                onClick={() => switchFile(f)}
              >
                <span className="material-symbols-outlined" style={{ fontSize: 14, color: activeFile === f ? 'var(--accent)' : 'var(--secondary)' }}>
                  {f.endsWith('.tex') ? 'description' : f.endsWith('.bib') ? 'library_books' : 'folder'}
                </span>
                {f}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Sidebar Resizer */}
      {fileTreeOpen && (
        <Resizer
          orientation="vertical"
          label="Resize file outline"
          value={fileTreeWidth}
          min={FILE_TREE_WIDTH_RANGE.min}
          max={FILE_TREE_WIDTH_RANGE.max}
          step={16}
          resetValue={FILE_TREE_WIDTH_RANGE.default}
          computeValue={fileTreeWidthFromPointer}
          onChange={setFileTreeWidth}
          onCommit={refitIfAuto}
        />
      )}

      {/* Main Area */}
      <div className="latex-main" style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        {/* File tabs + Recompile */}
        <div className="latex-editor-header">
          <button
            className="icon-action"
            onClick={() => setFileTreeOpen(open => !open)}
            aria-label="File outline"
            aria-expanded={fileTreeOpen}
            aria-controls={fileTreeOpen ? 'latex-file-outline' : undefined}
            title={fileTreeOpen ? 'Hide file outline' : 'Show file outline'}
          >
            <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: 16 }}>
              {fileTreeOpen ? 'keyboard_double_arrow_left' : 'keyboard_double_arrow_right'}
            </span>
          </button>

          <div className="latex-file-tabs">
            {projectFileList.map(f => (
              <button
                key={f}
                className={`latex-file-tab ${activeFile === f ? 'active' : ''}`}
                onClick={() => switchFile(f)}
              >
                {f}
              </button>
            ))}
            <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center' }}>
              <PresenceBar awareness={awareness} />

              {/* A self-hosted build has no accounts, so the account-based
                  Share has nothing to talk to (#92). */}
              {!selfHosted && (
                <button
                  className="share-btn primary latex-share-btn"
                  onClick={handleShare}
                  disabled={!collabToken || isPublishing}
                  title={collabToken
                    ? 'Share this document'
                    : 'Sign in to share this document'}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: 15 }}>person_add</span>
                  {isPublishing ? 'Preparing…' : 'Share'}
                </button>
              )}

              <button
                className={`share-btn latex-share-btn${selfHosted ? ' primary' : ''}`}
                onClick={() => setSecureDialogOpen(true)}
                disabled={!activeTexProject || !!activeSharedProjectId}
                title={activeSharedProjectId
                  ? 'This document is shared through your account'
                  : 'Share with an end-to-end encrypted link'}
              >
                <span className="material-symbols-outlined" style={{ fontSize: 15 }}>lock</span>
                Secure link
              </button>

              {secureActive && (
                <span
                  data-testid="secure-sync-status"
                  title={secureDenied ?? secureSnapshot?.warning ?? 'End-to-end encrypted'}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 4, padding: '4px 10px', whiteSpace: 'nowrap',
                    borderRadius: 'var(--r-full)', fontFamily: 'var(--font-label)', fontSize: 11, fontWeight: 600,
                    color: secureSnapshot?.status === 'connected' ? 'var(--tertiary-fixed)' : secureSnapshot?.status === 'connecting' ? 'var(--on-surface-variant)' : 'var(--on-error-container, #fecaca)',
                    background: 'var(--surface-container-low)',
                  }}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: 13 }}>lock</span>
                  {secureDenied ? 'No access · not receiving changes' : (
                    <>
                      {secureViewOnly ? 'View only · ' : ''}
                      {secureSnapshot?.status === 'connected'
                        ? (secureSnapshot.synced ? 'Synced' : 'Loading…')
                        : secureSnapshot?.status === 'connecting' || !secureSnapshot ? 'Connecting…' : 'Offline'}
                    </>
                  )}
                </span>
              )}

              {/* Part of the room could not be kept on this device (size cap
                  or full storage). Saying "Synced" alone would hide that (#101). */}
              {secureActive && secureSnapshot?.mirrorWarning && (
                <span
                  data-testid="secure-mirror-warning"
                  role="alert"
                  title={secureSnapshot.mirrorWarning}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 4, padding: '4px 10px', whiteSpace: 'nowrap',
                    borderRadius: 'var(--r-full)', fontFamily: 'var(--font-label)', fontSize: 11, fontWeight: 600,
                    color: 'var(--error, #b3261e)', background: 'var(--surface-container-low)',
                  }}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: 13 }}>warning</span>
                  Not all saved here
                </span>
              )}

              {collabWorkspaceId && (
                <span
                  title={`Collaboration: ${collabStatus}`}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 4, padding: '4px 10px',
                    borderRadius: 'var(--r-full)', fontFamily: 'var(--font-label)', fontSize: 11, fontWeight: 600,
                    color: collabStatus === 'connected' ? 'var(--tertiary)' : collabStatus === 'connecting' ? 'var(--secondary)' : 'var(--error, #b3261e)',
                    background: 'var(--surface-container-low)',
                  }}
                >
                  <span
                    style={{
                      width: 6, height: 6, borderRadius: '50%',
                      background: collabStatus === 'connected' ? 'var(--tertiary)' : collabStatus === 'connecting' ? 'var(--secondary)' : 'var(--error, #b3261e)',
                    }}
                  />
                  {collabStatus === 'connected' ? 'Synced' : collabStatus === 'connecting' ? 'Syncing…' : collabStatus === 'error' ? 'Reconnecting…' : 'Offline'}
                </span>
              )}
              <button
                className="btn-clean-compile"
                disabled={cleanDisabled}
                onClick={handleCleanCompile}
                title="Discard cached auxiliary files and recompile from scratch"
                style={{
                  fontSize: 12, padding: '5px 10px',
                  opacity: cleanDisabled ? 0.5 : 1,
                  display: 'flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap',
                  border: 'var(--ghost-border)', borderRadius: 'var(--r-lg)',
                  fontFamily: 'var(--font-label)', color: 'var(--on-surface-variant)',
                  cursor: cleanDisabled ? 'not-allowed' : 'pointer',
                  background: 'transparent',
                }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: 14 }}>
                  delete_sweep
                </span>
                Clean
              </button>
              <button
                onClick={() => setShowLogs(!showLogs)}
                style={{
                  display: 'flex', alignItems: 'center', gap: 4, padding: '5px 10px', whiteSpace: 'nowrap',
                  border: 'var(--ghost-border)', borderRadius: 'var(--r-lg)',
                  fontFamily: 'var(--font-label)', fontSize: 12, color: showLogs ? 'var(--on-primary-fixed)' : 'var(--on-surface-variant)',
                  cursor: 'pointer', background: showLogs ? 'var(--primary-fixed)' : 'transparent',
                }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: 14 }}>analytics</span> Logs
              </button>
            </div>
          </div>
          <button
            className="btn-compile latex-recompile"
            disabled={recompileDisabled}
            onClick={handleRecompile}
          >
            <span
              className="material-symbols-outlined"
              aria-hidden="true"
              style={{ fontSize: 14, fontVariationSettings: "'FILL' 1", animation: isCompiling ? 'spin 1s linear infinite' : 'none' }}
            >
              {isCompiling ? 'sync' : 'play_arrow'}
            </span>
            {isCompiling ? 'Compiling…' : 'Recompile'}
          </button>
        </div>

        {/* Formatting toolbar */}
        <div className="latex-toolbar">
          <EditorToolbar
            getView={getView}
            readOnly={readOnly}
            projectFiles={projectFileList}
            settingsOpen={docSettingsOpen}
            onToggleSettings={() => setDocSettingsOpen(o => !o)}
          />

          <span className="latex-toolbar-label" style={{ marginLeft: 8 }}>
            {/* The indicator reports the in-browser engine, so it is shown
                only when that engine is the backend. With native pdflatex
                the label follows the last compile instead, and says nothing
                until there has been one: "Ready" before any compile would
                be a claim about a TeX installation nobody has checked. */}
            {wasmActive && <EngineStatusIndicator />}
            {statusReady && !isCompiling && realErrors.length > 0 ? (
              <span style={{ color: 'var(--error)' }}>
                ⚠ {realErrors.length} error{realErrors.length > 1 ? 's' : ''}
              </span>
            ) : statusReady && !isCompiling ? (
              <span style={{ color: 'var(--tertiary)', display: 'flex', alignItems: 'center', gap: 4 }}>
                <span className="material-symbols-outlined" style={{ fontSize: 14 }}>check_circle</span>
                Ready
              </span>
            ) : null}
          </span>

          <div className="latex-toolbar-right">
            {/* Code / Visual */}
            <div className="segmented" role="group" aria-label="Editor mode">
              {([
                { mode: 'code', icon: 'data_object', title: 'LaTeX source' },
                { mode: 'visual', icon: 'text_fields', title: 'Visual editor' },
              ] as const).map(({ mode, icon, title }) => (
                <button
                  key={mode}
                  className={`segmented-btn ${editorMode === mode ? 'active' : ''}`}
                  onClick={() => setEditorMode(mode)}
                  title={title}
                  aria-pressed={editorMode === mode}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: 14 }}>{icon}</span>
                </button>
              ))}
            </div>

            {/* Code / Split / Preview */}
            <div className="segmented" role="group" aria-label="Editor layout">
              {([
                { mode: 'editor', icon: 'code', title: 'Code only' },
                { mode: 'split', icon: 'vertical_split', title: 'Split' },
                { mode: 'pdf', icon: 'description', title: 'Preview only' },
              ] as const).map(({ mode, icon, title }) => (
                <button
                  key={mode}
                  className={`segmented-btn ${centerMode === mode ? 'active' : ''}`}
                  onClick={() => setCenterMode(mode)}
                  title={title}
                  aria-pressed={centerMode === mode}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: 14 }}>{icon}</span>
                </button>
              ))}
            </div>

            {/* Fit-to-width zoom is fractional so the page meets the pane to the
                pixel; the readout shows it as a whole percent. */}
            <span style={{ fontFamily: 'var(--font-label)', fontSize: 12, color: 'var(--secondary)' }}>{Math.round(previewZoom)}%</span>
            <button onClick={() => zoomBy(-10)} title="Zoom out" style={{ padding: '3px 6px', border: 'var(--ghost-border)', borderRadius: 'var(--r-sm)', cursor: 'pointer', background: 'transparent', color: 'var(--secondary)', display: 'flex', alignItems: 'center' }}>
              <span className="material-symbols-outlined" style={{ fontSize: 14 }}>zoom_out</span>
            </button>
            <button onClick={() => zoomBy(10)} title="Zoom in" style={{ padding: '3px 6px', border: 'var(--ghost-border)', borderRadius: 'var(--r-sm)', cursor: 'pointer', background: 'transparent', color: 'var(--secondary)', display: 'flex', alignItems: 'center' }}>
              <span className="material-symbols-outlined" style={{ fontSize: 14 }}>zoom_in</span>
            </button>
            <button
              onClick={handleFitToWidth}
              title="Fit to width"
              aria-pressed={zoomMode === 'fit'}
              style={{ padding: '3px 6px', marginLeft: 4, border: 'var(--ghost-border)', borderRadius: 'var(--r-sm)', cursor: 'pointer', background: zoomMode === 'fit' ? 'var(--primary-fixed)' : 'transparent', color: zoomMode === 'fit' ? 'var(--on-primary-fixed)' : 'var(--secondary)', display: 'flex', alignItems: 'center' }}
            >
              <span className="material-symbols-outlined" style={{ fontSize: 14 }}>fit_screen</span>
            </button>
            <button
              data-testid="synctex-forward-btn"
              onClick={handleForwardSearch}
              disabled={!syncTex.available || !canOpenPdf}
              title={syncTex.available && canOpenPdf
                ? 'Jump to cursor in PDF (Ctrl+Shift+J)'
                : 'SyncTeX forward search unavailable for this build'}
              style={{
                padding: '3px 6px', marginLeft: 4, border: 'var(--ghost-border)', borderRadius: 'var(--r-sm)',
                cursor: syncTex.available && canOpenPdf ? 'pointer' : 'not-allowed',
                background: 'transparent', color: 'var(--secondary)', display: 'flex', alignItems: 'center',
                opacity: syncTex.available && canOpenPdf ? 1 : 0.45,
              }}
            >
              <span className="material-symbols-outlined" style={{ fontSize: 14 }}>my_location</span>
            </button>
            <button
              onClick={handleDownloadPdf}
              disabled={!canOpenPdf}
              title={canOpenPdf
                ? 'Download the compiled PDF'
                : 'Compile first to produce a PDF'}
              style={{ marginLeft: 8, display: 'flex', alignItems: 'center', gap: 4, padding: '4px 10px', border: 'var(--ghost-border)', borderRadius: 'var(--r-sm)', cursor: canOpenPdf ? 'pointer' : 'not-allowed', background: 'transparent', color: 'var(--secondary)', fontFamily: 'var(--font-label)', fontSize: 12, opacity: canOpenPdf ? 1 : 0.5 }}
            >
              <span className="material-symbols-outlined" style={{ fontSize: 14 }}>download</span> PDF
            </button>
          </div>
        </div>

        {/* Split: editor + preview. Sizing comes from --editor-w + the
            data-mode rules in index.css, never from an inline width — a
            flex item's basis wins over width, which is what used to make
            dragging this divider a no-op. */}
        <div
          className="latex-split"
          ref={splitRef}
          data-mode={centerMode}
          style={{
            display: 'flex', flex: 1, minHeight: 0, position: 'relative',
            ['--editor-w' as string]: `${editorWidth}%`,
          }}
        >

          {/* Editor Pane */}
          <div
            className="latex-editor-pane"
            ref={editorPaneRef}
            style={{ display: centerMode === 'pdf' ? 'none' : 'flex', flexDirection: 'column' }}
          >
            <div className="editor-pane-body" ref={editorRef} style={{ flex: 1, overflow: 'hidden' }} />

            {/* Logs Pane */}
            {showLogs && (
              <div style={{ height: logsHeight, borderTop: '1px solid var(--outline-variant)', background: 'var(--surface-container)', display: 'flex', flexDirection: 'column', position: 'relative' }}>
                {/* Logs Resizer */}
                <div style={{ position: 'absolute', top: -5, left: 0, right: 0, zIndex: 20 }}>
                  <Resizer
                    orientation="horizontal"
                    label="Resize compilation logs"
                    value={logsHeight}
                    min={LOGS_HEIGHT_RANGE.min}
                    max={LOGS_HEIGHT_RANGE.max}
                    step={16}
                    resetValue={LOGS_HEIGHT_RANGE.default}
                    computeValue={logsHeightFromPointer}
                    onChange={setLogsHeight}
                  />
                </div>
                <CompileLogPanel
                  errors={compileErrors}
                  rawLog={rawCompileLog}
                  getView={getView}
                  onClose={() => setShowLogs(false)}
                />
              </div>
            )}
          </div>

          {docSettingsOpen && (
            <DocumentSettingsPanel
              source={editorContent}
              onEdit={editDocumentSource}
              onClose={() => setDocSettingsOpen(false)}
            />
          )}

          {/* Resizer */}
          {centerMode === 'split' && (
            <Resizer
              orientation="vertical"
              label="Resize editor and preview"
              value={editorWidth}
              min={EDITOR_WIDTH_RANGE.min}
              max={EDITOR_WIDTH_RANGE.max}
              resetValue={EDITOR_WIDTH_RANGE.default}
              computeValue={editorWidthFromPointer}
              onChange={setEditorWidth}
              onCommit={refitIfAuto}
            />
          )}

          {/* Preview Pane */}
          <div
            className="latex-preview-pane"
            ref={previewPaneRef}
            style={{ display: centerMode === 'editor' ? 'none' : 'flex', position: 'relative' }}
          >
            {showCitationLinkHelp && (
              <div className="citation-link-help">
                <p>{citationLinkError
                  ? 'Enable citation links in your root document’s bibliography setup, then recompile.'
                  : 'This build has no clickable citation links.'}</p>
                {!readOnly && !citationLinkError && (
                  <button type="button" className="btn btn-ghost" onClick={handleEnableCitationLinks}>
                    {activeFile === rootFile ? 'Enable citation links' : `Open ${rootFile}`}
                  </button>
                )}
              </div>
            )}
            <div className="latex-preview-content" style={{ height: '100%', overflow: 'hidden', padding: 0 }}>
              <CompiledPDFViewer
                ref={pdfViewerRef}
                // A failed compile leaves the previous PDF in place. Say so,
                // rather than let an old build pass for the current source.
                showingLastGoodBuild={compileAttempted && !isCompiling && realErrors.length > 0}
                onInverseSearch={syncTex.available ? handleInverseSearch : undefined}
                citationSources={citationLabels}
                onCitationClick={handleOpenCitation}
                onCitationLinksAvailable={citationLabels.size > 0 ? handleCitationLinksAvailable : undefined}
              >
                <PreviewPlaceholder
                  // While the in-browser engine is starting or has failed,
                  // a compile cannot succeed, and the pane says why (#35).
                  engine={!wasmActive ? undefined
                    : engineState === 'loading' ? { state: 'loading', progress: engineProgress }
                    : engineState === 'error' ? { state: 'error', message: engineError }
                    : undefined}
                  compiling={isCompiling}
                  failed={compileAttempted && !canOpenPdf}
                  canCompile={!!activeTexProject && !isCompiling}
                  onCompile={handleRecompile}
                  onShowLog={rawCompileLog || compileErrors.length ? () => setShowLogs(true) : undefined}
                />
              </CompiledPDFViewer>
            </div>
            {/* Both toasts require a compilation to have actually run. The
                success one used to render whenever compileErrors was empty,
                which is its state before anything has been compiled — so it
                greeted every user with "Compilation successful" on load. */}
            {!isCompiling && compileAttempted && realErrors.length === 0 && (
              <div className="compile-toast success">
                <span className="material-symbols-outlined" style={{ fontSize: 16, fontVariationSettings: "'FILL' 1" }}>check_circle</span>
                Compiled
              </div>
            )}
            {!isCompiling && compileAttempted && realErrors.length > 0 && (
              <div className="compile-toast error">
                <span className="material-symbols-outlined" style={{ fontSize: 16 }}>error</span>
                {realErrors[0].message}
              </div>
            )}
          </div>
        </div>
      </div>

      {shareError && (
        <div className="compile-toast error" role="alert">
          <span className="material-symbols-outlined" style={{ fontSize: 16 }}>error</span>
          {shareError}
        </div>
      )}

      {activeCitationSource && (
        <CitationSourceDialog key={openCitation?.key} source={activeCitationSource} onDismiss={() => setOpenCitation(null)}
          onOpenDraft={() => setFindingCitationDraft(true)} />
      )}
      {findingCitationDraft && activeCitationSource && activeTexProject && openCitation && (
        <CitationDraftPicker
          load={() => findCitationDrafts(activeTexProject, new Set([openCitation.key]), files, {
            file: activeFileRef.current, source: viewRef.current?.state.doc.toString() ?? '',
          })}
          onChoose={jumpToCitation}
          onDismiss={() => setFindingCitationDraft(false)}
        />
      )}
      {draftJumpFailed && (
        <div className="compile-toast error" role="status">The draft changed before Papyr could open the citation.</div>
      )}

      {secureDialogOpen && activeTexProject && (
        <SecureShareDialog
          projectId={activeTexProject.id}
          projectName={activeTexProject.name}
          collectContents={collectFiles}
          onJoined={project => {
            setActiveTexProject(project);
            setSecureDialogOpen(false);
          }}
          onClose={() => setSecureDialogOpen(false)}
        />
      )}

      {shareDialogOpen && shareableProjectId && (
        <ShareDialog
          projectId={shareableProjectId}
          projectName={activeTexProject?.name ?? 'Untitled'}
          myRole={sharedProjectRole ?? 'owner'}
          onClose={() => setShareDialogOpen(false)}
        />
      )}
    </div>
  );
}
