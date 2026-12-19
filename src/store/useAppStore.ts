import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { api } from '../api';
import type { ParsedZipProject } from '../lib/projectZip';
import type { AiCompleteParams, AIProvider, Citation, CompileError, Document, GoogleUser, Highlight, Note, ProvenanceLink, Synthesis, TexProject } from '../api';
import {
  authToken,
  createProject as createServerProject,
  writeProjectFile as writeServerFile,
  listProjects as listServerProjects,
  getProject as getServerProject,
  renameProject as renameServerProjectApi,
  deleteProject as deleteServerProjectApi,
  type Project as ServerProject,
  type Role,
} from '../api/projects';
import type { SyncStatus } from '../collab/SyncClient';
import { WorkspaceSyncClient } from '../collab/WorkspaceSyncClient';
import { HOSTED_SYNC_URL } from '../lib/hostedService';
import { draftCitationForHighlight, sameCitationPassage } from '../lib/citationSource';
import { forgetSession } from '../p2p/projectSession';
import { useSecureLinkStore } from '../p2p/linkStore';

type CitationSelection = Omit<Highlight, 'id' | 'createdAt' | 'docId' | 'color'>;

// EngineState is defined in src/compiler/types.ts but re-declared here to
// avoid a circular import (the store is imported by the compiler service).
export type EngineState = 'unloaded' | 'loading' | 'ready' | 'compiling' | 'error';

export type { Citation, CompileError, Document, GoogleUser, Highlight, Note, ProvenanceLink, Synthesis, TexProject } from '../api';

/** Below this the notes don't yet contain enough overlap for themes to be
 * meaningful, and the UI says so rather than producing filler. */
export const MIN_NOTES_FOR_SYNTHESIS = 5;

export type AIMode = 'local' | 'cloud';
export type CenterMode = 'pdf' | 'editor' | 'split';
export type ZoomMode = 'fit' | 'manual';
/** 'code' shows raw LaTeX; 'visual' overlays rich-text decorations on the
 * same buffer — it is a rendering choice, never a different document. */
export type EditorMode = 'code' | 'visual';
export type Theme = 'dark' | 'light';

/** Clamps for the LaTeX view's resizable panes. Exported so the view and
 * the store agree on the bounds a drag is allowed to produce. */
export const EDITOR_WIDTH_RANGE = { min: 15, max: 85, default: 50 };
export const FILE_TREE_WIDTH_RANGE = { min: 150, max: 450, default: 220 };
export const LOGS_HEIGHT_RANGE = { min: 80, max: 500, default: 200 };
export const PREVIEW_ZOOM_RANGE = { min: 50, max: 300 };

interface AppState {
  // AI
  aiMode: AIMode; localEndpoint: string; localModel: string; cloudApiKey: string; cloudProvider: AIProvider;
  setAiMode: (m: AIMode) => void; setLocalEndpoint: (url: string) => void; setLocalModel: (model: string) => void;
  setCloudApiKey: (key: string) => void; setCloudProvider: (p: AIProvider) => void;
  /** Resolves the ai_complete arguments for the current provider. Nova is
   * routed through the sync server, so it needs the workspace URL + JWT
   * where the other providers use their own endpoint and API key. */
  aiParamsFor: (prompt: string) => AiCompleteParams;

  // Right tab & Knowledge Graph selection & AI context
  rightTab: string; setRightTab: (t: string) => void;
  activeGraphNodeId: string | null; setActiveGraphNodeId: (id: string | null) => void;
  editorSelection: string; setEditorSelection: (sel: string) => void;
  pendingAiPrompt: string | null; setPendingAiPrompt: (prompt: string | null) => void;

  // Global search (top nav) — filters library, notes and citations
  searchQuery: string; setSearchQuery: (q: string) => void;

  // Data loading
  isLoading: boolean;
  loadAll: () => Promise<void>;

  // Documents
  documents: Document[]; activeDocument: Document | null;
  setActiveDocument: (d: Document | null) => void;
  importPdf: (path: string) => Promise<Document>;
  deleteDocument: (id: string) => Promise<void>;
  uploadDocumentBlob: (id: string) => Promise<void>;
  parseDocumentMetadata: (id: string) => Promise<void>;
  updateDocumentMetadata: (id: string, patch: { title?: string; author?: string; year?: number }) => Promise<Document>;

