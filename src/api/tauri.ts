import { invoke } from '@tauri-apps/api/core';
import type { PapyrApi } from './PapyrApi';
import type { Citation, CompileResult, Document, GoogleUser, Highlight, Note, ParsedMetadata, ProvenanceLink, Synthesis, TexProject } from './types';
import { useAppStore } from '../store/useAppStore';
import { getCompilationService } from '../compiler/CompilationService';
import { resolveCompileBackend } from './compileBackend';

/**
 * Compile using the in-browser WASM engine (same path as the web API).
 * Gathers project files from the Tauri backend and passes them through
 * the CompilationService.
 */
async function compileLatexWasm(projectId: string): Promise<CompileResult> {
  const service = getCompilationService();

  if (service.state === 'unloaded' || service.state === 'error') {
    await service.initialize();
  }

  if (service.state === 'loading') {
    return {
      errors: [{ line: 0, message: 'Compiler engine is still loading. Please wait.', type: 'warning' }],
      pdfPath: null,
    };
  }

  if (service.state !== 'ready') {
    return {
      errors: [{ line: 0, message: 'Compiler engine is not ready.', type: 'error' }],
      pdfPath: null,
    };
  }

  // Gather project files from Tauri backend
  const fileList = await invoke<string[]>('list_tex_files', { projectId });
  const files = new Map<string, string | Uint8Array>();
  for (const filename of fileList) {
    const content = await invoke<string>('read_tex_file', { projectId, filename });
    files.set(filename, content);
  }

  // Get the root file from the project
  const projects = await invoke<TexProject[]>('list_tex_projects');
  const project = projects.find(p => p.id === projectId);
  const rootFile = project?.rootFile ?? 'main.tex';

  // No dirty-buffer overlay. `editorContent` holds whichever file is open,
  // and writing it under `rootFile` meant editing chapter2.tex and pressing
  // compile silently built its text as main.tex. Unsaved content is flushed
  // to its own file before compiling instead.
  const result = await service.compile({
    projectId,
    rootFile,
    files,
    dirtyBuffers: new Map(),
    cleanBuild: false,
  });

  return result;
}

