export interface Document {
  id: string; title: string; author: string; year: number; filePath: string; indexedAt: string;
  contentHash: string; blobSyncedAt: string | null;
}
export interface Highlight {
  id: string; docId: string; text: string; page: number; x: number; y: number; w: number; h: number; color: string;
  quotePrefix: string; quoteSuffix: string; createdAt: string;
}
export interface Note {
  id: string; highlightId: string; docId: string; content: string; aiGenerated: boolean; sourceText: string; createdAt: string;
}
export interface Citation {
  id: string; docId: string; highlightId: string; bibtexKey: string;
  author: string; title: string; year: number; format: 'bibtex' | 'apa' | 'ieee' | 'mla';
  rawBibtex: string; createdAt: string;
}
export interface TexProject {
  id: string; name: string; rootFile: string; bibFile: string; createdAt: string;
}
export interface CompileError {
  line: number; message: string; type: 'error' | 'warning';
}
export interface CompileResult {
  errors: CompileError[];
  pdfPath: string | null;
}

export interface Synthesis {
  content: string;
  noteCount: number;
  generatedAt: string;
}

export interface ParsedMetadata {
  title: string | null;
  author: string | null;
  year: number | null;
  doi: string | null;
}

export type AIProvider = 'nova' | 'openai' | 'anthropic' | 'google';

export interface AiCompleteParams {
  prompt: string;
  mode: 'local' | 'cloud';
  endpoint: string;
  apiKey: string;
  provider: AIProvider;
  /** Model name for local mode. llama.cpp ignores it; Ollama needs it. */
  model?: string;
}

export interface ProvenanceLink {
  id: string;
  highlightId: string;
  texProjectId: string;
  texFile: string;
  citeKey: string | null;
  snippet: string | null;
  createdAt: string;
}

export interface GoogleUser {
  /** Google account id (the `sub` claim). Stable across sessions, and the
   * key every server-side permission hangs off. */
  id: string;
  email: string;
  name: string;
  picture: string;
  accessToken: string;
}
