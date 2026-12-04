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
import { localChatCompletion } from './localAi';
import { HOSTED_SYNC_URL, NO_HOSTED_SERVICE } from '../lib/hostedService';
import { idbPut, idbGet, idbDelete } from '../lib/idb';
import { StorageFullError, isQuotaError } from '../lib/storageFull';
import {
  deleteTexFileRecord, ensureTexFilesMigrated, listTexFileNames, putTexFile, putTexFiles, readTexFileContent,
} from '../lib/texFileStore';
import { getCompilationService } from '../compiler/CompilationService';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function uid(): string {
  return crypto.randomUUID();
}

function now(): string {
  return new Date().toISOString();
}

function getStore<T>(key: string): T[] {
  try {
    const raw = localStorage.getItem(`papyr:${key}`);
    return raw ? JSON.parse(raw) : [];
  } catch { return []; }
}

// StorageFullError moved to lib/storageFull so the IndexedDB project-file
// store (#109) can raise it too. Re-exported: callers import it from here.
export { StorageFullError };

/** Every localStorage write goes through here. A failed write leaves the
 * previous value in place (setItem is all-or-nothing), so the caller gets a
 * clear error and nothing else is lost. */
function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(`papyr:${key}`, value);
  } catch (e) {
    if (isQuotaError(e)) throw new StorageFullError(key);
    throw e;
  }
}

function setStore<T>(key: string, data: T[]): void {
  writeStorage(key, JSON.stringify(data));
}

function getItem<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(`papyr:${key}`);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

function setItem<T>(key: string, data: T): void {
  writeStorage(key, JSON.stringify(data));
}

/** Decodes a base64 string into bytes. */
function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Encodes bytes as base64, chunked so a large PDF doesn't blow the argument
 * limit of String.fromCharCode. */
function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/** The stored PDF for a document, as raw bytes. */
async function readStoredPdf(docId: string): Promise<Uint8Array> {
  const base64 = await idbGet(`pdf:${docId}`);
  if (!base64) throw new Error('This document has no PDF stored locally.');
  return base64ToBytes(base64);
}