export const tauriApi: PapyrApi = {
  listDocuments: () => invoke<Document[]>('list_documents'),
  importPdf: (path) => invoke<Document>('import_pdf', { path }),
  deleteDocument: (id) => invoke('delete_document', { id }),
  openPdf: (id) => invoke<string>('open_pdf', { id }),
  readPdfBytes: (id) => invoke<string>('read_pdf_bytes', { id }),
  storeFileData: async () => { /* no-op on Tauri — filesystem handles PDF storage */ },
  uploadDocumentBlob: (id, serverUrl, token) => invoke<string>('upload_document_blob', { id, serverUrl, token }),
  downloadDocumentBlob: (hash, serverUrl, token) => invoke<string>('download_document_blob', { hash, serverUrl, token }),
  parseDocumentMetadata: (id, serverUrl, token) => invoke<ParsedMetadata>('parse_document_metadata', { id, serverUrl, token }),

  listHighlights: (docId = null) => invoke<Highlight[]>('list_highlights', { docId }),
  createHighlight: (payload) => invoke<Highlight>('create_highlight', {
    docId: payload.docId,
    text: payload.text,
    page: payload.page,
    x: payload.x,
    y: payload.y,
    w: payload.w,
    h: payload.h,
    color: payload.color,
    quotePrefix: payload.quotePrefix,
    quoteSuffix: payload.quoteSuffix,
  }),

  createProvenanceLink: (payload) => invoke<ProvenanceLink>('create_provenance_link', {
    highlightId: payload.highlightId,
    texProjectId: payload.texProjectId,
    texFile: payload.texFile,
    citeKey: payload.citeKey,
    snippet: payload.snippet,
  }),
  listProvenanceLinks: (highlightId = null, texProjectId = null) => invoke<ProvenanceLink[]>('list_provenance_links', { highlightId, texProjectId }),
  deleteProvenanceLink: (id) => invoke('delete_provenance_link', { id }),

  listNotes: (docId = null) => invoke<Note[]>('list_notes', { docId }),
  createNote: (payload) => invoke<Note>('create_note', {
    highlightId: payload.highlightId,
    docId: payload.docId,
    content: payload.content,
    sourceText: payload.sourceText,
    aiGenerated: payload.aiGenerated,
  }),
  updateNote: (id, content) => invoke('update_note', { id, content }),
  deleteNote: (id) => invoke('delete_note', { id }),

  listCitations: () => invoke<Citation[]>('list_citations'),
  createCitation: (payload) => invoke<Citation>('create_citation', {
    docId: payload.docId,
    highlightId: payload.highlightId,
    bibtexKey: payload.bibtexKey,
    author: payload.author,
    title: payload.title,
    year: payload.year,
    format: payload.format,
    rawBibtex: payload.rawBibtex,
  }),
  saveCitationWithHighlight: (citation, highlight) => invoke('save_citation_with_highlight', { citation, highlight }),
  deleteCitation: (id) => invoke('delete_citation', { id }),
  exportBibtex: () => invoke<string>('export_bibtex'),

  createTexProject: (name) => invoke<TexProject>('create_tex_project', { name }),
  listTexProjects: () => invoke<TexProject[]>('list_tex_projects'),
  readTexFile: (projectId, filename) => invoke<string>('read_tex_file', { projectId, filename }),
  saveTexFile: (projectId, filename, content) => invoke('save_tex_file', { projectId, filename, content }),
  listTexFiles: (projectId) => invoke<string[]>('list_tex_files', { projectId }),
  createTexFile: (projectId, filename) => invoke<string>('create_tex_file', { projectId, filename }),
  deleteTexFile: (projectId, filename) => invoke('delete_tex_file', { projectId, filename }),
  compileLatex: (projectId) => {
    // resolveCompileBackend is the one place this is decided; the LaTeX
    // view gates its controls on the same answer (#82).
    const { useNativePdflatex } = useAppStore.getState();
    if (resolveCompileBackend(true, useNativePdflatex) === 'native') {
      // Use the locally installed pdflatex binary via Tauri backend
      return invoke<CompileResult>('compile_latex', { projectId });
    }
    // Use the in-browser WASM compilation path (default)
    return compileLatexWasm(projectId);
  },
  readCompiledPdf: (projectId) => invoke<string>('read_compiled_pdf', { projectId }),
  readSynctex: (projectId) => invoke<string | null>('read_synctex', { projectId }),
  cleanTexAux: (projectId) => invoke<string[]>('clean_tex_aux', { projectId }),

  aiComplete: (params) => invoke<string>('ai_complete', { ...params }),

  getSynthesis: () => invoke<Synthesis | null>('get_synthesis'),
  saveSynthesis: (content, noteCount) => invoke<Synthesis>('save_synthesis', { content, noteCount }),

  exportWorkspace: (destPath) => invoke('export_workspace', { destPath }),

  storeApiKey: (provider, key) => invoke('store_api_key', { provider, key }),
  getApiKey: (provider) => invoke<string | null>('get_api_key', { provider }),
  deleteApiKey: (provider) => invoke('delete_api_key', { provider }),
  hasApiKey: (provider) => invoke<boolean>('has_api_key', { provider }),

  // Google Auth
  async googleSignIn(clientId: string, clientSecret: string): Promise<GoogleUser> {
    return invoke('google_sign_in', { clientId, clientSecret });
  },
  async googleRefreshToken(clientId: string, clientSecret: string): Promise<GoogleUser> {
    return invoke('google_refresh_token', { clientId, clientSecret });
  },
  async googleSignOut(): Promise<void> {
    return invoke('google_sign_out');
  },
};
