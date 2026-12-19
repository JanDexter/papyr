import { describe, it, expect, beforeEach, vi } from 'vitest';
import { invoke, __setMockResponse, __clearMockResponses } from '../../__mocks__/@tauri-apps/api/core';

// Mock @tauri-apps/api/core before importing the store
vi.mock('@tauri-apps/api/core', () => import('../../__mocks__/@tauri-apps/api/core'));
vi.mock('@tauri-apps/api/webview', () => import('../../__mocks__/@tauri-apps/api/webview'));
vi.mock('@tauri-apps/plugin-dialog', () => import('../../__mocks__/@tauri-apps/plugin-dialog'));

// Mock the collab workspaceApi since it uses fetch
vi.mock('../../collab/workspaceApi', () => ({
  createWorkspace: vi.fn(),
  joinWorkspace: vi.fn(),
  texRoomId: vi.fn(),
}));

import { useAppStore } from '../../store/useAppStore';
import * as projectSession from '../../p2p/projectSession';
import { useSecureLinkStore } from '../../p2p/linkStore';
import type { Document, Note, Citation, Highlight, TexProject, Synthesis } from '../../api/types';

// Sample data
const sampleDoc: Document = {
  id: 'doc-1', title: 'Test Paper', author: 'Jane Doe', year: 2024,
  filePath: '/path/to/file.pdf', indexedAt: '2024-01-01T00:00:00Z',
  contentHash: 'abc123', blobSyncedAt: null,
};

const sampleNote: Note = {
  id: 'note-1', highlightId: 'hl-1', docId: 'doc-1',
  content: 'This is a test note', aiGenerated: false,
  sourceText: 'quoted text', createdAt: '2024-01-01T00:00:00Z',
};

const sampleCitation: Citation = {
  id: 'cit-1', docId: 'doc-1', highlightId: 'hl-1',
  bibtexKey: 'doe2024', author: 'Jane Doe', title: 'Test Paper',
  year: 2024, format: 'bibtex', rawBibtex: '@article{doe2024, author={Jane Doe}}',
  createdAt: '2024-01-01T00:00:00Z',
};

const sampleHighlight: Highlight = {
  id: 'hl-1', docId: 'doc-1', text: 'highlighted text',
  page: 1, x: 10, y: 20, w: 100, h: 20, color: '#ffff00',
  quotePrefix: '', quoteSuffix: '',
  createdAt: '2024-01-01T00:00:00Z',
};

const sampleTexProject: TexProject = {
  id: 'tex-1', name: 'My Thesis', rootFile: 'main.tex',
  bibFile: 'references.bib', createdAt: '2024-01-01T00:00:00Z',
};

const sampleSynthesis: Synthesis = {
  content: '{"threads":[],"synthesis":"Test synthesis"}',
  noteCount: 5, generatedAt: '2024-01-01T00:00:00Z',
};

