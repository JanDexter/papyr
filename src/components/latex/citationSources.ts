import type { Citation, Document, Highlight } from '../../api';
import { parseBib, type BibEntry } from '../../core';
import type { FileBackend } from '../../editor/projectFiles';
import { maskLatexComments } from '../../editor/citationLinks';

export interface CitationSource {
  document: Document;
  highlight: Highlight | null;
}

function uniqueByKey<T>(items: readonly T[], getKey: (item: T) => string): Map<string, T | null> {
  const result = new Map<string, T | null>();
  for (const item of items) {
    const key = getKey(item).toLowerCase();
    result.set(key, result.has(key) ? null : item);
  }
  return result;
}

function sameReference(projectEntry: BibEntry, libraryEntry: BibEntry): boolean {
  const field = (entry: BibEntry, name: string) => (entry.fields[name] ?? '').replace(/\s+/g, ' ').trim();
  return projectEntry.key === libraryEntry.key && !!field(libraryEntry, 'title')
    && ['title', 'author', 'year'].every(name => field(projectEntry, name) === field(libraryEntry, name));
}

/** A key can be reused for an unrelated reference in a different project. Check the entry as well. */
export function matchCitationReferences(entries: readonly BibEntry[], citations: readonly Citation[]): Map<string, string> {
  const projectEntries = uniqueByKey(entries, entry => entry.key);
  const libraryEntries = uniqueByKey(citations, citation => citation.bibtexKey);
  const references = new Map<string, string>();
  for (const [key, citation] of libraryEntries) {
    const projectEntry = projectEntries.get(key);
    if (!citation || !projectEntry) continue;
    const [libraryEntry] = parseBib(citation.rawBibtex);
    if (libraryEntry && citation.bibtexKey === libraryEntry.key && sameReference(projectEntry, libraryEntry)) {
      references.set(projectEntry.key, citation.id);
    }
  }
  return references;
}

export async function readCitationReferences(files: FileBackend | null, citations: readonly Citation[]): Promise<Map<string, string>> {
  if (!files || citations.length === 0) return new Map();
  try {
    const filenames = await files.list();
    const texSources = await Promise.all(filenames.filter(name => /\.tex$/i.test(name)).map(name => files.read(name)));
    const bibliographyNames = new Set<string>();
    const manualKeys = new Set<string>();
    for (const tex of texSources) {
      const source = maskLatexComments(tex);
      for (const match of source.matchAll(/\\(bibliography|addbibresource)\s*(?:\[[^\]]*\]\s*)?\{([^{}]+)\}/g)) {
        for (const path of match[2].split(',')) {
          const name = path.trim().replace(/^\.\//, '');
          if (!/\.bib$/i.test(name) && match[1] === 'bibliography') bibliographyNames.add(`${name}.bib`);
          else bibliographyNames.add(name);
        }
      }
      for (const match of source.matchAll(/\\bibitem\s*(?:\[[^\]]*\]\s*)?\{([^{}]+)\}/g)) {
        manualKeys.add(match[1].trim().toLowerCase());
      }
    }
    const bibliographyFiles = filenames.filter(name => bibliographyNames.has(name));
    const entries = await Promise.all(bibliographyFiles.map(async name => parseBib(await files.read(name))));
    return matchCitationReferences(entries.flat().filter(entry => !manualKeys.has(entry.key.toLowerCase())), citations);
  } catch (error) {
    // Bibliography lookup is optional for compilation. A failed read must never point to the wrong paper.
    console.warn('Could not resolve citation sources:', error);
    return new Map();
  }
}

export function resolveCitationSources(
  references: ReadonlyMap<string, string>,
  citations: readonly Citation[],
  documents: readonly Document[],
  highlights: readonly Highlight[],
): Map<string, CitationSource> {
  const citationsById = new Map(citations.map(citation => [citation.id, citation]));
  const documentsById = new Map(documents.map(document => [document.id, document]));
  const highlightsById = new Map(highlights.map(highlight => [highlight.id, highlight]));
  const sources = new Map<string, CitationSource>();
  for (const [key, id] of references) {
    const citation = citationsById.get(id);
    if (!citation || citation.bibtexKey !== key) continue;
    const document = documentsById.get(citation.docId);
    if (!document) continue;
    const highlight = highlightsById.get(citation.highlightId);
    const inDocument = highlight?.docId === document.id && Number.isInteger(highlight.page) && highlight.page > 0;
    sources.set(key, { document, highlight: inDocument ? highlight : null });
  }
  return sources;
}
