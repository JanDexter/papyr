/**
 * Browser-compatible PapyrApi implementation.
 *
 * - Local operations (documents, notes, citations, highlights, LaTeX)
 *   use localStorage as a persistence layer.
 * - Collaborative/cloud operations (workspaces, AI, blobs, parse)
 *   proxy to the Cloudflare Worker via fetch().
 */
import type { PapyrApi } from './PapyrApi';
import type {
  AiCompleteParams, Citation, CompileResult, Document, GoogleUser,
  Highlight, Note, ParsedMetadata, ProvenanceLink, Synthesis, TexProject,
} from './types';
import { localChatCompletion, localChatCompletionStream } from './localAi';
import { HOSTED_SYNC_URL, NO_HOSTED_SERVICE } from '../lib/hostedService';
import {
  base64ToBytes, bytesToBase64, deletePdfBlob, getPdfBlob, putPdfBlob, sha256Hex,
} from '../lib/localBlobStore';
import { StorageFullError } from '../lib/storageFull';
import {
  deleteTexFileRecord, deleteTexProjectFiles, ensureTexFilesMigrated, listTexFileNames,
  putTexBinaryFile, putTexFile, putTexFiles, readTexFileBytes, readTexFileContent,
} from '../lib/texFileStore';
import {
  appendWorkspaceAnnotations, readWorkspaceList, readWorkspaceRecord, writeWorkspaceList, writeWorkspaceRecord,
} from '../lib/webWorkspaceStore';
import { getCompilationService } from '../compiler/CompilationService';
import { IndexedDBAuxFileCache } from '../compiler/AuxFileCache';
import { useAppStore } from '../store/useAppStore';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function uid(): string {
  return crypto.randomUUID();
}

function now(): string {
  return new Date().toISOString();
}

// StorageFullError moved to lib/storageFull so the IndexedDB project-file
// store (#109) and workspace metadata store (#2) can raise it too.
export { StorageFullError };

// ---------------------------------------------------------------------------
// Encrypted browser API key store (never writes plaintext API keys to storage)
// ---------------------------------------------------------------------------
const KEYRING_DB = 'papyr-web-keyring';
const KEYRING_KEY_STORE = 'master';
const KEYRING_CIPHER_STORE = 'secrets';
const memoryApiKeys = new Map<string, string>();

interface EncryptedSecretRecord {
  iv: Uint8Array;
  ciphertext: ArrayBuffer;
}

function openKeyringDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(KEYRING_DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(KEYRING_KEY_STORE)) db.createObjectStore(KEYRING_KEY_STORE);
      if (!db.objectStoreNames.contains(KEYRING_CIPHER_STORE)) db.createObjectStore(KEYRING_CIPHER_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbGet<T>(db: IDBDatabase, store: string, key: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error);
  });
}

function idbPut(db: IDBDatabase, store: string, key: string, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function idbDelete(db: IDBDatabase, store: string, key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    tx.objectStore(store).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function getOrCreateWrappingKey(db: IDBDatabase): Promise<CryptoKey> {
  const existing = await idbGet<CryptoKey>(db, KEYRING_KEY_STORE, 'aes-gcm-v1');
  if (existing) return existing;
  const generated = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false, // non-extractable
    ['encrypt', 'decrypt'],
  );
  await idbPut(db, KEYRING_KEY_STORE, 'aes-gcm-v1', generated);
  return generated;
}

async function storeEncryptedWebApiKey(provider: string, key: string): Promise<void> {
  memoryApiKeys.set(provider, key);
  if (typeof crypto === 'undefined' || !crypto.subtle || typeof indexedDB === 'undefined') return;
  try {
    const db = await openKeyringDb();
    try {
      const wrapKey = await getOrCreateWrappingKey(db);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv },
        wrapKey,
        new TextEncoder().encode(key),
      );
      await idbPut(db, KEYRING_CIPHER_STORE, provider, { iv, ciphertext } satisfies EncryptedSecretRecord);
    } finally {
      db.close();
    }
  } catch {
    // Fall back to in-memory map for the current session; never write plaintext to localStorage.
  }
}

