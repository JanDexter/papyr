/**
 * LaTeX project files for the web build, in IndexedDB (#109).
 *
 * They used to be one localStorage entry per project, a JSON object of every
 * file, parsed and rewritten whole on each keystroke-save. localStorage holds
 * about 5 MB per origin, shared with notes and settings, so a joined
 * secure-link project of any real size could not be kept, and the mirror
 * had to be capped at 4 MB. Here each (project, file name) is its own
 * record: a save writes one file, and the quota is the origin's IndexedDB
 * quota, which is a share of the disk.
 *
 * A separate database from `papyr` (lib/idb.ts, PDFs) so neither needs a
 * version bump to add the other's store.
 */
import { StorageFullError, isQuotaError } from './storageFull';

const DB_NAME = 'papyr-tex';
const STORE = 'files';
const LEGACY_PREFIX = 'papyr:texFiles:';

interface TexFileRecord {
  projectId: string;
  filename: string;
  content: string;
  /** Binary payload for non-text TeX project assets (figures, precompiled files). */
  binary?: Uint8Array;
  /** A tombstone: the file was deleted while its project still had an
   * unmigrated localStorage copy, which would otherwise bring it back. */
  deleted?: true;
}

let dbPromise: Promise<IDBDatabase> | null = null;
let migration: Promise<void> | null = null;

function db(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        // Honest failure: without IndexedDB there is nowhere big enough to
        // keep a project, and pretending to save would lose work.
        reject(new Error('This browser does not offer IndexedDB, so Papyr cannot store LaTeX projects here. Use the desktop app.'));
        return;
      }
      const req = indexedDB.open(DB_NAME, 1);
      // A compound key keeps one project's files together, so listing a
      // project is a key-range scan rather than a scan of every project.
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: ['projectId', 'filename'] });
      req.onsuccess = () => {
        const d = req.result;
        // Another tab upgrading the database must not be blocked by us.
        d.onversionchange = () => { d.close(); dbPromise = null; };
        resolve(d);
      };
      req.onerror = () => reject(req.error);
    });
    dbPromise.catch(() => { dbPromise = null; });
  }
  return dbPromise;
}

function fail(e: unknown, what: string): Error {
  if (isQuotaError(e)) return new StorageFullError(what);
  return e instanceof Error ? e : new Error(String(e ?? `IndexedDB failed while saving ${what}`));
}

/** Runs `fn` in one transaction and resolves with the last request's result
 * once the transaction has committed, so a resolved write is on disk. A full
 * quota can show up as a throw from put() or as an aborted transaction; both
 * become StorageFullError. */
async function run<T>(
  mode: IDBTransactionMode,
  what: string,
  fn: (store: IDBObjectStore) => IDBRequest | void,
): Promise<T> {
  const d = await db();
  return new Promise<T>((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx = d.transaction(STORE, mode);
    } catch (e) {
      reject(fail(e, what));
      return;
    }
    let result: T;
    let settled = false;
    const rejectOnce = (e: unknown) => { if (!settled) { settled = true; reject(fail(e, what)); } };
    tx.oncomplete = () => { if (!settled) { settled = true; resolve(result); } };
    tx.onabort = () => rejectOnce(tx.error);
    try {
      const req = fn(tx.objectStore(STORE));
      if (req) req.onsuccess = () => { result = req.result as T; };
    } catch (e) {
      rejectOnce(e);
      try { tx.abort(); } catch { /* already finished */ }
    }
  });
}

function projectRange(projectId: string): IDBKeyRange {
  // In IndexedDB key order an array sorts after every string, so
  // [id, []] is above every [id, filename].
  return IDBKeyRange.bound([projectId], [projectId, []]);
}

/** Every record of a project, tombstones included. */
async function readProject(projectId: string): Promise<Map<string, TexFileRecord>> {
  const rows = await run<TexFileRecord[]>('readonly', projectId, s => s.getAll(projectRange(projectId)));
  return new Map((rows ?? []).map(r => [r.filename, r]));
}

