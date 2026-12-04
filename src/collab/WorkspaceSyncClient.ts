import * as Y from 'yjs';
import { SyncClient } from './SyncClient';
import { userLibraryRoomId } from './workspaceApi';
import type { SyncStatus } from './SyncClient';
import type { DocumentMeta, NoteMeta, CitationMeta, HighlightMeta } from './types';
import { api } from '../api';
import type { Document, Note, Citation, Highlight } from '../api';

export interface WorkspaceSyncClientOptions {
  serverUrl: string;
  /** The signed-in user whose library this is. */
  userId: string;
  token: string;
  onStatusChange?: (status: SyncStatus) => void;
  onPendingChange?: (count: number) => void;
}

type StoreGetter = () => {
  documents: Document[];
  notes: Note[];
  citations: Citation[];
  highlights: Highlight[];
  collabServerUrl: string;
  collabToken: string | null;
};

type StoreSetter = (partial: Record<string, unknown>) => void;

/**
 * Manages Yjs-based CRDT sync for library metadata (documents, notes,
 * citations, highlights) and bridges local Zustand state <-> Y.Maps.
 *
 * This used to run in a shared workspace room that anyone holding the
 * workspace id could join. A library is personal, not collaborative, so it
 * now syncs in the user's own room — which keeps it working across that
 * person's devices while making it unreachable to anyone else. Document
 * collaboration is a separate concern, handled by project rooms.
 *
 * Echo-loop prevention: a `_applyingRemote` flag suppresses the store
 * subscription from pushing back changes that just came from the network.
 */
export class WorkspaceSyncClient {
  private readonly doc: Y.Doc;
  private readonly syncClient: SyncClient;

  private readonly documentsMap: Y.Map<DocumentMeta>;
  private readonly notesMap: Y.Map<NoteMeta>;
  private readonly citationsMap: Y.Map<CitationMeta>;
  private readonly highlightsMap: Y.Map<HighlightMeta>;

  private _applyingRemote = false;
  private _applyingLocal = false;
  private unsubscribe: (() => void) | null = null;

  constructor(options: WorkspaceSyncClientOptions) {
    this.doc = new Y.Doc();

    this.documentsMap = this.doc.getMap<DocumentMeta>('documents');
    this.notesMap = this.doc.getMap<NoteMeta>('notes');
    this.citationsMap = this.doc.getMap<CitationMeta>('citations');
    this.highlightsMap = this.doc.getMap<HighlightMeta>('highlights');

    const roomId = userLibraryRoomId(options.userId);
    this.syncClient = new SyncClient({
      serverUrl: options.serverUrl,
      roomId,
      token: options.token,
      doc: this.doc,
      onStatusChange: options.onStatusChange,
      onPendingChange: options.onPendingChange,
    });
  }

  /** Start syncing — call after subscribing to the store. */
  connect(getState: StoreGetter, setState: StoreSetter): void {
    // Seed Y.Maps with current local state
    this.pushLocalState(getState());

    // Observe remote changes on each Y.Map
    this.documentsMap.observe((_event) => {
      if (this._applyingLocal) return;
      this._applyingRemote = true;
      try {
        this.applyRemoteDocuments(getState, setState);
      } finally {
        this._applyingRemote = false;
      }
    });

    this.notesMap.observe((_event) => {
      if (this._applyingLocal) return;
      this._applyingRemote = true;
      try {
        this.applyRemoteNotes(getState, setState);
      } finally {
        this._applyingRemote = false;
      }
    });

    this.citationsMap.observe((_event) => {
      if (this._applyingLocal) return;
      this._applyingRemote = true;
      try {
        this.applyRemoteCitations(getState, setState);
      } finally {
        this._applyingRemote = false;
      }
    });

    this.highlightsMap.observe((_event) => {
      if (this._applyingLocal) return;
      this._applyingRemote = true;
      try {
        this.applyRemoteHighlights(getState, setState);
      } finally {
        this._applyingRemote = false;
      }
    });

    this.syncClient.connect();
  }

  /** Subscribe to the Zustand store to push local changes to Y.Maps. */
  subscribeToStore(subscribe: (listener: () => void) => () => void, getState: StoreGetter): void {
    this.unsubscribe = subscribe(() => {
      if (this._applyingRemote) return;
      this._applyingLocal = true;
      try {
        this.pushLocalState(getState());
      } finally {
        this._applyingLocal = false;
      }
    });
  }