  // Highlights
  highlights: Highlight[];
  flashHighlight: Highlight | null; setFlashHighlight: (h: Highlight | null) => void;
  createHighlight: (payload: Omit<Highlight, 'id' | 'createdAt'>) => Promise<Highlight>;

  // Provenance Links
  provenanceLinks: ProvenanceLink[];
  createProvenanceLink: (payload: Omit<ProvenanceLink, 'id' | 'createdAt'>) => Promise<ProvenanceLink>;
  deleteProvenanceLink: (id: string) => Promise<void>;
  loadProvenanceLinks: (highlightId?: string | null, texProjectId?: string | null) => Promise<void>;

  // Notes
  notes: Note[];
  createNote: (payload: Omit<Note, 'id' | 'createdAt'>) => Promise<Note>;
  updateNote: (id: string, content: string) => Promise<void>;
  deleteNote: (id: string) => Promise<void>;

  // Citations
  citations: Citation[];
  createCitation: (payload: Omit<Citation, 'id' | 'createdAt'>) => Promise<Citation>;
  createCitationFromSelection: (document: Document, selection: CitationSelection) => Promise<Citation>;
  deleteCitation: (id: string) => Promise<void>;
  exportBibtex: () => Promise<string>;

  // LaTeX
  texProjects: TexProject[]; activeTexProject: TexProject | null;
  editorContent: string; compiledContentText: string; compiledPdfPath: string | null;
  compileErrors: CompileError[]; isCompiling: boolean;
  rawCompileLog: string;
  setRawCompileLog: (log: string) => void;
  createTexProject: (name: string, imported?: ParsedZipProject) => Promise<TexProject>;
  renameTexProject: (projectId: string, name: string) => Promise<TexProject>;
  deleteTexProject: (projectId: string) => Promise<void>;
  setActiveTexProject: (p: TexProject | null) => void;
  setEditorContent: (c: string) => void; setCompiledContentText: (c: string) => void;
  setCompiledPdfPath: (p: string | null) => void;
  setCompileErrors: (e: CompileError[]) => void; setIsCompiling: (v: boolean) => void;

  // WASM Compilation (CompilationSlice)
  engineState: EngineState;
  engineError: string | null;
  /** What the engine is doing right now (starting, downloading, running a pass), for the toolbar (#35). */
  engineProgress: string | null;
  setEngineProgress: (progress: string | null) => void;
  setEngineState: (state: EngineState) => void;
  setEngineError: (error: string | null) => void;
  compiledPdfBlobUrl: string | null;
  compiledPdfProjectId: string | null;
  compiledCitationReferences: ReadonlyMap<string, string> | null;
  lastCompileContentHash: string | null;
  compiledSynctex: string | null;
  compiledSynctexProjectId: string | null;
  setCompiledPdf: (blobUrl: string | null, projectId: string, contentHash: string) => void;
  setCompiledSynctex: (data: string | null, projectId: string | null) => void;
  revokeCompiledPdf: () => void;
  resolvingPackage: string | null;
  setResolvingPackage: (name: string | null) => void;
  useNativePdflatex: boolean;
  setUseNativePdflatex: (use: boolean) => void;
  nativePdflatexAvailable: boolean | null;

  // Dashboard synthesis
  synthesis: Synthesis | null;
  isSynthesizing: boolean;
  synthesisError: string | null;
  generateSynthesis: () => Promise<void>;

  // Settings & Layout
  settingsOpen: boolean; setSettingsOpen: (v: boolean) => void;
  leftSidebarOpen: boolean; setLeftSidebarOpen: (v: boolean) => void;
  rightSidebarOpen: boolean; setRightSidebarOpen: (v: boolean) => void;

  // LaTeX view layout — persisted so a tuned workspace survives a reload
  centerMode: CenterMode; setCenterMode: (m: CenterMode) => void;
  /** Editor pane width as a percentage of the split container. */
  editorWidth: number; setEditorWidth: (w: number) => void;
  fileTreeWidth: number; setFileTreeWidth: (w: number) => void;
  logsHeight: number; setLogsHeight: (h: number) => void;
  previewZoom: number; setPreviewZoom: (z: number) => void;
  /** 'fit' keeps the page matched to the pane width; any manual zoom
   * switches to 'manual' so a later relayout doesn't override the choice. */
  zoomMode: ZoomMode; setZoomMode: (m: ZoomMode) => void;
  editorMode: EditorMode; setEditorMode: (m: EditorMode) => void;