/** The project's localStorage copy, if it has not been migrated yet and is
 * readable. Read-only: it is never written, so the next migration attempt
 * still sees exactly what the user had. */
function legacyFiles(projectId: string): Record<string, string> | null {
  try {
    const raw = localStorage.getItem(LEGACY_PREFIX + projectId);
    if (raw === null) return null;
    const files: unknown = JSON.parse(raw);
    return isFileMap(files) ? files : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Migration from localStorage
// ---------------------------------------------------------------------------

function isFileMap(v: unknown): v is Record<string, string> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    && Object.values(v).every(c => typeof c === 'string');
}

/**
 * Moves every `papyr:texFiles:<id>` entry into IndexedDB, one project at a
 * time: copy, read back, and only then remove the localStorage key.
 *
 * Safe to interrupt at any point. The copy is one transaction, so it lands
 * whole or not at all, and the key stays until the copy is verified. It
 * only adds files IndexedDB does not have: if a previous load copied a
 * project and died before removing the key, the user may have edited since,
 * and the stale localStorage copy must not overwrite that.
 *
 * Entries it cannot read (corrupt JSON, wrong shape) are left where they are
 * rather than deleted, so nothing is lost; they are retried on each load.
 */
export async function migrateTexFilesFromLocalStorage(): Promise<void> {
  let keys: string[];
  try {
    keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith(LEGACY_PREFIX)) keys.push(k);
    }
  } catch {
    return; // no localStorage, nothing to migrate
  }

  for (const key of keys) {
    const projectId = key.slice(LEGACY_PREFIX.length);
    try {
      const raw = localStorage.getItem(key);
      if (raw === null) continue;
      let files: unknown;
      try {
        files = JSON.parse(raw);
      } catch {
        console.warn(`[papyr] ${key} is not valid JSON; leaving it in localStorage (#109)`);
        continue;
      }
      if (!isFileMap(files)) {
        console.warn(`[papyr] ${key} is not a map of file names to text; leaving it in localStorage (#109)`);
        continue;
      }

      const existing = await readProject(projectId);
      const toAdd = Object.entries(files).filter(([name]) => !existing.has(name));
      if (toAdd.length) {
        await run<void>('readwrite', projectId, s => {
          for (const [filename, content] of toAdd) s.add({ projectId, filename, content } satisfies TexFileRecord);
        });
      }

      const stored = await readProject(projectId);
      const verified = Object.entries(files).every(([name, content]) =>
        stored.has(name) && (existing.has(name) || stored.get(name)?.content === content));
      if (!verified) {
        console.warn(`[papyr] could not verify the IndexedDB copy of ${key}; keeping it in localStorage (#109)`);
        continue;
      }
      localStorage.removeItem(key);
      // With the legacy copy gone, tombstones have nothing left to hide.
      const tombstones = [...stored.values()].filter(r => r.deleted).map(r => r.filename);
      if (tombstones.length) {
        await run<void>('readwrite', projectId, s => {
          for (const filename of tombstones) s.delete([projectId, filename]);
        }).catch(() => {});
      }
    } catch (e) {
      // Leave this project's key for the next load; carry on with the rest.
      console.warn(`[papyr] could not move ${key} to IndexedDB yet (#109):`, e);
    }
  }
}

/** The migration, once per page load. Every file operation waits for it, so
 * nothing reads IndexedDB before the old data is in. */
export function ensureTexFilesMigrated(): Promise<void> {
  if (!migration) migration = migrateTexFilesFromLocalStorage().catch(() => {});
  return migration;
}

// ---------------------------------------------------------------------------
// Per-file operations
// ---------------------------------------------------------------------------

// Until a project's localStorage copy has been migrated (the migration can
// fail, for example on a full disk, and is retried next load), reads merge it
// in under whatever IndexedDB has, so the editor never shows a project as
// empty while its files exist (#109). Writes go to IndexedDB only.

