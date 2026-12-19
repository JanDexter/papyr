import type {
  AiCompleteParams, Citation, CompileResult, Document, GoogleUser, Highlight, Note, ParsedMetadata, ProvenanceLink, Synthesis, TexProject,
} from './types';
import type { CompileBackend } from './compileBackend';

/**
 * Everything the frontend needs from a backend, named after the Rust
 * commands they wrap. One implementation talks to Tauri today
 * (./tauri.ts); a future remote/HTTP implementation for browser or
 * multi-device sync can satisfy the same surface without touching any
 * call site outside this directory.
 */
export interface PapyrApi {
  // Documents
  listDocuments(): Promise<Document[]>;
  importPdf(path: string): Promise<Document>;
  deleteDocument(id: string): Promise<void>;
  openPdf(id: string): Promise<string>;
  readPdfBytes(id: string): Promise<string>;
  /** Direct binary PDF read on web (OPFS / binary IndexedDB) to skip base64 RAM bloat (#3). */
  readPdfBinary?(id: string): Promise<Uint8Array>;
  /** Store raw PDF data (base64) for a document. Used by browser file picker. No-op on Tauri. */
  storeFileData(docId: string, base64: string): Promise<void>;
  /** Store raw binary PDF bytes directly (OPFS / binary IndexedDB) on web (#3). */
  storeFileBytes?(docId: string, bytes: Uint8Array): Promise<void>;
  uploadDocumentBlob(id: string, serverUrl: string, token: string): Promise<string>;
  downloadDocumentBlob(hash: string, serverUrl: string, token: string): Promise<string>;
  parseDocumentMetadata(id: string, serverUrl: string, token: string): Promise<ParsedMetadata>;
  updateDocumentMetadata(
    id: string,
    patch: { title?: string; author?: string; year?: number },
  ): Promise<Document>;

  // Highlights
  listHighlights(docId?: string | null): Promise<Highlight[]>;
  createHighlight(payload: Omit<Highlight, 'id' | 'createdAt'>): Promise<Highlight>;

  // Provenance Links
  createProvenanceLink(payload: Omit<ProvenanceLink, 'id' | 'createdAt'>): Promise<ProvenanceLink>;
  listProvenanceLinks(highlightId?: string | null, texProjectId?: string | null): Promise<ProvenanceLink[]>;
  deleteProvenanceLink(id: string): Promise<void>;

  // Notes
  listNotes(docId?: string | null): Promise<Note[]>;
  createNote(payload: Omit<Note, 'id' | 'createdAt'>): Promise<Note>;
  updateNote(id: string, content: string): Promise<void>;
  deleteNote(id: string): Promise<void>;

  // Citations
  listCitations(): Promise<Citation[]>;
  createCitation(payload: Omit<Citation, 'id' | 'createdAt'>): Promise<Citation>;
  saveCitationWithHighlight(citation: Citation, highlight: Highlight): Promise<void>;
  deleteCitation(id: string): Promise<void>;
  exportBibtex(): Promise<string>;

  // LaTeX
  createTexProject(name: string, imported?: Pick<TexProject, 'rootFile' | 'bibFile'>): Promise<TexProject>;
  listTexProjects(): Promise<TexProject[]>;
  renameTexProject(projectId: string, name: string): Promise<TexProject>;
  deleteTexProject(projectId: string): Promise<void>;
  readTexFile(projectId: string, filename: string): Promise<string>;
  saveTexFile(projectId: string, filename: string, content: string): Promise<void>;
  saveTexBinaryFile(projectId: string, filename: string, bytes: Uint8Array): Promise<void>;
  readTexBinaryFile(projectId: string, filename: string, required?: boolean): Promise<Uint8Array>;
  listTexFiles(projectId: string): Promise<string[]>;
  createTexFile(projectId: string, filename: string): Promise<string>;
  deleteTexFile(projectId: string, filename: string): Promise<void>;
  compileLatex(projectId: string, backend?: CompileBackend): Promise<CompileResult>;
  /**
   * The project's natively compiled PDF as base64 (#83). Desktop only: the
   * backend resolves the file from the project's root file, so no path is
   * passed. Rejects when there is no PDF, and always in the web build, which
   * has no native compile to have produced one.
   */
  readCompiledPdf(projectId: string): Promise<string>;
  /**
   * Uncompressed SyncTeX map text for the project's latest build, or null when
   * unavailable (#2). Resolved from the project's root file on desktop and from
   * the active compile state in the browser.
   */
  readSynctex?(projectId: string): Promise<string | null>;
  /**
   * Deletes the root file's auxiliary files (.aux, .bbl, .toc, ...) from the
   * project directory and resolves to the names removed (#83).
   */
  cleanTexAux(projectId: string): Promise<string[]>;

  // AI
  aiComplete(params: AiCompleteParams): Promise<string>;
  aiCompleteStream?(
    params: AiCompleteParams,
    onToken: (token: string) => void,
    signal?: AbortSignal,
  ): Promise<string>;

  // Synthesis
  getSynthesis(): Promise<Synthesis | null>;
  saveSynthesis(content: string, noteCount: number): Promise<Synthesis>;

  // Export
  exportWorkspace(destPath: string): Promise<void>;

  // Keyring (secure API key storage)
  storeApiKey(provider: string, key: string): Promise<void>;
  getApiKey(provider: string): Promise<string | null>;
  deleteApiKey(provider: string): Promise<void>;
  hasApiKey(provider: string): Promise<boolean>;

  // Google Auth
  googleSignIn(clientId: string, clientSecret: string): Promise<GoogleUser>;
  googleRefreshToken(clientId: string, clientSecret: string): Promise<GoogleUser>;
  googleSignOut(): Promise<void>;
}
