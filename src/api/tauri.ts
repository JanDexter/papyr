import { invoke } from '@tauri-apps/api/core';
import type { PapyrApi } from './PapyrApi';
import type { Citation, CompileResult, Document, GoogleUser, Highlight, Note, ParsedMetadata, ProvenanceLink, Synthesis, TexProject } from './types';
import { useAppStore } from '../store/useAppStore';
import { getCompilationService } from '../compiler/CompilationService';
import { base64ToBytes, bytesToBase64 } from '../lib/localBlobStore';
import { resolveCompileBackend, type CompileBackend } from './compileBackend';
import { LocalAiTransportError, localChatCompletionStream } from './localAi';

let nativeProbe: Promise<boolean> | undefined;

export function probeNativePdflatex(): Promise<boolean> {
  const { nativePdflatexAvailable } = useAppStore.getState();
  if (nativePdflatexAvailable !== null) return Promise.resolve(nativePdflatexAvailable);
  nativeProbe ??= invoke<boolean>('native_pdflatex_available')
    .catch(() => false)
    .then(result => {
      const available = result === true;
      useAppStore.setState({ nativePdflatexAvailable: available });
      return available;
    })
    .finally(() => { nativeProbe = undefined; });
  return nativeProbe;
}

/**
 * Compile using the in-browser WASM engine (same path as the web API).
 * Gathers project files from the Tauri backend and passes them through
 * the CompilationService.
 */
async function compileLatexWasm(projectId: string): Promise<CompileResult> {
  const { rootFile, files: encoded } = await invoke<{
    rootFile: string;
    files: [string, string][];
  }>('read_tex_compile_inputs', { projectId });
  const files = new Map(encoded.map(([name, data]) => [name, base64ToBytes(data)]));

  // No dirty-buffer overlay. `editorContent` holds whichever file is open,
  // and writing it under `rootFile` meant editing chapter2.tex and pressing
  // compile silently built its text as main.tex. Unsaved content is flushed
  // to its own file before compiling instead.
  return getCompilationService().compile({
    projectId,
    rootFile,
    files,
    dirtyBuffers: new Map(),
    cleanBuild: false,
  });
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
  updateDocumentMetadata: (id, patch) => invoke<Document>('update_document_metadata', {
    id,
    title: patch.title ?? null,
    author: patch.author ?? null,
    year: patch.year ?? null,
  }),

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

  createTexProject: (name, imported) => invoke<TexProject>('create_tex_project', { name, ...imported }),
  listTexProjects: () => invoke<TexProject[]>('list_tex_projects'),
  renameTexProject: (projectId, name) => invoke<TexProject>('rename_tex_project', { projectId, name }),
  deleteTexProject: (projectId) => invoke('delete_tex_project', { projectId }),
  readTexFile: (projectId, filename) => invoke<string>('read_tex_file', { projectId, filename }),
  saveTexFile: (projectId, filename, content) => invoke('save_tex_file', { projectId, filename, content }),
  saveTexBinaryFile: (projectId, filename, bytes) => invoke('save_tex_binary_file', {
    projectId,
    filename,
    base64Data: bytesToBase64(bytes),
  }),
  readTexBinaryFile: async (projectId, filename) => base64ToBytes(
    await invoke<string>('read_tex_binary_file', { projectId, filename }),
  ),
  listTexFiles: (projectId) => invoke<string[]>('list_tex_files', { projectId }),
  createTexFile: (projectId, filename) => invoke<string>('create_tex_file', { projectId, filename }),
  deleteTexFile: (projectId, filename) => invoke('delete_tex_file', { projectId, filename }),
  compileLatex: async (projectId, backend?: CompileBackend) => {
    const { useNativePdflatex } = useAppStore.getState();
    const selected = backend ?? resolveCompileBackend(true, useNativePdflatex,
      useNativePdflatex && await probeNativePdflatex());
    if (selected === 'native') {
      return invoke<CompileResult>('compile_latex', { projectId });
    }
    return compileLatexWasm(projectId);
  },
  readCompiledPdf: (projectId) => invoke<string>('read_compiled_pdf', { projectId }),
  readSynctex: (projectId) => invoke<string | null>('read_synctex', { projectId }),
  cleanTexAux: (projectId) => invoke<string[]>('clean_tex_aux', { projectId }),

  aiComplete: (params) => invoke<string>('ai_complete', { ...params }),
  aiCompleteStream: async (params, onToken, signal) => {
    if (params.mode === 'local') {
      try {
        return await localChatCompletionStream(
          params.endpoint,
          params.model ?? '',
          params.prompt,
          onToken,
          signal,
        );
      } catch (err) {
        if (signal?.aborted || !(err instanceof LocalAiTransportError)) throw err;
        // Fallback through Tauri native command if browser fetch was blocked by CORS/CSP.
      }
    }
    const text = await invoke<string>('ai_complete', { ...params });
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (text) onToken(text);
    return text;
  },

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
