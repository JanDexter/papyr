/* tslint:disable */
/* eslint-disable */

/**
 * Parsed SyncTeX data, held on the Rust side.
 *
 * The record list for a real document runs to tens of thousands of entries.
 * Copying that across the boundary on every cursor move would dominate the
 * cost of the lookup it exists to serve, so the data stays here and only the
 * answer crosses.
 */
export class SyncTex {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Where on the page did `file:line` end up?
     *
     * Returns `{ page, x, y, width, height }` in PDF points, or `undefined`.
     */
    forwardSearch(file: string, line: bigint): any;
    /**
     * Which source line produced the point (`x`, `y`) on `page`?
     *
     * Returns `{ file, line }`, or `undefined`.
     */
    inverseSearch(page: number, x: number, y: number): any;
    /**
     * Parses an uncompressed `.synctex` file.
     */
    constructor(text: string);
    /**
     * Highest page number the file mentions.
     */
    readonly pageCount: number;
    /**
     * Number of records parsed. Useful for asserting a file loaded.
     */
    readonly recordCount: number;
}

/**
 * A short "Author, Year" label for one entry, by key.
 */
export function bibEntryLabel(src: string, key: string): string | undefined;

/**
 * Renders a BibTeX entry, omitting fields with no meaningful value.
 */
export function formatBibEntry(key: string, entry_type?: string | null, title?: string | null, author?: string | null, year?: string | null, journal?: string | null, doi?: string | null, url?: string | null): string;

/**
 * Counters, labels, citation order and outline for a document.
 *
 * Takes source rather than a node tree so the tree never has to cross the
 * boundary twice.
 */
export function indexDocument(source: string): any;

/**
 * Parses a .bib file into `BibEntry[]`: `{ key, type, fields }`.
 */
export function parseBib(src: string): any;

/**
 * Cite keys in file order, de-duplicated.
 */
export function parseBibKeys(src: string): string[];

/**
 * Parses LaTeX source into a node tree.
 */
export function parseLatex(source: string): any;

/**
 * Parses raw TeX engine log output into diagnostics.
 *
 * Returns `CompileError[]`: `{ line, message, type }`, errors first then
 * warnings, each ordered by line.
 */
export function parseLog(log: string): any;

/**
 * The section outline of a source document, with line numbers.
 */
export function parseOutline(source: string): any;

/**
 * Splits a document, returning `{ preamble, body }` as node trees.
 */
export function splitDocument(source: string): any;

/**
 * Derives a cite key, de-collided against `taken`.
 */
export function suggestCiteKey(author: string, year: string, title: string, taken: string[]): string;

/**
 * The basename of a SyncTeX input path, for matching back to an editor tab.
 */
export function syncTexBasename(path: string): string;

/**
 * Appends an entry unless the key is already defined.
 *
 * Returns `{ content, added }` so the caller can skip a needless write — and,
 * under collaboration, a needless broadcast.
 */
export function upsertBibEntry(bib: string, key: string, entry: string): any;

/**
 * Word count of the document body, markup excluded.
 */
export function wordCount(source: string): number;