  disconnect(): void {
    this.syncClient.destroy();
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.doc.destroy();
  }

  getStatus(): SyncStatus {
    return this.syncClient.getStatus();
  }

  // ─── Push local → Y.Maps ────────────────────────────────────────────

  private pushLocalState(state: {
    documents: Document[];
    notes: Note[];
    citations: Citation[];
    highlights: Highlight[];
  }): void {
    this.doc.transact(() => {
      for (const doc of state.documents) {
        const meta: DocumentMeta = {
          title: doc.title,
          author: doc.author,
          year: doc.year,
          contentHash: doc.contentHash,
        };
        const existing = this.documentsMap.get(doc.id);
        if (!existing || !shallowEqual(existing, meta)) {
          this.documentsMap.set(doc.id, meta);
        }
      }

      for (const note of state.notes) {
        const meta: NoteMeta = {
          content: note.content,
          docId: note.docId,
          highlightId: note.highlightId,
          sourceText: note.sourceText,
          aiGenerated: note.aiGenerated,
        };
        const existing = this.notesMap.get(note.id);
        if (!existing || !shallowEqual(existing, meta)) {
          this.notesMap.set(note.id, meta);
        }
      }

      for (const cit of state.citations) {
        const meta: CitationMeta = {
          bibtexKey: cit.bibtexKey,
          author: cit.author,
          title: cit.title,
          year: cit.year,
          docId: cit.docId,
          highlightId: cit.highlightId,
          format: cit.format,
          rawBibtex: cit.rawBibtex,
        };
        const existing = this.citationsMap.get(cit.id);
        if (!existing || !shallowEqual(existing, meta)) {
          this.citationsMap.set(cit.id, meta);
        }
      }

      for (const hl of state.highlights) {
        const meta: HighlightMeta = {
          docId: hl.docId,
          text: hl.text,
          page: hl.page,
          x: hl.x,
          y: hl.y,
          w: hl.w,
          h: hl.h,
          color: hl.color,
        };
        const existing = this.highlightsMap.get(hl.id);
        if (!existing || !shallowEqual(existing, meta)) {
          this.highlightsMap.set(hl.id, meta);
        }
      }
    });
  }

  // ─── Apply remote → Zustand store ───────────────────────────────────

  private applyRemoteDocuments(getState: StoreGetter, setState: StoreSetter): void {
    const current = getState().documents;
    const currentMap = new Map(current.map(d => [d.id, d]));
    const updated: Document[] = [...current];
    let changed = false;

    for (const [id, meta] of this.documentsMap.entries()) {
      const existing = currentMap.get(id);
      if (!existing) {
        // New document from remote — check if we need to download the blob
        const newDoc: Document = {
          id,
          title: meta.title,
          author: meta.author,
          year: meta.year,
          contentHash: meta.contentHash,
          filePath: '',
          indexedAt: new Date().toISOString(),
          blobSyncedAt: null,
        };
        updated.push(newDoc);
        changed = true;

        // Trigger download of the actual PDF if a content hash is present
        if (meta.contentHash) {
          this.downloadMissingDocument(meta.contentHash, getState);
        }
      } else if (
        existing.title !== meta.title ||
        existing.author !== meta.author ||
        existing.year !== meta.year ||
        existing.contentHash !== meta.contentHash
      ) {
        // Update existing document metadata
        const idx = updated.findIndex(d => d.id === id);
        if (idx !== -1) {
          updated[idx] = { ...updated[idx], title: meta.title, author: meta.author, year: meta.year, contentHash: meta.contentHash };
          changed = true;

          // If the content hash changed and we don't have it, download
          if (meta.contentHash && meta.contentHash !== existing.contentHash) {
            this.downloadMissingDocument(meta.contentHash, getState);
          }
        }
      }
    }

    if (changed) {
      setState({ documents: updated });
    }
  }

