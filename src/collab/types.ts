/**
 * Lightweight metadata types stored in Yjs Y.Maps for workspace sync.
 * These are intentionally slimmer than the full API types — they carry
 * only the fields that are meaningful to share across collaborators.
 */

export interface DocumentMeta {
  title: string;
  author: string;
  year: number;
  contentHash: string;
}

export interface NoteMeta {
  content: string;
  docId: string;
  highlightId: string;
  sourceText: string;
  aiGenerated: boolean;
}

export interface CitationMeta {
  bibtexKey: string;
  author: string;
  title: string;
  year: number;
  docId: string;
  highlightId: string;
  format: string;
  rawBibtex: string;
}

export interface HighlightMeta {
  docId: string;
  text: string;
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
  color: string;
  quotePrefix?: string;
  quoteSuffix?: string;
}