async function getEncryptedWebApiKey(provider: string): Promise<string | null> {
  const cached = memoryApiKeys.get(provider);
  if (cached !== undefined) return cached;
  if (typeof crypto === 'undefined' || !crypto.subtle || typeof indexedDB === 'undefined') return null;
  try {
    const db = await openKeyringDb();
    try {
      const wrapKey = await idbGet<CryptoKey>(db, KEYRING_KEY_STORE, 'aes-gcm-v1');
      const rec = await idbGet<EncryptedSecretRecord>(db, KEYRING_CIPHER_STORE, provider);
      if (!wrapKey || !rec) return null;
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: rec.iv as BufferSource },
        wrapKey,
        rec.ciphertext,
      );
      const decoded = new TextDecoder().decode(plain);
      memoryApiKeys.set(provider, decoded);
      return decoded;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

async function deleteEncryptedWebApiKey(provider: string): Promise<void> {
  memoryApiKeys.delete(provider);
  if (typeof indexedDB === 'undefined') return;
  try {
    const db = await openKeyringDb();
    try {
      await idbDelete(db, KEYRING_CIPHER_STORE, provider);
    } finally {
      db.close();
    }
  } catch {
    // Ignore storage cleanup failure
  }
}

async function hasEncryptedWebApiKey(provider: string): Promise<boolean> {
  const key = await getEncryptedWebApiKey(provider);
  return typeof key === 'string' && key.length > 0;
}

/** The stored PDF for a document, as raw bytes (OPFS / binary IndexedDB). */
async function readStoredPdf(docId: string): Promise<Uint8Array> {
  const bytes = await getPdfBlob(docId);
  if (!bytes) throw new Error('This document has no PDF stored locally.');
  return bytes;
}

/** Updates a document's SHA-256 contentHash after its bytes are stored locally. */
async function updateDocumentHash(docId: string, bytes: Uint8Array): Promise<void> {
  const hash = await sha256Hex(bytes);
  const docs = await readWorkspaceList<Document>('documents');
  const idx = docs.findIndex(d => d.id === docId);
  if (idx >= 0) {
    docs[idx] = { ...docs[idx], contentHash: hash };
    await writeWorkspaceList('documents', docs);
  }
}

// Worker base URL. There is no built-in default any more: the hosted
// Worker it pointed at is gone, and a self-hosted image must not contact
// it (#101). Without VITE_SYNC_URL the callers fail with a plain message.
const GOOGLE_HOSTED_DOMAIN = ((import.meta.env.VITE_GOOGLE_HOSTED_DOMAIN as string | undefined) ?? '').trim();

function workerUrl(): string {
  const url = localStorage.getItem('papyr:workerUrl') || HOSTED_SYNC_URL;
  if (!url) throw new Error(NO_HOSTED_SERVICE);
  return url;
}

// ---------------------------------------------------------------------------
// Web API implementation
// ---------------------------------------------------------------------------

export const webApi: PapyrApi = {
  // ===== Documents =====
  async listDocuments(): Promise<Document[]> {
    return readWorkspaceList<Document>('documents');
  },

  async importPdf(path: string): Promise<Document> {
    // In the browser, `path` is the file name from an <input type="file">.
    // The actual PDF bytes are stored separately via storeFileBytes() after this call.
    const doc: Document = {
      id: uid(),
      title: path.replace(/\.pdf$/i, '').replace(/.*[\\/]/, ''),
      author: 'Unknown',
      year: new Date().getFullYear(),
      filePath: path,
      indexedAt: now(),
      contentHash: '',
      blobSyncedAt: null,
    };
    const docs = await readWorkspaceList<Document>('documents');
    docs.push(doc);
    await writeWorkspaceList('documents', docs);
    return doc;
  },

  async deleteDocument(id: string): Promise<void> {
    const docs = (await readWorkspaceList<Document>('documents')).filter(d => d.id !== id);
    await writeWorkspaceList('documents', docs);
    // Cascade-delete highlights, notes, citations, and provenance links
    // matching desktop SQLite ON DELETE CASCADE (#2).
    const allHighlights = await readWorkspaceList<Highlight>('highlights');
    const removedHighlightIds = new Set(allHighlights.filter(h => h.docId === id).map(h => h.id));
    await writeWorkspaceList('highlights', allHighlights.filter(h => h.docId !== id));
    await writeWorkspaceList('notes', (await readWorkspaceList<Note>('notes')).filter(n => n.docId !== id));
    await writeWorkspaceList('citations', (await readWorkspaceList<Citation>('citations')).filter(c => c.docId !== id));
    if (removedHighlightIds.size > 0) {
      await writeWorkspaceList(
        'provenanceLinks',
        (await readWorkspaceList<ProvenanceLink>('provenanceLinks')).filter(l => !removedHighlightIds.has(l.highlightId)),
      );
    }
    // Remove PDF binary from OPFS / IndexedDB
    await deletePdfBlob(id);
  },

  async openPdf(id: string): Promise<string> {
    // Open the locally stored PDF in a new browser tab via Blob URL (#2).
    const bytes = await readStoredPdf(id);
    const blob = new Blob([bytes as BlobPart], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank', 'noopener,noreferrer');
    // Keep the URL alive briefly so the new tab finishes reading it.
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return url;
  },

  async readPdfBinary(id: string): Promise<Uint8Array> {
    return (await getPdfBlob(id)) ?? new Uint8Array(0);
  },

  async readPdfBytes(id: string): Promise<string> {
    const bytes = await getPdfBlob(id);
    return bytes ? bytesToBase64(bytes) : '';
  },

  async storeFileBytes(docId: string, bytes: Uint8Array): Promise<void> {
    await putPdfBlob(docId, bytes);
    await updateDocumentHash(docId, bytes);
  },

  async storeFileData(docId: string, base64: string): Promise<void> {
    const bytes = base64ToBytes(base64);
    await putPdfBlob(docId, bytes);
    await updateDocumentHash(docId, bytes);
  },

  async uploadDocumentBlob(id: string, serverUrl: string, token: string): Promise<string> {
    // Blobs are content-addressed: the Worker exposes PUT /blob/<sha256> and
    // stores the raw bytes. The previous implementation posted JSON to
    // /blob/upload, a route that has never existed, so this always failed.
    const bytes = await readStoredPdf(id);
    const hash = await sha256Hex(bytes);

    const res = await fetch(`${serverUrl}/blob/${hash}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/pdf' },
      body: bytes,
    });
    if (!res.ok) throw new Error(`uploadDocumentBlob failed: ${res.status}`);
    return hash;
  },

  async downloadDocumentBlob(hash: string, serverUrl: string, token: string): Promise<string> {
    const res = await fetch(`${serverUrl}/blob/${encodeURIComponent(hash)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(`downloadDocumentBlob failed: ${res.status}`);

    // There is no filesystem in the browser; cache the bytes in IndexedDB
    // under the hash and hand back that key as the "path".
    const buffer = await res.arrayBuffer();
    await putPdfBlob(hash, new Uint8Array(buffer));
    return `pdf:${hash}`;
  },

  async parseDocumentMetadata(id: string, serverUrl: string, token: string): Promise<ParsedMetadata> {
    // The Worker reads the PDF straight from the request body. This used to
    // send `{documentId}` as JSON, which the parser saw as a 0-byte PDF.
    const bytes = await readStoredPdf(id);
    const res = await fetch(`${serverUrl}/parse-document`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/pdf' },
      body: bytes,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({})) as { error?: string };
      throw new Error(err.error || `parseDocumentMetadata failed: ${res.status}`);
    }
    return res.json();
  },

  async updateDocumentMetadata(
    id: string,
    patch: { title?: string; author?: string; year?: number },
  ): Promise<Document> {
    const docs = await readWorkspaceList<Document>('documents');
    const idx = docs.findIndex(d => d.id === id);
    if (idx < 0) throw new Error(`Document "${id}" not found`);
    const existing = docs[idx];
    const nextTitle = patch.title?.trim();
    const nextAuthor = patch.author?.trim();
    const nextYear = typeof patch.year === 'number' && Number.isFinite(patch.year) && patch.year > 0
      ? Math.trunc(patch.year)
      : undefined;
    const updated: Document = {
      ...existing,
      title: nextTitle ? nextTitle : existing.title,
      author: nextAuthor ? nextAuthor : existing.author,
      year: nextYear ?? existing.year,
    };
    docs[idx] = updated;
    await writeWorkspaceList('documents', docs);
    return updated;
  },

  // ===== Highlights =====
  async listHighlights(docId?: string | null): Promise<Highlight[]> {
    const all = await readWorkspaceList<Highlight>('highlights');
    return docId ? all.filter(h => h.docId === docId) : all;
  },

  async createHighlight(payload: Omit<Highlight, 'id' | 'createdAt'>): Promise<Highlight> {
    const h: Highlight = { ...payload, id: uid(), createdAt: now() };
    await appendWorkspaceAnnotations({ highlight: h });
    return h;
  },

  // ===== Provenance Links =====
  async createProvenanceLink(payload: Omit<ProvenanceLink, 'id' | 'createdAt'>): Promise<ProvenanceLink> {
    const link: ProvenanceLink = { ...payload, id: uid(), createdAt: now() };
    const all = await readWorkspaceList<ProvenanceLink>('provenanceLinks');
    all.push(link);
    await writeWorkspaceList('provenanceLinks', all);
    return link;
  },

  async listProvenanceLinks(highlightId?: string | null, texProjectId?: string | null): Promise<ProvenanceLink[]> {
    let all = await readWorkspaceList<ProvenanceLink>('provenanceLinks');
    if (highlightId) all = all.filter(l => l.highlightId === highlightId);
    if (texProjectId) all = all.filter(l => l.texProjectId === texProjectId);
    return all;
  },

  async deleteProvenanceLink(id: string): Promise<void> {
    await writeWorkspaceList('provenanceLinks', (await readWorkspaceList<ProvenanceLink>('provenanceLinks')).filter(l => l.id !== id));
  },

  // ===== Notes =====
  async listNotes(docId?: string | null): Promise<Note[]> {
    const all = await readWorkspaceList<Note>('notes');
    return docId ? all.filter(n => n.docId === docId) : all;
  },

  async createNote(payload: Omit<Note, 'id' | 'createdAt'>): Promise<Note> {
    const note: Note = { ...payload, id: uid(), createdAt: now() };
    const all = await readWorkspaceList<Note>('notes');
    all.push(note);
    await writeWorkspaceList('notes', all);
    return note;
  },

  async updateNote(id: string, content: string): Promise<void> {
    const all = await readWorkspaceList<Note>('notes');
    const idx = all.findIndex(n => n.id === id);
    if (idx >= 0) {
      all[idx] = { ...all[idx], content };
      await writeWorkspaceList('notes', all);
    }
  },

  async deleteNote(id: string): Promise<void> {
    await writeWorkspaceList('notes', (await readWorkspaceList<Note>('notes')).filter(n => n.id !== id));
  },

  // ===== Citations =====
  async listCitations(): Promise<Citation[]> {
    return readWorkspaceList<Citation>('citations');
  },

  async createCitation(payload: Omit<Citation, 'id' | 'createdAt'>): Promise<Citation> {
    const c: Citation = { ...payload, id: uid(), createdAt: now() };
    await appendWorkspaceAnnotations({ citation: c });
    return c;
  },

  async saveCitationWithHighlight(citation, highlight) {
    if (citation.docId !== highlight.docId || citation.highlightId !== highlight.id) {
      throw new Error('Citation and highlight must refer to the same source');
    }
    await appendWorkspaceAnnotations({ citation, highlight });
  },

  async deleteCitation(id: string): Promise<void> {
    await writeWorkspaceList('citations', (await readWorkspaceList<Citation>('citations')).filter(c => c.id !== id));
  },

  async exportBibtex(): Promise<string> {
    const citations = await readWorkspaceList<Citation>('citations');
    return citations.map(c => c.rawBibtex || `@article{${c.bibtexKey},\n  author = {${c.author}},\n  title = {${c.title}},\n  year = {${c.year}}\n}`).join('\n\n');
  },

  // ===== LaTeX =====
  async createTexProject(name, imported): Promise<TexProject> {
    const project: TexProject = {
      id: uid(),
      name,
      rootFile: imported?.rootFile ?? 'main.tex',
      bibFile: imported?.bibFile ?? 'references.bib',
      createdAt: now(),
    };
    const all = await readWorkspaceList<TexProject>('texProjects');
    all.push(project);
    await writeWorkspaceList('texProjects', all);
    // The importer supplies the complete file list, including its own root.
    if (imported) return project;
    // Project files live in IndexedDB, one record per file (#109).
    const defaultContent = `\\documentclass{article}\n\\usepackage[hidelinks]{hyperref}\n\\begin{document}\n\\title{${name}}\n\\maketitle\n\nYour content here.\n\n\\end{document}\n`;
    await putTexFiles(project.id, { 'main.tex': defaultContent, 'references.bib': '' });
    return project;
  },

  async listTexProjects(): Promise<TexProject[]> {
    // Called on every app start, so this is where the one-time move of old
    // localStorage project files into IndexedDB happens (#109).
    await ensureTexFilesMigrated();
    return readWorkspaceList<TexProject>('texProjects');
  },

  async renameTexProject(projectId: string, name: string): Promise<TexProject> {
    const trimmed = name.trim();
    if (!trimmed) throw new Error('Project name cannot be empty');
    const all = await readWorkspaceList<TexProject>('texProjects');
    const idx = all.findIndex(p => p.id === projectId);
    if (idx < 0) throw new Error(`Project "${projectId}" not found`);
    const updated: TexProject = { ...all[idx], name: trimmed };
    all[idx] = updated;
    await writeWorkspaceList('texProjects', all);
    return updated;
  },

  async deleteTexProject(projectId: string): Promise<void> {
    const all = (await readWorkspaceList<TexProject>('texProjects')).filter(p => p.id !== projectId);
    await writeWorkspaceList('texProjects', all);
    await deleteTexProjectFiles(projectId);
    const links = (await readWorkspaceList<ProvenanceLink>('provenanceLinks')).filter(
      l => l.texProjectId !== projectId,
    );
    await writeWorkspaceList('provenanceLinks', links);
  },

  async readTexFile(projectId: string, filename: string): Promise<string> {
    return (await readTexFileContent(projectId, filename)) ?? '';
  },

  async saveTexFile(projectId: string, filename: string, content: string): Promise<void> {
    await putTexFile(projectId, filename, content);
  },

  async saveTexBinaryFile(projectId: string, filename: string, bytes: Uint8Array): Promise<void> {
    await putTexBinaryFile(projectId, filename, bytes);
  },

  async readTexBinaryFile(projectId, filename, required = false): Promise<Uint8Array> {
    const bytes = await readTexFileBytes(projectId, filename);
    if (required && !bytes) throw new Error(`File missing from project: ${filename}`);
    return bytes ?? new Uint8Array(0);
  },

  async listTexFiles(projectId: string): Promise<string[]> {
    return listTexFileNames(projectId);
  },

  async createTexFile(projectId: string, filename: string): Promise<string> {
    await putTexFile(projectId, filename, '');
    return filename;
  },

  async deleteTexFile(projectId: string, filename: string): Promise<void> {
    await deleteTexFileRecord(projectId, filename);
  },

  async compileLatex(projectId: string): Promise<CompileResult> {
    const service = getCompilationService();

    // Auto-initialize if the engine is unloaded or in an error state
    if (service.state === 'unloaded' || service.state === 'error') {
      await service.initialize();
    }

    // Still loading or busy: a warning, and the caller may retry. An engine
    // that failed to start is not this case. As a warning it counted as a
    // clean build and the UI said "Compiled" beside an empty preview
    // (#35), so it falls through to service.compile(), which reports why
    // the engine could not start as an error.
    if (service.state === 'loading' || service.state === 'compiling') {
      return {
        errors: [{ line: 0, message: 'Compiler engine is still loading. Please wait.', type: 'warning' }],
        pdfPath: null,
      };
    }

    // Gather project files from IndexedDB (including binary figures/assets)
    const fileList = await webApi.listTexFiles(projectId);
    const files = new Map<string, string | Uint8Array>();
    for (const filename of fileList) {
      const bytes = await readTexFileBytes(projectId, filename);
      if (bytes !== undefined) {
        files.set(filename, bytes);
      } else {
        files.set(filename, await webApi.readTexFile(projectId, filename));
      }
    }

    // Get the project configuration for the root file
    const projects = await readWorkspaceList<TexProject>('texProjects');
    const project = projects.find(p => p.id === projectId);
    if (!project) {
      return {
        errors: [{ line: 0, message: `Project "${projectId}" not found.`, type: 'error' }],
        pdfPath: null,
      };
    }

    // Compile via the service
    const result = await service.compile({
      projectId,
      rootFile: project.rootFile,
      files,
      // No dirty-buffer overlay: `editorContent` holds whichever file is
      // open, and writing it under the root file's name silently compiled a
      // subfile's text as the root document.
      dirtyBuffers: new Map(),
      cleanBuild: false,
    });

    // The CompilationService handles blob URL creation and revocation
    // through the store (setCompiledPdf revokes the old URL automatically)
    return result;
  },

  async readCompiledPdf(projectId: string): Promise<string> {
    // Read the in-browser compiled PDF from the active store blob URL (#2).
    const state = useAppStore.getState();
    if (state.compiledPdfProjectId !== projectId || !state.compiledPdfBlobUrl) {
      throw new Error('No compiled PDF for this project yet. Compile it first.');
    }
    const res = await fetch(state.compiledPdfBlobUrl);
    if (!res.ok) throw new Error('Could not read the compiled PDF.');
    const bytes = new Uint8Array(await res.arrayBuffer());
    return bytesToBase64(bytes);
  },

  async readSynctex(projectId: string): Promise<string | null> {
    const state = useAppStore.getState();
    return state.compiledSynctexProjectId === projectId ? state.compiledSynctex : null;
  },

  async cleanTexAux(projectId: string): Promise<string[]> {
    // Clear cached auxiliary files for this project in browser IndexedDB (#2).
    const cache = new IndexedDBAuxFileCache();
    const existing = await cache.retrieve(projectId);
    const removed = existing ? Array.from(existing.keys()) : [];
    await cache.discard(projectId);
    return removed;
  },

  // ===== AI =====
  async aiComplete(params: AiCompleteParams): Promise<string> {
    // Local mode goes to the user's own model server. It used to fall
    // through to the hosted Worker below, so the web build, and with it
    // every self-hosted install, had no local AI (#92).
    if (params.mode === 'local') {
      return localChatCompletion(params.endpoint, params.model ?? '', params.prompt);
    }
    const url = workerUrl();
    const token = sessionStorage.getItem('papyr:papyrToken') || '';
    const res = await fetch(`${url}/ai-complete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
      },
      body: JSON.stringify({ prompt: params.prompt, maxTokens: 2048 }),
    });
    if (!res.ok) throw new Error(`AI completion failed: ${res.status}`);
    const data = await res.json();
    return data.text ?? data.result ?? '';
  },

  async aiCompleteStream(
    params: AiCompleteParams,
    onToken: (token: string) => void,
    signal?: AbortSignal,
  ): Promise<string> {
    if (params.mode === 'local') {
      return localChatCompletionStream(params.endpoint, params.model ?? '', params.prompt, onToken, signal);
    }
    const text = await webApi.aiComplete(params);
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (text) onToken(text);
    return text;
  },

  // ===== Synthesis =====
  async getSynthesis(): Promise<Synthesis | null> {
    return readWorkspaceRecord<Synthesis>('synthesis');
  },

  async saveSynthesis(content: string, noteCount: number): Promise<Synthesis> {
    const s: Synthesis = { content, noteCount, generatedAt: now() };
    await writeWorkspaceRecord('synthesis', s);
    return s;
  },

  // ===== Export =====
  async exportWorkspace(_destPath: string): Promise<void> {
    // Include every project's IndexedDB LaTeX files (#109), structured
    // IndexedDB workspace records, and provenance links (#2).
    const texProjects = await readWorkspaceList<TexProject>('texProjects');
    const texFiles: Record<string, Record<string, string>> = {};
    const texBinaryFiles: Record<string, Record<string, { encoding: 'base64'; data: string }>> = {};
    for (const proj of texProjects) {
      const names = await listTexFileNames(proj.id);
      const files: Record<string, string> = {};
      for (const name of names) {
        const content = await readTexFileContent(proj.id, name);
        if (content !== undefined) {
          files[name] = content;
        } else {
          const bytes = await readTexFileBytes(proj.id, name);
          if (!bytes) throw new Error(`Project file disappeared during export: ${name}`);
          (texBinaryFiles[proj.id] ??= {})[name] = { encoding: 'base64', data: bytesToBase64(bytes) };
        }
      }
      texFiles[proj.id] = files;
    }
    const data = {
      documents: await readWorkspaceList('documents'),
      notes: await readWorkspaceList('notes'),
      citations: await readWorkspaceList('citations'),
      highlights: await readWorkspaceList('highlights'),
      provenanceLinks: await readWorkspaceList('provenanceLinks'),
      texProjects,
      texFiles,
      texBinaryFiles,
      synthesis: await readWorkspaceRecord('synthesis'),
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'papyr-workspace.json';
    a.click();
    URL.revokeObjectURL(a.href);
  },

  // ===== Keyring (API key storage — Web Crypto AES-256-GCM with non-extractable IndexedDB key) =====
  async storeApiKey(provider: string, key: string): Promise<void> {
    await storeEncryptedWebApiKey(provider, key);
  },

  async getApiKey(provider: string): Promise<string | null> {
    return getEncryptedWebApiKey(provider);
  },

  async deleteApiKey(provider: string): Promise<void> {
    await deleteEncryptedWebApiKey(provider);
  },

  async hasApiKey(provider: string): Promise<boolean> {
    return hasEncryptedWebApiKey(provider);
  },

  // ===== Google Auth (browser OAuth popup flow) =====
  async googleSignIn(clientId: string, _clientSecret: string): Promise<GoogleUser> {
    // Fail before opening a consent popup that could lead nowhere (#101).
    const url = workerUrl();
    // Open Google consent in a popup window
    const redirectUri = `${window.location.origin}/auth/callback`;
    const scope = 'openid email profile https://www.googleapis.com/auth/drive.file';
    const state = crypto.randomUUID();
    sessionStorage.setItem('oauth_state', state);

    const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?` +
      `client_id=${encodeURIComponent(clientId)}&` +
      `redirect_uri=${encodeURIComponent(redirectUri)}&` +
      `response_type=code&` +
      `scope=${encodeURIComponent(scope)}&` +
      `access_type=offline&` +
      `prompt=consent select_account&` +
      // Restricting sign-in to one Workspace domain is a deployment choice,
      // not something every build should carry (#101). Empty: any account.
      (GOOGLE_HOSTED_DOMAIN ? `hd=${encodeURIComponent(GOOGLE_HOSTED_DOMAIN)}&` : '') +
      `state=${state}`;

    // Use popup to get auth code
    const code = await new Promise<string>((resolve, reject) => {
      const popup = window.open(authUrl, 'google-auth', 'width=500,height=700');
      if (!popup) { reject(new Error('Popup blocked. Please allow popups for this site.')); return; }

      const interval = setInterval(() => {
        try {
          if (popup.closed) { clearInterval(interval); reject(new Error('Auth cancelled')); return; }
          const popupUrl = popup.location.href;
          if (popupUrl.startsWith(window.location.origin)) {
            const params = new URLSearchParams(new URL(popupUrl).search);
            const authCode = params.get('code');
            const returnedState = params.get('state');
            popup.close();
            clearInterval(interval);
            if (returnedState !== state) { reject(new Error('State mismatch')); return; }
            if (authCode) resolve(authCode); else reject(new Error('No code received'));
          }
        } catch {
          /* cross-origin — still on Google's page, keep polling */
        }
      }, 200);
    });

    // Exchange code via the Worker (secret stays server-side)
    const res = await fetch(`${url}/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, redirectUri: `${window.location.origin}/auth/callback` }),
    });
    if (!res.ok) {
      const err: { error?: string } = await res.json().catch(() => ({ error: 'unknown' }));
      throw new Error(err.error || 'Sign-in failed');
    }
    const data: {
      user: { id: string; email: string; name: string; picture: string };
      accessToken: string;
      refreshToken: string | null;
      papyrToken: string;
    } = await res.json();

    // Store refresh token and papyr token
    if (data.refreshToken) sessionStorage.setItem('papyr:refreshToken', data.refreshToken);
    if (data.papyrToken) sessionStorage.setItem('papyr:papyrToken', data.papyrToken);

    return {
      id: data.user.id,
      email: data.user.email,
      name: data.user.name,
      picture: data.user.picture,
      accessToken: data.accessToken,
    };
  },

  async googleRefreshToken(_clientId: string, _clientSecret: string): Promise<GoogleUser> {
    const refreshToken = sessionStorage.getItem('papyr:refreshToken');
    if (!refreshToken) throw new Error('No refresh token stored');

    const url = workerUrl();
    const res = await fetch(`${url}/auth/google/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });
    if (!res.ok) throw new Error('Token refresh failed');
    const data: {
      user: { id: string; email: string; name: string; picture: string };
      accessToken: string;
      papyrToken: string;
    } = await res.json();

    if (data.papyrToken) sessionStorage.setItem('papyr:papyrToken', data.papyrToken);

    return {
      id: data.user.id,
      email: data.user.email,
      name: data.user.name,
      picture: data.user.picture,
      accessToken: data.accessToken,
    };
  },

  async googleSignOut(): Promise<void> {
    sessionStorage.removeItem('papyr:refreshToken');
    sessionStorage.removeItem('papyr:papyrToken');
    localStorage.removeItem('papyr:googleUser');
  },
};
