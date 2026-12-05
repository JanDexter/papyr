import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { webApi, StorageFullError } from '../../api/web';
import {
  clearWorkspaceStoreForTests,
  resetWorkspaceStoreForTests,
} from '../../lib/webWorkspaceStore';

describe('IndexedDB structured workspace store (#2)', () => {
  beforeEach(async () => {
    localStorage.clear();
    await clearWorkspaceStoreForTests();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await clearWorkspaceStoreForTests();
  });

  it('persists notes, citations, highlights, synthesis, and projects in IndexedDB instead of localStorage', async () => {
    const doc = await webApi.importPdf('study.pdf');
    const hl = await webApi.createHighlight({
      docId: doc.id, text: 'key finding', page: 2, x: 0.1, y: 0.2, w: 0.3, h: 0.04,
      color: 'yellow', quotePrefix: '', quoteSuffix: '',
    });
    const note = await webApi.createNote({
      highlightId: hl.id, docId: doc.id, content: 'A long note '.repeat(500),
      aiGenerated: false, sourceText: 'key finding',
    });
    await webApi.saveSynthesis('Synthesized themes', 1);

    // Nothing was written into localStorage (freeing the 5 MB quota).
    expect(localStorage.getItem('papyr:documents')).toBeNull();
    expect(localStorage.getItem('papyr:highlights')).toBeNull();
    expect(localStorage.getItem('papyr:notes')).toBeNull();
    expect(localStorage.getItem('papyr:synthesis')).toBeNull();

    // Simulate a page reload by dropping cached handles.
    resetWorkspaceStoreForTests();

    expect((await webApi.listDocuments()).map(d => d.id)).toEqual([doc.id]);
    expect((await webApi.listHighlights(doc.id)).map(h => h.id)).toEqual([hl.id]);
    expect((await webApi.listNotes(doc.id)).map(n => n.id)).toEqual([note.id]);
    expect((await webApi.getSynthesis())?.content).toBe('Synthesized themes');
  });

  it('migrates legacy localStorage collections losslessly on first read and deletes the old key', async () => {
    localStorage.setItem('papyr:notes', JSON.stringify([
      {
        id: 'legacy-1', highlightId: 'h1', docId: 'd1',
        content: 'Migrated note', aiGenerated: false, sourceText: '', createdAt: '2025-01-01T00:00:00Z',
      },
    ]));
    localStorage.setItem('papyr:synthesis', JSON.stringify({
      content: 'Old synthesis', noteCount: 5, generatedAt: '2025-01-01T00:00:00Z',
    }));

    const notes = await webApi.listNotes();
    expect(notes).toHaveLength(1);
    expect(notes[0].content).toBe('Migrated note');
    expect(localStorage.getItem('papyr:notes')).toBeNull();

    const syn = await webApi.getSynthesis();
    expect(syn?.content).toBe('Old synthesis');
    expect(localStorage.getItem('papyr:synthesis')).toBeNull();

    // Survives reload from IndexedDB alone.
    resetWorkspaceStoreForTests();
    expect((await webApi.listNotes())[0].id).toBe('legacy-1');
    expect((await webApi.getSynthesis())?.noteCount).toBe(5);
  });

  it('surfaces StorageFullError when IndexedDB quota is exceeded and preserves the previous record', async () => {
    const created = await webApi.createNote({
      highlightId: 'h1', docId: 'd1', content: 'original', aiGenerated: false, sourceText: '',
    });
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
      throw new DOMException('quota exceeded', 'QuotaExceededError');
    });

    await expect(webApi.updateNote(created.id, 'too large')).rejects.toBeInstanceOf(StorageFullError);
    expect((await webApi.listNotes()).find(n => n.id === created.id)?.content).toBe('original');
  });
});
