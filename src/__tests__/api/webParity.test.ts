import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { webApi } from '../../api/web';
import { resetBlobStoreForTests } from '../../lib/localBlobStore';
import { resetTexFileStoreForTests } from '../../lib/texFileStore';
import { clearWorkspaceStoreForTests } from '../../lib/webWorkspaceStore';
import { IndexedDBAuxFileCache } from '../../compiler/AuxFileCache';
import { useAppStore } from '../../store/useAppStore';

describe('webApi desktop-parity behaviors (#2, #3)', () => {
  beforeEach(async () => {
    localStorage.clear();
    resetBlobStoreForTests();
    resetTexFileStoreForTests();
    await clearWorkspaceStoreForTests();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetBlobStoreForTests();
    resetTexFileStoreForTests();
    await clearWorkspaceStoreForTests();
  });

  it('computes SHA-256 contentHash and stores/reads binary PDF bytes without base64', async () => {
    const doc = await webApi.importPdf('paper.pdf');
    expect(doc.contentHash).toBe('');

    const bytes = new TextEncoder().encode('%PDF-1.7 test binary bytes');
    await webApi.storeFileBytes!(doc.id, bytes);

    const docs = await webApi.listDocuments();
    const updated = docs.find(d => d.id === doc.id)!;
    expect(updated.contentHash).toMatch(/^[0-9a-f]{64}$/);

    const readBin = await webApi.readPdfBinary!(doc.id);
    expect(Array.from(readBin)).toEqual(Array.from(bytes));
  });

  it('saves citation and highlight together and preserves concurrent annotations', async () => {
    const doc = await webApi.importPdf('citation-source.pdf');
    const highlight = {
      id: 'citation-highlight', docId: doc.id, text: 'selected passage', page: 3,
      x: 0.1, y: 0.2, w: 0.4, h: 0.025, color: 'yellow',
      quotePrefix: 'before', quoteSuffix: 'after', createdAt: '2026-12-07T00:00:00Z',
    };
    const citation = {
      id: 'citation', highlightId: highlight.id, docId: doc.id, bibtexKey: 'citationkey',
      author: 'Author', title: 'Paper', year: 2026, format: 'bibtex' as const,
      rawBibtex: '@article{citationkey}', createdAt: highlight.createdAt,
    };
    const [, ordinary] = await Promise.all([
      webApi.saveCitationWithHighlight(citation, highlight),
      webApi.createHighlight({ ...highlight, text: 'unrelated', page: 1 }),
    ]);
    expect(await webApi.listHighlights(doc.id)).toEqual(expect.arrayContaining([highlight, ordinary]));
    expect(await webApi.listCitations()).toEqual([citation]);

    const secondHighlight = { ...highlight, id: 'aborted-highlight', page: 5 };
    await expect(webApi.saveCitationWithHighlight({
      ...citation, id: 'aborted-citation', bibtexKey: 'CITATIONKEY', highlightId: secondHighlight.id,
    }, secondHighlight)).rejects.toThrow('Citation key is already in use');
    expect(await webApi.listHighlights(doc.id)).toHaveLength(2);
    expect(await webApi.listCitations()).toEqual([citation]);

    await webApi.deleteDocument(doc.id);
    await expect(webApi.saveCitationWithHighlight(citation, highlight)).rejects.toThrow('source PDF is no longer');
    expect(await webApi.listHighlights(doc.id)).toEqual([]);
    expect(await webApi.listCitations()).toEqual([]);
  });

  it('cascade-deletes highlights, notes, citations, provenance links, and PDF bytes on deleteDocument', async () => {
    const doc = await webApi.importPdf('cascade.pdf');
    await webApi.storeFileBytes!(doc.id, new TextEncoder().encode('%PDF-1.4'));

    const hl = await webApi.createHighlight({
      docId: doc.id, text: 'quote', page: 1, x: 0.1, y: 0.1, w: 0.2, h: 0.05,
      color: 'yellow', quotePrefix: '', quoteSuffix: '',
    });
    await webApi.createNote({
      highlightId: hl.id, docId: doc.id, content: 'note', aiGenerated: false, sourceText: 'quote',
    });
    await webApi.createCitation({
      docId: doc.id, highlightId: hl.id, bibtexKey: 'doe2025',
      author: 'Doe', title: 'Paper', year: 2025, format: 'bibtex', rawBibtex: '@article{doe2025}',
    });
    await webApi.createProvenanceLink({
      highlightId: hl.id, texProjectId: 'p1', texFile: 'main.tex', citeKey: 'doe2025', snippet: 'quote',
    });

    await webApi.deleteDocument(doc.id);

    expect(await webApi.listDocuments()).toHaveLength(0);
    expect(await webApi.listHighlights(doc.id)).toHaveLength(0);
    expect(await webApi.listNotes(doc.id)).toHaveLength(0);
    expect(await webApi.listCitations()).toHaveLength(0);
    expect(await webApi.listProvenanceLinks(hl.id)).toHaveLength(0);
    expect((await webApi.readPdfBinary!(doc.id)).length).toBe(0);
  });

  it('openPdf creates a Blob URL and opens it in a new browser tab', async () => {
    const doc = await webApi.importPdf('view.pdf');
    await webApi.storeFileBytes!(doc.id, new TextEncoder().encode('%PDF-1.7'));

    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:papyr-test-pdf');
    const url = await webApi.openPdf(doc.id);

    expect(url).toBe('blob:papyr-test-pdf');
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith('blob:papyr-test-pdf', '_blank', 'noopener,noreferrer');
  });

  it('cleanTexAux clears cached auxiliary files for the project and reports removed names', async () => {
    const cache = new IndexedDBAuxFileCache();
    await cache.store('proj-aux', new Map([
      ['main.aux', new TextEncoder().encode('\\relax')],
      ['main.bbl', new TextEncoder().encode('\\begin{thebibliography}')],
    ]));

    const removed = await webApi.cleanTexAux('proj-aux');
    expect(removed.sort()).toEqual(['main.aux', 'main.bbl']);
    expect(await cache.retrieve('proj-aux')).toBeNull();
  });

  it('readCompiledPdf returns base64 bytes for the active compiled project PDF', async () => {
    const pdfBytes = new TextEncoder().encode('%PDF-1.5 compiled');
    useAppStore.setState({
      compiledPdfProjectId: 'proj-1',
      compiledPdfBlobUrl: 'blob:compiled-1',
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(pdfBytes, { status: 200, headers: { 'Content-Type': 'application/pdf' } }),
    );

    const b64 = await webApi.readCompiledPdf('proj-1');
    expect(atob(b64)).toBe('%PDF-1.5 compiled');
    await expect(webApi.readCompiledPdf('other-proj')).rejects.toThrow(/No compiled PDF/);
  });

  it('exportWorkspace includes IndexedDB LaTeX files and provenance links in the download', async () => {
    const proj = await webApi.createTexProject('Thesis');
    await webApi.saveTexFile(proj.id, 'chapter1.tex', '\\section{Intro}');
    await webApi.createProvenanceLink({
      highlightId: 'h1', texProjectId: proj.id, texFile: 'chapter1.tex', citeKey: 'ref1', snippet: 'text',
    });

    let capturedBlob: Blob | null = null;
    vi.spyOn(URL, 'createObjectURL').mockImplementation((b: Blob | MediaSource) => {
      capturedBlob = b as Blob;
      return 'blob:export';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    await webApi.exportWorkspace('unused');
    expect(capturedBlob).not.toBeNull();
    const exported = JSON.parse(await capturedBlob!.text());
    expect(exported.texFiles[proj.id]['chapter1.tex']).toBe('\\section{Intro}');
    expect(exported.texFiles[proj.id]['main.tex']).toContain('\\documentclass');
    expect(exported.provenanceLinks).toHaveLength(1);
  });
});