  // Sharing — the project opened via a share or /p/ link, and the role the
  // server granted for it. Role is advisory in the UI; the Worker and the
  // Durable Object are what actually enforce it.
  activeSharedProjectId: string | null;
  sharedProjectRole: Role | null;
  shareDialogOpen: boolean;
  setShareDialogOpen: (v: boolean) => void;
  /** Opens a server project, or passes null to fall back to the local
   * document. */
  openSharedProject: (projectId: string | null, role: Role | null) => void;
  /** Registers the active local project with the server so it can be shared,
   * pushing its files up. Returns the server project id. A no-op once the
   * project already has one. */
  ensureServerProject: (files: Record<string, string>) => Promise<string>;
  isPublishing: boolean;

  /** Server projects the user owns or has been given access to. */
  projects: ServerProject[];
  projectsLoading: boolean;
  projectsError: string | null;
  loadProjects: () => Promise<void>;
  openProject: (id: string) => Promise<void>;
  renameServerProject: (id: string, name: string) => Promise<void>;
  removeServerProject: (id: string) => Promise<void>;

  // Collaboration
  collabServerUrl: string; setCollabServerUrl: (url: string) => void;
  collabDisplayName: string; setCollabDisplayName: (name: string) => void;
  /** The signed-in user's id, which names their private library room. Kept
   * under the old name so the views that gate cloud features on it are
   * unchanged; it is no longer a shared, guessable workspace id. */
  collabWorkspaceId: string | null;
  collabToken: string | null;
  collabStatus: SyncStatus;
  collabError: string | null;
  collabPendingCount: number;
  syncClient: WorkspaceSyncClient | null;
  setCollabStatus: (status: SyncStatus) => void;
  /** Starts library sync for the signed-in user. Called after sign-in and on
   * session restore; replaces the create/join/rejoin workspace actions. */
  startLibrarySync: () => void;
  stopLibrarySync: () => void;

  // Google Auth
  googleUser: GoogleUser | null;
  /** True once the attempt to restore a stored session has finished, with
   * or without a user. Never persisted. */
  authResolved: boolean;
  isSigningIn: boolean;
  signIn: () => Promise<void>;
  signOut: () => Promise<void>;
  refreshAuth: () => Promise<void>;
}

const INITIAL_TEX = `\\documentclass[11pt,a4paper]{article}
\\usepackage[utf8]{inputenc}
\\usepackage{amsmath}
\\usepackage{graphicx}
\\usepackage{hyperref}

\\title{Untitled Title}
\\author{Author Name}
\\date{\\today}

\\begin{document}

\\maketitle

\\begin{abstract}
Your abstract goes here...
\\end{abstract}

\\section{Introduction}
Start writing your introduction...

\\end{document}`;

/**
 * Instantiates and connects a WorkspaceSyncClient, wiring it to the store.
 * Disconnects any previously active client first.
 */
function startSyncClient(
  userId: string,
  token: string,
  get: () => AppState,
  set: (partial: Partial<AppState>) => void,
): void {
  // Tear down any existing client
  get().syncClient?.disconnect();

  const client = new WorkspaceSyncClient({
    serverUrl: get().collabServerUrl,
    userId,
    token,
    onStatusChange: (status) => set({ collabStatus: status }),
    onPendingChange: (count) => set({ collabPendingCount: count }),
  });

  set({ syncClient: client });

  const getSlice = () => {
    const s = get();
    return {
      documents: s.documents,
      notes: s.notes,
      citations: s.citations,
      highlights: s.highlights,
      collabServerUrl: s.collabServerUrl,
      collabToken: s.collabToken,
    };
  };

  // Connect the Y.Doc to the relay + register observers
  client.connect(getSlice, (partial) => set(partial as Partial<AppState>));

  // Subscribe to future store changes to push them into Y.Maps
  client.subscribeToStore(
    (listener) => useAppStore.subscribe(listener),
    getSlice,
  );
}