/** sha256 of the given bytes, lowercase hex — the blob store's address. */
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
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
    return getStore<Document>('documents');
  },

  async importPdf(path: string): Promise<Document> {
    // In the browser, `path` is the file name from an <input type="file">.
    // The actual PDF base64 data is stored separately via storeFileData() after this call.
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
    const docs = getStore<Document>('documents');
    docs.push(doc);
    setStore('documents', docs);
    return doc;
  },

  async deleteDocument(id: string): Promise<void> {
    const docs = getStore<Document>('documents').filter(d => d.id !== id);
    setStore('documents', docs);
    // Also remove associated highlights & notes
    setStore('highlights', getStore<Highlight>('highlights').filter(h => h.docId !== id));
    setStore('notes', getStore<Note>('notes').filter(n => n.docId !== id));
    // Remove PDF blob from IndexedDB
    await idbDelete(`pdf:${id}`);
  },

  async openPdf(_id: string): Promise<string> {
    // Not available in browser — desktop-only feature
    throw new Error('openPdf is not available in the web version. Use the in-app PDF viewer.');
  },

  async readPdfBytes(id: string): Promise<string> {
    // Read PDF base64 data from IndexedDB
    const data = await idbGet(`pdf:${id}`);
    return data ?? '';
  },

  async storeFileData(docId: string, base64: string): Promise<void> {
    // Store PDF base64 in IndexedDB keyed by document ID
    await idbPut(`pdf:${docId}`, base64);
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
    await idbPut(`pdf:${hash}`, bytesToBase64(new Uint8Array(buffer)));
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

  // ===== Highlights =====
  async listHighlights(docId?: string | null): Promise<Highlight[]> {
    const all = getStore<Highlight>('highlights');
    return docId ? all.filter(h => h.docId === docId) : all;
  },

  async createHighlight(payload: Omit<Highlight, 'id' | 'createdAt'>): Promise<Highlight> {
    const h: Highlight = { ...payload, id: uid(), createdAt: now() };
    const all = getStore<Highlight>('highlights');
    all.push(h);
    setStore('highlights', all);
    return h;
  },

  // ===== Provenance Links =====
  async createProvenanceLink(payload: Omit<ProvenanceLink, 'id' | 'createdAt'>): Promise<ProvenanceLink> {
    const link: ProvenanceLink = { ...payload, id: uid(), createdAt: now() };
    const all = getStore<ProvenanceLink>('provenanceLinks');
    all.push(link);
    setStore('provenanceLinks', all);
    return link;
  },

  async listProvenanceLinks(highlightId?: string | null, texProjectId?: string | null): Promise<ProvenanceLink[]> {
    let all = getStore<ProvenanceLink>('provenanceLinks');
    if (highlightId) all = all.filter(l => l.highlightId === highlightId);
    if (texProjectId) all = all.filter(l => l.texProjectId === texProjectId);
    return all;
  },

  async deleteProvenanceLink(id: string): Promise<void> {
    setStore('provenanceLinks', getStore<ProvenanceLink>('provenanceLinks').filter(l => l.id !== id));
  },

  // ===== Notes =====
  async listNotes(docId?: string | null): Promise<Note[]> {
    const all = getStore<Note>('notes');
    return docId ? all.filter(n => n.docId === docId) : all;
  },

  async createNote(payload: Omit<Note, 'id' | 'createdAt'>): Promise<Note> {
    const note: Note = { ...payload, id: uid(), createdAt: now() };
    const all = getStore<Note>('notes');
    all.push(note);
    setStore('notes', all);
    return note;
  },

  async updateNote(id: string, content: string): Promise<void> {
    const all = getStore<Note>('notes');
    const idx = all.findIndex(n => n.id === id);
    if (idx >= 0) { all[idx].content = content; setStore('notes', all); }
  },

  async deleteNote(id: string): Promise<void> {
    setStore('notes', getStore<Note>('notes').filter(n => n.id !== id));
  },

  // ===== Citations =====
  async listCitations(): Promise<Citation[]> {
    return getStore<Citation>('citations');
  },

  async createCitation(payload: Omit<Citation, 'id' | 'createdAt'>): Promise<Citation> {
    const c: Citation = { ...payload, id: uid(), createdAt: now() };
    const all = getStore<Citation>('citations');
    all.push(c);
    setStore('citations', all);
    return c;
  },

  async deleteCitation(id: string): Promise<void> {
    setStore('citations', getStore<Citation>('citations').filter(c => c.id !== id));
  },

  async exportBibtex(): Promise<string> {
    const citations = getStore<Citation>('citations');
    return citations.map(c => c.rawBibtex || `@article{${c.bibtexKey},\n  author = {${c.author}},\n  title = {${c.title}},\n  year = {${c.year}}\n}`).join('\n\n');
  },

  // ===== LaTeX =====
  async createTexProject(name: string): Promise<TexProject> {
    const project: TexProject = {
      id: uid(),
      name,
      rootFile: 'main.tex',
      bibFile: 'references.bib',
      createdAt: now(),
    };
    const all = getStore<TexProject>('texProjects');
    all.push(project);
    setStore('texProjects', all);
    // Project files live in IndexedDB, one record per file (#109).
    const defaultContent = `\\documentclass{article}\n\\begin{document}\n\\title{${name}}\n\\maketitle\n\nYour content here.\n\n\\end{document}\n`;
    await putTexFiles(project.id, { 'main.tex': defaultContent, 'references.bib': '' });
    return project;
  },

  async listTexProjects(): Promise<TexProject[]> {
    // Called on every app start, so this is where the one-time move of old
    // localStorage project files into IndexedDB happens (#109).
    await ensureTexFilesMigrated();
    return getStore<TexProject>('texProjects');
  },

  async readTexFile(projectId: string, filename: string): Promise<string> {
    return (await readTexFileContent(projectId, filename)) ?? '';
  },

  async saveTexFile(projectId: string, filename: string, content: string): Promise<void> {
    await putTexFile(projectId, filename, content);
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

    // Gather project files from the FileBackend
    const fileList = await webApi.listTexFiles(projectId);
    const files = new Map<string, string | Uint8Array>();
    for (const filename of fileList) {
      const content = await webApi.readTexFile(projectId, filename);
      files.set(filename, content);
    }

    // Get the project configuration for the root file
    const projects = getStore<TexProject>('texProjects');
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

  // The web build compiles in the browser (#35): the PDF is a blob URL the
  // compilation service puts in the store, and the aux files live inside
  // the engine, so there is no native PDF to read and no aux files on disk
  // to remove. Rejecting says so; resolving to an empty value would look
  // like a successful read of nothing.
  async readCompiledPdf(): Promise<string> {
    throw new Error('The web app has no natively compiled PDF; it compiles in the browser.');
  },
  async cleanTexAux(): Promise<string[]> {
    throw new Error('The web app has no auxiliary files on disk; a clean build empties the in-browser engine working directory.');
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

  // ===== Synthesis =====
  async getSynthesis(): Promise<Synthesis | null> {
    return getItem<Synthesis>('synthesis');
  },

  async saveSynthesis(content: string, noteCount: number): Promise<Synthesis> {
    const s: Synthesis = { content, noteCount, generatedAt: now() };
    setItem('synthesis', s);
    return s;
  },

  // ===== Export =====
  async exportWorkspace(_destPath: string): Promise<void> {
    // In the browser, we trigger a download instead
    const data = {
      documents: getStore('documents'),
      notes: getStore('notes'),
      citations: getStore('citations'),
      highlights: getStore('highlights'),
      texProjects: getStore('texProjects'),
      synthesis: getItem('synthesis'),
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'papyr-workspace.json';
    a.click();
    URL.revokeObjectURL(a.href);
  },

  // ===== Keyring (API key storage — uses localStorage in browser) =====
  async storeApiKey(provider: string, key: string): Promise<void> {
    const keys = getItem<Record<string, string>>('apiKeys') || {};
    keys[provider] = key;
    setItem('apiKeys', keys);
  },

  async getApiKey(provider: string): Promise<string | null> {
    const keys = getItem<Record<string, string>>('apiKeys') || {};
    return keys[provider] ?? null;
  },

  async deleteApiKey(provider: string): Promise<void> {
    const keys = getItem<Record<string, string>>('apiKeys') || {};
    delete keys[provider];
    setItem('apiKeys', keys);
  },

  async hasApiKey(provider: string): Promise<boolean> {
    const keys = getItem<Record<string, string>>('apiKeys') || {};
    return provider in keys && keys[provider].length > 0;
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