  private applyRemoteNotes(getState: StoreGetter, setState: StoreSetter): void {
    const current = getState().notes;
    const currentMap = new Map(current.map(n => [n.id, n]));
    const updated: Note[] = [...current];
    let changed = false;

    for (const [id, meta] of this.notesMap.entries()) {
      const existing = currentMap.get(id);
      if (!existing) {
        const newNote: Note = {
          id,
          content: meta.content,
          docId: meta.docId,
          highlightId: meta.highlightId,
          sourceText: meta.sourceText,
          aiGenerated: meta.aiGenerated,
          createdAt: new Date().toISOString(),
        };
        updated.push(newNote);
        changed = true;
        // Persist to local SQLite
        api.createNote({
          content: meta.content,
          docId: meta.docId,
          highlightId: meta.highlightId,
          sourceText: meta.sourceText,
          aiGenerated: meta.aiGenerated,
        }).catch(e => console.error('[WorkspaceSyncClient] failed to persist remote note:', e));
      } else if (existing.content !== meta.content) {
        const idx = updated.findIndex(n => n.id === id);
        if (idx !== -1) {
          updated[idx] = { ...updated[idx], content: meta.content };
          changed = true;
          api.updateNote(id, meta.content)
            .catch(e => console.error('[WorkspaceSyncClient] failed to update remote note:', e));
        }
      }
    }

    if (changed) {
      setState({ notes: updated });
    }
  }

  private applyRemoteCitations(getState: StoreGetter, setState: StoreSetter): void {
    const current = getState().citations;
    const currentMap = new Map(current.map(c => [c.id, c]));
    const updated: Citation[] = [...current];
    let changed = false;

    for (const [id, meta] of this.citationsMap.entries()) {
      const existing = currentMap.get(id);
      if (!existing) {
        const newCit: Citation = {
          id,
          bibtexKey: meta.bibtexKey,
          author: meta.author,
          title: meta.title,
          year: meta.year,
          docId: meta.docId,
          highlightId: meta.highlightId,
          format: meta.format as Citation['format'],
          rawBibtex: meta.rawBibtex,
          createdAt: new Date().toISOString(),
        };
        updated.push(newCit);
        changed = true;
        api.createCitation({
          bibtexKey: meta.bibtexKey,
          author: meta.author,
          title: meta.title,
          year: meta.year,
          docId: meta.docId,
          highlightId: meta.highlightId,
          format: meta.format as Citation['format'],
          rawBibtex: meta.rawBibtex,
        }).catch(e => console.error('[WorkspaceSyncClient] failed to persist remote citation:', e));
      }
    }

    if (changed) {
      setState({ citations: updated });
    }
  }

  private applyRemoteHighlights(getState: StoreGetter, setState: StoreSetter): void {
    const current = getState().highlights;
    const currentMap = new Map(current.map(h => [h.id, h]));
    const updated: Highlight[] = [...current];
    let changed = false;

    for (const [id, meta] of this.highlightsMap.entries()) {
      const existing = currentMap.get(id);
      if (!existing) {
        const newHl: Highlight = {
          id,
          docId: meta.docId,
          text: meta.text,
          page: meta.page,
          x: meta.x,
          y: meta.y,
          w: meta.w,
          h: meta.h,
          color: meta.color,
          quotePrefix: meta.quotePrefix || '',
          quoteSuffix: meta.quoteSuffix || '',
          createdAt: new Date().toISOString(),
        };
        updated.push(newHl);
        changed = true;
        api.createHighlight({
          docId: meta.docId,
          text: meta.text,
          page: meta.page,
          x: meta.x,
          y: meta.y,
          w: meta.w,
          h: meta.h,
          color: meta.color,
          quotePrefix: meta.quotePrefix || '',
          quoteSuffix: meta.quoteSuffix || '',
        }).catch(e => console.error('[WorkspaceSyncClient] failed to persist remote highlight:', e));
      }
    }

    if (changed) {
      setState({ highlights: updated });
    }
  }

  // ─── Helpers ─────────────────────────────────────────────────────────

  private downloadMissingDocument(contentHash: string, getState: StoreGetter): void {
    const { collabServerUrl, collabToken } = getState();
    if (!collabToken) return;
    api.downloadDocumentBlob(contentHash, collabServerUrl, collabToken)
      .then(filePath => {
        console.log(`[WorkspaceSyncClient] downloaded blob ${contentHash} → ${filePath}`);
      })
      .catch(e => {
        console.error(`[WorkspaceSyncClient] failed to download blob ${contentHash}:`, e);
      });
  }
}

/** Shallow equality for plain objects (single level of primitive values). */
function shallowEqual<T extends object>(a: T, b: T): boolean {
  const keysA = Object.keys(a) as (keyof T)[];
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}