export const useAppStore = create<AppState>()(persist((set, get) => ({
  aiMode: 'local',
  localEndpoint: 'http://localhost:11434',
  localModel: 'llama3.2',
  setLocalModel: (localModel) => set({ localModel: localModel.trim() }),
  cloudApiKey: '',
  cloudProvider: 'openai',
  setAiMode: (aiMode) => set({ aiMode }),
  setLocalEndpoint: (localEndpoint) => set({ localEndpoint }),
  setCloudApiKey: (cloudApiKey) => {
    set({ cloudApiKey });
    // Persist to OS keychain; fire-and-forget to keep setter synchronous
    const provider = get().cloudProvider;
    if (cloudApiKey) {
      api.storeApiKey(provider, cloudApiKey).catch(e => console.error('storeApiKey failed:', e));
    } else {
      api.deleteApiKey(provider).catch(e => console.error('deleteApiKey failed:', e));
    }
  },
  setCloudProvider: (cloudProvider) => set({ cloudProvider }),
  aiParamsFor: (prompt) => {
    const s = get();
    if (s.aiMode === 'cloud' && s.cloudProvider === 'nova') {
      return {
        prompt, mode: 'cloud', provider: 'nova',
        endpoint: s.collabServerUrl,
        apiKey: s.collabToken ?? '',
      };
    }
    return {
      prompt, mode: s.aiMode, provider: s.cloudProvider,
      endpoint: s.localEndpoint, apiKey: s.cloudApiKey, model: s.localModel,
    };
  },

  rightTab: 'citations',
  setRightTab: (rightTab) => set({ rightTab }),
  activeGraphNodeId: null,
  setActiveGraphNodeId: (activeGraphNodeId) => set({ activeGraphNodeId }),
  editorSelection: '',
  setEditorSelection: (editorSelection) => set({ editorSelection }),
  pendingAiPrompt: null,
  setPendingAiPrompt: (pendingAiPrompt) => set({ pendingAiPrompt }),

  searchQuery: '',
  setSearchQuery: (searchQuery) => set({ searchQuery }),

  isLoading: true,
  loadAll: async () => {
    try {
      const [documents, notes, citations, highlights, texProjects, synthesis, provenanceLinks] = await Promise.all([
        api.listDocuments(),
        api.listNotes(),
        api.listCitations(),
        api.listHighlights(),
        api.listTexProjects(),
        api.getSynthesis().catch(() => null),
        api.listProvenanceLinks().catch(() => [] as ProvenanceLink[]),
      ]);
      set({ documents, notes, citations, highlights, texProjects, synthesis, provenanceLinks });
    } catch (e) {
      console.error('loadAll failed:', e);
    } finally {
      set({ isLoading: false });
    }
    // Hydrate the in-memory API key from the OS keychain
    try {
      const provider = get().cloudProvider;
      const key = await api.getApiKey(provider);
      if (key) set({ cloudApiKey: key });
    } catch (e) {
      console.error('getApiKey failed:', e);
    }
    // Silently restore the Google session from the stored refresh token,
    // then start library sync as that user.
    get().refreshAuth()
      // Settled either way: the web build's sign-in gate (#87) shows a
      // neutral "checking your session" until this is true, so a returning
      // user is not flashed the sign-in screen, and nobody is shown the app
      // on the strength of a session that turned out to have expired.
      .finally(() => set({ authResolved: true }))
      .then(() => { get().startLibrarySync(); return get().loadProjects(); })
      .catch(() => { /* no stored token or expired — ignore */ });
  },

  documents: [],
  activeDocument: null,
  setActiveDocument: (activeDocument) => set({ activeDocument }),
  importPdf: async (path) => {
    const doc = await api.importPdf(path);
    set(s => ({ documents: [doc, ...s.documents] }));
    return doc;
  },
  deleteDocument: async (id) => {
    await api.deleteDocument(id);
    set(s => ({ documents: s.documents.filter(d => d.id !== id) }));
  },
  uploadDocumentBlob: async (id) => {
    const { collabServerUrl, collabToken } = get();
    if (!collabToken) throw new Error('Join a workspace before syncing PDFs');
    const hash = await api.uploadDocumentBlob(id, collabServerUrl, collabToken);
    const syncedAt = new Date().toISOString();
    set(s => ({
      documents: s.documents.map(d => d.id === id ? { ...d, contentHash: hash, blobSyncedAt: syncedAt } : d),
    }));
  },
  parseDocumentMetadata: async (id) => {
    const { collabServerUrl, collabToken } = get();
    if (!collabToken) throw new Error('Join a workspace before parsing documents');
    const parsed = await api.parseDocumentMetadata(id, collabServerUrl, collabToken);
    // Mirror the Rust side: only overwrite fields the parser actually found,
    // so a partial extraction never blanks out existing metadata.
    set(s => ({
      documents: s.documents.map(d => d.id === id ? {
        ...d,
        title: parsed.title ?? d.title,
        author: parsed.author ?? d.author,
        year: parsed.year ?? d.year,
      } : d),
    }));
  },
  updateDocumentMetadata: async (id, patch) => {
    const updated = await api.updateDocumentMetadata(id, patch);
    set(s => ({
      documents: s.documents.map(d => d.id === id ? updated : d),
      activeDocument: s.activeDocument?.id === id ? updated : s.activeDocument,
    }));
    return updated;
  },

  highlights: [],
  flashHighlight: null,
  setFlashHighlight: (flashHighlight) => set({ flashHighlight }),
  createHighlight: async (payload) => {
    const hl = await api.createHighlight(payload);
    set(s => ({ highlights: [...s.highlights, hl] }));
    return hl;
  },

  provenanceLinks: [],
  createProvenanceLink: async (payload) => {
    const link = await api.createProvenanceLink(payload);
    set(s => ({ provenanceLinks: [...s.provenanceLinks, link] }));
    return link;
  },
  deleteProvenanceLink: async (id) => {
    await api.deleteProvenanceLink(id);
    set(s => ({ provenanceLinks: s.provenanceLinks.filter(l => l.id !== id) }));
  },
  loadProvenanceLinks: async (highlightId = null, texProjectId = null) => {
    const links = await api.listProvenanceLinks(highlightId, texProjectId);
    set({ provenanceLinks: links });
  },

  notes: [],
  createNote: async (payload) => {
    const note = await api.createNote(payload);
    set(s => ({ notes: [note, ...s.notes] }));
    return note;
  },
  updateNote: async (id, content) => {
    await api.updateNote(id, content);
    set(s => ({ notes: s.notes.map(n => n.id === id ? { ...n, content } : n) }));
  },
  deleteNote: async (id) => {
    await api.deleteNote(id);
    set(s => ({ notes: s.notes.filter(n => n.id !== id) }));
  },

  citations: [],
  createCitation: async (payload) => {
    const citation = await api.createCitation(payload);
    set(s => ({ citations: [citation, ...s.citations] }));
    return citation;
  },
  createCitationFromSelection: async (document, selection) => {
    const { citations, highlights } = get();
    const sourceIds = new Set(highlights
      .filter(h => h.docId === document.id && sameCitationPassage(h, selection))
      .map(h => h.id));
    const existing = citations.find(c => c.docId === document.id && sourceIds.has(c.highlightId)
      && citations.filter(other => other.bibtexKey.toLowerCase() === c.bibtexKey.toLowerCase()).length === 1);
    if (existing) return existing;

    const highlight: Highlight = {
      ...selection, id: crypto.randomUUID(), docId: document.id,
      createdAt: new Date().toISOString(), color: 'yellow',
    };
    const citation = draftCitationForHighlight(document, highlight, citations);
    await api.saveCitationWithHighlight(citation, highlight);
    set(s => ({ citations: [citation, ...s.citations], highlights: [...s.highlights, highlight] }));
    return citation;
  },
  deleteCitation: async (id) => {
    await api.deleteCitation(id);
    set(s => ({ citations: s.citations.filter(c => c.id !== id) }));
  },
  exportBibtex: async () => {
    return api.exportBibtex();
  },

  texProjects: [],
  activeTexProject: null,
  editorContent: INITIAL_TEX,
  compiledContentText: INITIAL_TEX,
  compiledPdfPath: null,
  compileErrors: [],
  rawCompileLog: '',
  isCompiling: false,
  createTexProject: async (name, imported) => {
    const project = await api.createTexProject(name, imported && {
      rootFile: imported.rootFile, bibFile: imported.bibFile,
    });
    // Publish to the switcher only after all imported files have been saved.
    if (imported) {
      try {
        for (const file of imported.files) {
          if (file.binary && file.bytes) {
            await api.saveTexBinaryFile(project.id, file.path, file.bytes);
          } else if (file.text !== undefined) {
            await api.saveTexFile(project.id, file.path, file.text);
          } else {
            throw new Error(`Missing file contents for ${file.path}`);
          }
        }
      } catch (error) {
        try {
          await api.deleteTexProject(project.id);
        } catch (cleanupError) {
          throw new Error(`${error}. Could not remove incomplete project "${name}": ${cleanupError}`);
        }
        throw error;
      }
    }
    set(s => ({ texProjects: [...s.texProjects, project] }));
    return project;
  },
  renameTexProject: async (projectId, name) => {
    const updated = await api.renameTexProject(projectId, name);
    set(s => ({
      texProjects: s.texProjects.map(p => p.id === projectId ? updated : p),
      activeTexProject: s.activeTexProject?.id === projectId ? updated : s.activeTexProject,
    }));
    return updated;
  },
  deleteTexProject: async (projectId) => {
    // Remove the capability first so a newly mounted secure-link consumer
    // cannot recreate the session while its doc is being drained.
    const links = useSecureLinkStore.getState();
    const record = links.links[projectId];
    if (record) links.removeLink(projectId);
    try {
      await forgetSession(projectId);
      await api.deleteTexProject(projectId);
    } catch (error) {
      if (record && !useSecureLinkStore.getState().links[projectId]) links.setLink(projectId, record);
      throw error;
    }
    set(s => {
      const remaining = s.texProjects.filter(p => p.id !== projectId);
      const nextActive = s.activeTexProject?.id === projectId ? (remaining[0] ?? null) : s.activeTexProject;
      return { texProjects: remaining, activeTexProject: nextActive };
    });
  },
  setActiveTexProject: (activeTexProject) => set({ activeTexProject }),
  setEditorContent: (editorContent) => set({ editorContent }),
  setCompiledContentText: (compiledContentText) => set({ compiledContentText }),
  setCompiledPdfPath: (compiledPdfPath) => set({ compiledPdfPath }),
  setCompileErrors: (compileErrors) => set({ compileErrors }),
  setRawCompileLog: (rawCompileLog) => set({ rawCompileLog }),
  setIsCompiling: (isCompiling) => set({ isCompiling }),

  // WASM Compilation (CompilationSlice)
  engineState: 'unloaded',
  engineError: null,
  engineProgress: null,
  setEngineProgress: (engineProgress) => set({ engineProgress }),
  setEngineState: (engineState) => set({ engineState }),
  setEngineError: (engineError) => set({ engineError }),
  compiledPdfBlobUrl: null,
  compiledPdfProjectId: null,
  compiledCitationReferences: null,
  lastCompileContentHash: null,
  compiledSynctex: null,
  compiledSynctexProjectId: null,
  setCompiledPdf: (blobUrl, projectId, contentHash) => {
    const prev = get().compiledPdfBlobUrl;
    if (prev) URL.revokeObjectURL(prev);
    set({ compiledPdfBlobUrl: blobUrl, compiledPdfProjectId: projectId, compiledCitationReferences: null, lastCompileContentHash: contentHash });
  },
  setCompiledSynctex: (data, projectId) => {
    set({ compiledSynctex: data, compiledSynctexProjectId: data ? projectId : null });
  },
  revokeCompiledPdf: () => {
    const prev = get().compiledPdfBlobUrl;
    if (prev) URL.revokeObjectURL(prev);
    set({
      compiledPdfBlobUrl: null,
      compiledPdfProjectId: null,
      compiledCitationReferences: null,
      lastCompileContentHash: null,
      compiledSynctex: null,
      compiledSynctexProjectId: null,
    });
  },
  resolvingPackage: null,
  setResolvingPackage: (resolvingPackage) => set({ resolvingPackage }),
  useNativePdflatex: true,
  setUseNativePdflatex: (useNativePdflatex) => set({ useNativePdflatex }),
  nativePdflatexAvailable: null,

  synthesis: null,
  isSynthesizing: false,
  synthesisError: null,
  generateSynthesis: async () => {
    const { notes, documents } = get();
    if (notes.length < MIN_NOTES_FOR_SYNTHESIS) {
      set({ synthesisError: `Need at least ${MIN_NOTES_FOR_SYNTHESIS} notes to synthesise` });
      return;
    }
    set({ isSynthesizing: true, synthesisError: null });
    try {
      const corpus = notes.map((n, i) => {
        const doc = documents.find(d => d.id === n.docId);
        let src = '';
        if (doc) {
          const parts: string[] = [doc.title];
          if (doc.author !== 'Unknown') parts.push(`— ${doc.author}`);
          if (doc.year > 0) parts.push(String(doc.year));
          src = ` [source: ${parts.join(', ')}]`;
        }
        return `${i + 1}.${src} ${n.content}${n.sourceText ? `\n   quoted: "${n.sourceText}"` : ''}`;
      }).join('\n\n');

      const prompt =
        'You are helping a researcher find structure in their reading notes.\n' +
        'Identify the recurring themes ("threads") across the notes below, then write a short synthesis.\n' +
        'Ground every claim in the notes — do not introduce outside facts, statistics, or citations.\n\n' +
        'Respond with ONLY a JSON object, no code fences:\n' +
        '{"threads":[{"title":string,"summary":string}],"synthesis":string}\n\n' +
        `NOTES:\n${corpus}`;

      const raw = await api.aiComplete(get().aiParamsFor(prompt));
      // Store the raw model output; DashboardView is responsible for
      // parsing it, so a malformed response degrades to plain text rather
      // than losing the result entirely.
      const saved = await api.saveSynthesis(raw.trim(), notes.length);
      set({ synthesis: saved });
    } catch (e) {
      console.error('generateSynthesis failed:', e);
      set({ synthesisError: String(e) });
    } finally {
      set({ isSynthesizing: false });
    }
  },

  settingsOpen: false,
  setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
  leftSidebarOpen: true,
  setLeftSidebarOpen: (leftSidebarOpen) => set({ leftSidebarOpen }),
  rightSidebarOpen: true,
  setRightSidebarOpen: (rightSidebarOpen) => set({ rightSidebarOpen }),

  centerMode: 'split',
  setCenterMode: (centerMode) => set({ centerMode }),
  editorWidth: EDITOR_WIDTH_RANGE.default,
  setEditorWidth: (editorWidth) => set({ editorWidth }),
  fileTreeWidth: FILE_TREE_WIDTH_RANGE.default,
  setFileTreeWidth: (fileTreeWidth) => set({ fileTreeWidth }),
  logsHeight: LOGS_HEIGHT_RANGE.default,
  setLogsHeight: (logsHeight) => set({ logsHeight }),
  previewZoom: 100,
  setPreviewZoom: (previewZoom) => set({ previewZoom }),
  zoomMode: 'fit',
  setZoomMode: (zoomMode) => set({ zoomMode }),
  editorMode: 'code',
  setEditorMode: (editorMode) => set({ editorMode }),

  activeSharedProjectId: null,
  sharedProjectRole: null,
  shareDialogOpen: false,
  setShareDialogOpen: (shareDialogOpen) => set({ shareDialogOpen }),
  openSharedProject: (activeSharedProjectId, sharedProjectRole) =>
    set({ activeSharedProjectId, sharedProjectRole }),
  isPublishing: false,
  ensureServerProject: async (files) => {
    const existing = get().activeSharedProjectId;
    if (existing) return existing;
    if (!get().collabToken) throw new Error('Sign in to share this document.');

    set({ isPublishing: true });
    try {
      const local = get().activeTexProject;
      const project = await createServerProject(local?.name || 'Untitled');
      // Push the current contents up so a collaborator opening the link sees
      // the document rather than an empty room.
      for (const [filename, content] of Object.entries(files)) {
        await writeServerFile(project.id, filename, content).catch(e =>
          console.error(`Could not upload ${filename}:`, e));
      }
      set({
        activeSharedProjectId: project.id,
        sharedProjectRole: 'owner',
        projects: [project, ...get().projects],
      });
      return project.id;
    } finally {
      set({ isPublishing: false });
    }
  },

  projects: [],
  projectsLoading: false,
  projectsError: null,
  loadProjects: async () => {
    if (!get().collabToken) {
      set({ projects: [], projectsError: null });
      return;
    }
    set({ projectsLoading: true, projectsError: null });
    try {
      set({ projects: await listServerProjects() });
    } catch (e) {
      set({ projectsError: e instanceof Error ? e.message : String(e) });
    } finally {
      set({ projectsLoading: false });
    }
  },
  openProject: async (id) => {
    // Fetch rather than trusting the cached list, so the role reflects any
    // change the owner has made since it was loaded.
    const { project } = await getServerProject(id);
    set({ activeSharedProjectId: id, sharedProjectRole: project.role });
  },
  renameServerProject: async (id, name) => {
    await renameServerProjectApi(id, name);
    set(s => ({ projects: s.projects.map(p => (p.id === id ? { ...p, name } : p)) }));
  },
  removeServerProject: async (id) => {
    await deleteServerProjectApi(id);
    set(s => ({
      projects: s.projects.filter(p => p.id !== id),
      // Leaving the deleted project open would show a document that no
      // longer exists and a Share dialog pointing at nothing.
      ...(s.activeSharedProjectId === id
        ? { activeSharedProjectId: null, sharedProjectRole: null }
        : {}),
    }));
  },

  // Empty unless the build names a hosted service (#101).
  collabServerUrl: HOSTED_SYNC_URL,
  setCollabServerUrl: (collabServerUrl) => set({ collabServerUrl }),
  collabDisplayName: '',
  setCollabDisplayName: (collabDisplayName) => set({ collabDisplayName }),
  collabWorkspaceId: null,
  collabToken: null,
  collabStatus: 'disconnected',
  collabError: null,
  collabPendingCount: 0,
  syncClient: null,
  setCollabStatus: (collabStatus) => set({ collabStatus }),
  startLibrarySync: () => {
    const { googleUser, collabToken } = get();
    // Both are set by sign-in; without them there is no identity to sync as.
    if (!googleUser?.id || !collabToken) return;
    set({ collabWorkspaceId: googleUser.id, collabError: null });
    startSyncClient(googleUser.id, collabToken, get, set);
  },
  stopLibrarySync: () => {
    get().syncClient?.disconnect();
    set({
      collabWorkspaceId: null,
      collabToken: null,
      collabStatus: 'disconnected',
      collabError: null,
      collabPendingCount: 0,
      syncClient: null,
    });
  },

  // Google Auth
  googleUser: null,
  authResolved: false,
  isSigningIn: false,
  signIn: async () => {
    set({ isSigningIn: true });
    try {
      const user = await api.googleSignIn(
        import.meta.env.VITE_GOOGLE_CLIENT_ID,
        '',
      );
      // The API layer stashes the Papyr JWT; lift it into the store, which
      // is where every cloud call reads its credentials from.
      set({ googleUser: user, collabToken: authToken() });
      get().startLibrarySync();
      get().loadProjects().catch(() => { /* surfaced in the switcher */ });
    } catch (e) {
      console.error('Google sign-in failed:', e);
      throw e;
    } finally {
      set({ isSigningIn: false });
    }
  },
  signOut: async () => {
    try {
      await api.googleSignOut();
    } catch (e) {
      console.error('Google sign-out failed:', e);
    }
    get().stopLibrarySync();
    set({
      googleUser: null,
      activeSharedProjectId: null,
      sharedProjectRole: null,
      projects: [],
    });
  },
  refreshAuth: async () => {
    const clientId = import.meta.env.VITE_GOOGLE_CLIENT_ID;
    if (!clientId) return;
    const user = await api.googleRefreshToken(clientId, '');
    set({ googleUser: user, collabToken: authToken() });
  },
}), {
  name: 'papyr-settings',
  // Version 1 restored system compilation for settings saved before the
  // desktop app bundled a compiler. Those settings now select Automatic.
  version: 1,
  migrate: (persisted, version) => {
    const state = (persisted ?? {}) as Record<string, unknown>;
    if (version < 1) return { ...state, useNativePdflatex: true };
    return state;
  },
  partialize: (state) => ({
    aiMode: state.aiMode,
    localEndpoint: state.localEndpoint,
    localModel: state.localModel,
    cloudProvider: state.cloudProvider,
    collabServerUrl: state.collabServerUrl,
    collabDisplayName: state.collabDisplayName,
    centerMode: state.centerMode,
    editorWidth: state.editorWidth,
    fileTreeWidth: state.fileTreeWidth,
    logsHeight: state.logsHeight,
    previewZoom: state.previewZoom,
    zoomMode: state.zoomMode,
    editorMode: state.editorMode,
    useNativePdflatex: state.useNativePdflatex,
  }),
}));