export async function listTexFileNames(projectId: string): Promise<string[]> {
  await ensureTexFilesMigrated();
  const legacy = legacyFiles(projectId);
  let records: Map<string, TexFileRecord>;
  try {
    records = await readProject(projectId);
  } catch (e) {
    if (legacy) return Object.keys(legacy);
    throw e;
  }
  const names = [...records.values()].filter(r => !r.deleted).map(r => r.filename);
  if (legacy) for (const name of Object.keys(legacy)) if (!records.has(name)) names.push(name);
  return names;
}

export async function readTexFileContent(projectId: string, filename: string): Promise<string | undefined> {
  await ensureTexFilesMigrated();
  const legacy = legacyFiles(projectId);
  const fromLegacy = legacy && Object.prototype.hasOwnProperty.call(legacy, filename) ? legacy[filename] : undefined;
  let row: TexFileRecord | undefined;
  try {
    row = await run<TexFileRecord | undefined>('readonly', filename, s => s.get([projectId, filename]));
  } catch (e) {
    if (legacy) return fromLegacy;
    throw e;
  }
  if (row) return row.deleted || row.binary ? undefined : row.content;
  return fromLegacy;
}

export async function readTexFileBytes(projectId: string, filename: string): Promise<Uint8Array | undefined> {
  await ensureTexFilesMigrated();
  const row = await run<TexFileRecord | undefined>('readonly', filename, s => s.get([projectId, filename]));
  if (row) {
    if (row.deleted) return undefined;
    if (row.binary) {
      return row.binary instanceof Uint8Array ? row.binary : new Uint8Array(row.binary);
    }
    return new TextEncoder().encode(row.content);
  }
  const legacy = legacyFiles(projectId);
  if (legacy && Object.prototype.hasOwnProperty.call(legacy, filename)) {
    return new TextEncoder().encode(legacy[filename]);
  }
  return undefined;
}

export async function isTexFileBinary(projectId: string, filename: string): Promise<boolean> {
  await ensureTexFilesMigrated();
  const row = await run<TexFileRecord | undefined>('readonly', filename, s => s.get([projectId, filename]));
  return Boolean(row && !row.deleted && row.binary !== undefined);
}

export async function putTexFile(projectId: string, filename: string, content: string): Promise<void> {
  await ensureTexFilesMigrated();
  await run<void>('readwrite', filename, s => s.put({ projectId, filename, content } satisfies TexFileRecord));
}

export async function putTexBinaryFile(projectId: string, filename: string, bytes: Uint8Array): Promise<void> {
  await ensureTexFilesMigrated();
  await run<void>('readwrite', filename, s => s.put({
    projectId,
    filename,
    content: '',
    binary: new Uint8Array(bytes),
  } satisfies TexFileRecord));
}

export async function deleteTexProjectFiles(projectId: string): Promise<void> {
  await ensureTexFilesMigrated();
  try { localStorage.removeItem(LEGACY_PREFIX + projectId); } catch { /* ignore */ }
  await run<void>('readwrite', projectId, s => s.delete(projectRange(projectId)));
}

/** Writes several files of one project in one transaction: all or none. */
export async function putTexFiles(projectId: string, files: Record<string, string>): Promise<void> {
  await ensureTexFilesMigrated();
  await run<void>('readwrite', projectId, s => {
    for (const [filename, content] of Object.entries(files)) s.put({ projectId, filename, content } satisfies TexFileRecord);
  });
}

export async function deleteTexFileRecord(projectId: string, filename: string): Promise<void> {
  await ensureTexFilesMigrated();
  if (legacyFiles(projectId)) {
    // Deleting the record would let the unmigrated copy show the file
    // again, and the next migration would restore it.
    await run<void>('readwrite', filename, s => s.put({ projectId, filename, content: '', deleted: true } satisfies TexFileRecord));
    return;
  }
  await run<void>('readwrite', filename, s => s.delete([projectId, filename]));
}

/** Drops the cached connection and the once-per-load migration, as a page
 * reload would. Tests only. */
export function resetTexFileStoreForTests(): void {
  void dbPromise?.then(d => d.close(), () => {});
  dbPromise = null;
  migration = null;
}
