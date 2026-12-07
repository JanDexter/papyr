/**
 * Typed facade over `papyr-core`.
 *
 * wasm-bindgen returns `any` for anything that crosses the boundary as a
 * serialised value, because it cannot know the Rust type's TypeScript shape.
 * Left unchecked that `any` propagates into every call site. This module is
 * the single place the untyped boundary is narrowed, so the rest of the app
 * sees ordinary typed functions.
 *
 * The shapes below mirror the `serde` derives in the crate. If one drifts,
 * the equivalence and unit tests are what catch it — the compiler cannot,
 * since it is trusting these assertions.
 */
import * as wasm from 'papyr-core';
import type { CompileError } from '../compiler/types';

// ---------------------------------------------------------------------------
// Log
// ---------------------------------------------------------------------------

/**
 * Parses raw TeX engine log output into diagnostics.
 *
 * Errors first, then warnings, each ordered by line — the order the log panel
 * renders directly.
 */
export function parseLog(log: string): CompileError[] {
  return wasm.parseLog(log) as CompileError[];
}

// ---------------------------------------------------------------------------
// SyncTeX
// ---------------------------------------------------------------------------

/** A position on the page, in PDF points. */
export interface ForwardResult {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A position in the source. */
export interface InverseResult {
  file: string;
  line: number;
}

/**
 * Parsed SyncTeX data.
 *
 * The record list stays on the Rust side. A real document produces tens of
 * thousands of records, and copying them across the boundary on every cursor
 * move would cost far more than the lookup they serve.
 *
 * Holds WebAssembly memory, so call `free()` when replacing it — a new
 * compilation produces a new instance and the old one is otherwise leaked.
 */
export class SyncTex {
  private readonly inner: wasm.SyncTex;

  constructor(text: string) {
    this.inner = new wasm.SyncTex(text);
  }

  get pageCount(): number {
    return this.inner.pageCount;
  }

  get recordCount(): number {
    return this.inner.recordCount;
  }

  /** Where on the page did `file:line` end up? */
  forwardSearch(file: string, line: number): ForwardResult | null {
    return (this.inner.forwardSearch(file, BigInt(line)) as ForwardResult | undefined) ?? null;
  }

  /** Which source line produced the point (`x`, `y`) on `page`? */
  inverseSearch(page: number, x: number, y: number): InverseResult | null {
    return (this.inner.inverseSearch(page, x, y) as InverseResult | undefined) ?? null;
  }

  free(): void {
    this.inner.free();
  }
}

/** The basename of a SyncTeX input path, for matching back to an editor tab. */
export function syncTexBasename(path: string): string {
  return wasm.syncTexBasename(path);
}

// ---------------------------------------------------------------------------
// BibTeX
// ---------------------------------------------------------------------------

export interface BibEntry {
  key: string;
  type: string;
  fields: Record<string, string>;
}

export function parseBib(src: string): BibEntry[] {
  const entries = wasm.parseBib(src) as Array<Omit<BibEntry, 'fields'> & { fields: Map<string, string> }>;
  return entries.map(entry => ({ ...entry, fields: Object.fromEntries(entry.fields) }));
}

export function parseBibKeys(src: string): string[] {
  return wasm.parseBibKeys(src);
}

/** A short "Author, Year" label for one entry, by key. */
export function bibEntryLabel(src: string, key: string): string | null {
  return wasm.bibEntryLabel(src, key) ?? null;
}

export interface NewBibEntry {
  key: string;
  type?: string;
  title?: string;
  author?: string;
  year?: string | number;
  journal?: string;
  doi?: string;
  url?: string;
}

/** Renders an entry, omitting fields with no meaningful value. */
export function formatBibEntry(entry: NewBibEntry): string {
  return wasm.formatBibEntry(
    entry.key,
    entry.type,
    entry.title,
    entry.author,
    entry.year === undefined ? undefined : String(entry.year),
    entry.journal,
    entry.doi,
    entry.url,
  );
}

/**
 * Appends an entry unless the key is already defined.
 *
 * `added` lets the caller skip a needless write and, under collaboration, a
 * needless broadcast.
 */
export function upsertBibEntry(
  bib: string,
  key: string,
  entry: string,
): { content: string; added: boolean } {
  return wasm.upsertBibEntry(bib, key, entry) as { content: string; added: boolean };
}

/** Derives a cite key, de-collided against `taken`. */
export function suggestCiteKey(
  author: string,
  year: string | number,
  title: string,
  taken: string[] = [],
): string {
  return wasm.suggestCiteKey(author, String(year), title, taken);
}

// ---------------------------------------------------------------------------
// LaTeX
// ---------------------------------------------------------------------------

export interface OutlineItem {
  level: number;
  depth: number;
  number: string;
  title: string;
  line: number;
  starred: boolean;
  id: string;
}

export interface DocumentIndex {
  labels: Record<string, string>;
  citeOrder: string[];
  outline: OutlineItem[];
  hasChapters: boolean;
}

/** The section outline of a source document, with line numbers. */
export function parseOutline(source: string): OutlineItem[] {
  return wasm.parseOutline(source) as OutlineItem[];
}

/** Counters, labels, citation order and outline for a whole document. */
export function indexDocument(source: string): DocumentIndex {
  return wasm.indexDocument(source) as DocumentIndex;
}

/** Word count of the document body, markup excluded. */
export function wordCount(source: string): number {
  return wasm.wordCount(source);
}