describe('useAppStore', () => {
  beforeEach(() => {
    __clearMockResponses();
    invoke.mockClear();
    // Reset the store between tests
    useAppStore.setState({
      documents: [],
      notes: [],
      citations: [],
      highlights: [],
      texProjects: [],
      synthesis: null,
      isLoading: true,
      isSynthesizing: false,
      synthesisError: null,
      activeDocument: null,
      collabWorkspaceId: null,
      collabToken: null,
    });
  });

  describe('loadAll', () => {
    it('should load all data from backend and update state', async () => {
      __setMockResponse('list_documents', [sampleDoc]);
      __setMockResponse('list_notes', [sampleNote]);
      __setMockResponse('list_citations', [sampleCitation]);
      __setMockResponse('list_highlights', [sampleHighlight]);
      __setMockResponse('list_tex_projects', [sampleTexProject]);
      __setMockResponse('get_synthesis', sampleSynthesis);

      await useAppStore.getState().loadAll();

      const state = useAppStore.getState();
      expect(state.documents).toEqual([sampleDoc]);
      expect(state.notes).toEqual([sampleNote]);
      expect(state.citations).toEqual([sampleCitation]);
      expect(state.highlights).toEqual([sampleHighlight]);
      expect(state.texProjects).toEqual([sampleTexProject]);
      expect(state.synthesis).toEqual(sampleSynthesis);
      expect(state.isLoading).toBe(false);
    });

    it('should set isLoading to false even on error', async () => {
      __setMockResponse('list_documents', () => { throw new Error('DB error'); });

      await useAppStore.getState().loadAll();

      expect(useAppStore.getState().isLoading).toBe(false);
    });
  });

  describe('deleteTexProject', () => {
    it('keeps the project and its link if deleting the files fails', async () => {
      const link = { capability: 'e1.secret', relayUrl: 'https://relay.test', createdAt: '2024-01-01T00:00:00Z' };
      useSecureLinkStore.getState().setLink(sampleTexProject.id, link);
      useAppStore.setState({ texProjects: [sampleTexProject], activeTexProject: sampleTexProject });
      __setMockResponse('delete_tex_project', () => { throw new Error('file in use'); });
      await expect(useAppStore.getState().deleteTexProject(sampleTexProject.id)).rejects.toThrow('file in use');
      expect(useSecureLinkStore.getState().links[sampleTexProject.id]).toEqual(link);
      expect(useAppStore.getState().activeTexProject).toEqual(sampleTexProject);
    });

    it('drains and forgets only the deleted project secure session before deleting its files', async () => {
      const otherProject = { ...sampleTexProject, id: 'tex-2', name: 'Other project' };
      useAppStore.setState({ texProjects: [sampleTexProject, otherProject], activeTexProject: sampleTexProject });
      const link = { capability: 'e1.secret', relayUrl: 'https://relay.test', createdAt: '2024-01-01T00:00:00Z' };
      useSecureLinkStore.getState().setLink(sampleTexProject.id, link);
      useSecureLinkStore.getState().setLink(otherProject.id, link);

      let finishDrain!: () => void;
      const drained = new Promise<void>(resolve => { finishDrain = resolve; });
      const forget = vi.spyOn(projectSession, 'forgetSession').mockImplementation(async (id) => {
        expect(id).toBe(sampleTexProject.id);
        expect(useSecureLinkStore.getState().links[id]).toBeUndefined();
        return drained;
      });

      const deletion = useAppStore.getState().deleteTexProject(sampleTexProject.id);
      await Promise.resolve();
      expect(forget).toHaveBeenCalledOnce();
      expect(invoke).not.toHaveBeenCalledWith('delete_tex_project', { projectId: sampleTexProject.id });
      expect(useSecureLinkStore.getState().links[otherProject.id]).toEqual(link);

      finishDrain();
      await deletion;

      expect(invoke).toHaveBeenCalledWith('delete_tex_project', { projectId: sampleTexProject.id });
      expect(useAppStore.getState().texProjects).toEqual([otherProject]);
      expect(useAppStore.getState().activeTexProject).toEqual(otherProject);
      forget.mockRestore();
    });
  });

  describe('importPdf', () => {
    it('should call import_pdf and prepend document to state', async () => {
      __setMockResponse('import_pdf', sampleDoc);

      const result = await useAppStore.getState().importPdf('/path/to/file.pdf');

      expect(invoke).toHaveBeenCalledWith('import_pdf', { path: '/path/to/file.pdf' });
      expect(result).toEqual(sampleDoc);
      expect(useAppStore.getState().documents).toEqual([sampleDoc]);
    });

    it('should prepend new documents before existing ones', async () => {
      const existingDoc: Document = { ...sampleDoc, id: 'doc-0', title: 'Existing' };
      useAppStore.setState({ documents: [existingDoc] });
      __setMockResponse('import_pdf', sampleDoc);

      await useAppStore.getState().importPdf('/path/to/file.pdf');

      const docs = useAppStore.getState().documents;
      expect(docs[0]).toEqual(sampleDoc);
      expect(docs[1]).toEqual(existingDoc);
    });
  });

  describe('createNote', () => {
    it('should call create_note and prepend note to state', async () => {
      __setMockResponse('create_note', sampleNote);
      const payload = {
        highlightId: 'hl-1', docId: 'doc-1',
        content: 'This is a test note', aiGenerated: false, sourceText: 'quoted text',
      };

      const result = await useAppStore.getState().createNote(payload);

      expect(invoke).toHaveBeenCalledWith('create_note', payload);
      expect(result).toEqual(sampleNote);
      expect(useAppStore.getState().notes).toEqual([sampleNote]);
    });
  });

  describe('updateNote', () => {
    it('should call update_note and update content in state', async () => {
      useAppStore.setState({ notes: [sampleNote] });
      __setMockResponse('update_note', undefined);

      await useAppStore.getState().updateNote('note-1', 'Updated content');

      expect(invoke).toHaveBeenCalledWith('update_note', { id: 'note-1', content: 'Updated content' });
      expect(useAppStore.getState().notes[0].content).toBe('Updated content');
    });
  });

  describe('deleteNote', () => {
    it('should call delete_note and remove note from state', async () => {
      useAppStore.setState({ notes: [sampleNote] });
      __setMockResponse('delete_note', undefined);

      await useAppStore.getState().deleteNote('note-1');

      expect(invoke).toHaveBeenCalledWith('delete_note', { id: 'note-1' });
      expect(useAppStore.getState().notes).toEqual([]);
    });
  });

  describe('createCitation', () => {
    it('should call create_citation and prepend citation to state', async () => {
      __setMockResponse('create_citation', sampleCitation);
      const payload = {
        docId: 'doc-1', highlightId: 'hl-1', bibtexKey: 'doe2024',
        author: 'Jane Doe', title: 'Test Paper', year: 2024,
        format: 'bibtex' as const, rawBibtex: '@article{doe2024, author={Jane Doe}}',
      };

      const result = await useAppStore.getState().createCitation(payload);

      expect(invoke).toHaveBeenCalledWith('create_citation', payload);
      expect(result).toEqual(sampleCitation);
      expect(useAppStore.getState().citations).toEqual([sampleCitation]);
    });
  });

  describe('createCitationFromSelection', () => {
    const selection = {
      page: 2, text: 'The measured result', x: 0.15, y: 0.3, w: 0.4, h: 0.025,
      quotePrefix: 'Section 2', quoteSuffix: 'The next line',
    };

    it('saves an exact source and reuses its citation after a small geometry change', async () => {
      __setMockResponse('save_citation_with_highlight', undefined);
      useAppStore.setState({ citations: [{ ...sampleCitation, highlightId: '' }] });
      const create = useAppStore.getState().createCitationFromSelection;
      const citation = await create(sampleDoc, selection);
      const [highlight] = useAppStore.getState().highlights;
      expect(highlight).toMatchObject({ ...selection, docId: sampleDoc.id });
      expect(citation).toMatchObject({ docId: sampleDoc.id, highlightId: highlight.id });
      expect(invoke).toHaveBeenCalledWith('save_citation_with_highlight', { citation, highlight });

      const repeated = await create(sampleDoc, { ...selection, x: selection.x + 0.00015 });
      expect(repeated).toBe(citation);
      expect(useAppStore.getState().citations).toHaveLength(2);
      expect(invoke).toHaveBeenCalledTimes(1);
    });

    it('gives different pages, passages and documents distinct TeX-safe keys', async () => {
      __setMockResponse('save_citation_with_highlight', undefined);
      const create = useAppStore.getState().createCitationFromSelection;
      const doc = { ...sampleDoc, author: 'Álvarez & Co', title: 'Paper #1 {notes}_rev' };
      const first = await create(doc, selection);
      const otherPage = await create(doc, { ...selection, page: 3 });
      const otherPassage = await create(doc, { ...selection, y: 0.6 });
      const otherDocument = await create({ ...doc, id: 'different-pdf' }, selection);
      const keys = [first, otherPage, otherPassage, otherDocument].map(c => c.bibtexKey);
      expect(new Set(keys).size).toBe(4);
      expect(keys[0]).toMatch(/^alvarez2024p2-[0-9a-f]{12}$/);
      expect(keys[1]).toMatch(/^alvarez2024p3-[0-9a-f]{12}$/);
      expect(first.rawBibtex).toContain('Paper \\#1 \\{notes\\}\\_rev');
      expect(first.rawBibtex).toContain('Álvarez \\& Co');
    });
  });

  describe('deleteCitation', () => {
    it('should call delete_citation and remove citation from state', async () => {
      useAppStore.setState({ citations: [sampleCitation] });
      __setMockResponse('delete_citation', undefined);

      await useAppStore.getState().deleteCitation('cit-1');

      expect(invoke).toHaveBeenCalledWith('delete_citation', { id: 'cit-1' });
      expect(useAppStore.getState().citations).toEqual([]);
    });
  });

  describe('exportBibtex', () => {
    it('should call export_bibtex and return the bibtex string', async () => {
      const bibContent = '@article{doe2024, author={Jane Doe}}';
      __setMockResponse('export_bibtex', bibContent);

      const result = await useAppStore.getState().exportBibtex();

      expect(invoke).toHaveBeenCalledWith('export_bibtex');
      expect(result).toBe(bibContent);
    });
  });

  describe('generateSynthesis', () => {
    it('should set error if fewer than 5 notes', async () => {
      useAppStore.setState({ notes: [sampleNote, sampleNote, sampleNote] }); // 3 notes

      await useAppStore.getState().generateSynthesis();

      const state = useAppStore.getState();
      expect(state.synthesisError).toBe('Need at least 5 notes to synthesise');
      expect(state.isSynthesizing).toBe(false);
      // Should not call AI
      expect(invoke).not.toHaveBeenCalledWith('ai_complete', expect.anything());
    });

    it('should call ai_complete and save_synthesis with enough notes', async () => {
      const fiveNotes: Note[] = Array.from({ length: 5 }, (_, i) => ({
        ...sampleNote,
        id: `note-${i}`,
        content: `Note content ${i}`,
      }));
      useAppStore.setState({
        notes: fiveNotes,
        documents: [sampleDoc],
        aiMode: 'local',
        localEndpoint: 'http://localhost:11434',
        cloudApiKey: '',
        cloudProvider: 'openai',
      });

      const aiResponse = '{"threads":[{"title":"Theme A","summary":"Summary A"}],"synthesis":"Overall synthesis"}';
      __setMockResponse('ai_complete', aiResponse);
      __setMockResponse('save_synthesis', {
        content: aiResponse,
        noteCount: 5,
        generatedAt: '2024-01-01T00:00:00Z',
      });

      await useAppStore.getState().generateSynthesis();

      expect(invoke).toHaveBeenCalledWith('ai_complete', expect.objectContaining({
        mode: 'local',
        provider: 'openai',
      }));
      expect(invoke).toHaveBeenCalledWith('save_synthesis', expect.objectContaining({
        noteCount: 5,
      }));
      const state = useAppStore.getState();
      expect(state.synthesis).not.toBeNull();
      expect(state.isSynthesizing).toBe(false);
      expect(state.synthesisError).toBeNull();
    });
  });
});
