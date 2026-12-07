/**
 * Structured workspace metadata store for the web build, backed by IndexedDB (#2).
 *
 * Documents, highlights, notes, citations, provenance links, LaTeX project
 * metadata and synthesis used to share localStorage's ~5 MB cap with UI
 * settings. Moving them into their own IndexedDB database (`papyr-workspace`)
 * lifts that ceiling to the origin's disk quota while automatically migrating
 * existing `papyr:<key>` entries out of localStorage on first access.
 *
 * Migration is per-key, copy-verify-then-delete, and safe to interrupt: if a
 * write hits quota, the legacy localStorage entry stays intact. In stripped
 * environments where `indexedDB` is unavailable, operations fall back cleanly
 * to localStorage with the same `StorageFullError` contract.
 */
import { StorageFullError, isQuotaError } from './storageFull';
import type { Citation, Document, Highlight } from '../api/types';

const DB_NAME = 'papyr-workspace';
const STORE = 'collections';
const LEGACY_PREFIX = 'papyr:';

export type WorkspaceCollectionKey =
  | 'documents'
  | 'highlights'
  | 'notes'
  | 'citations'
  | 'provenanceLinks'
  | 'texProjects'
  | 'synthesis';

interface CollectionRecord<T = unknown> {
  key: string;
  value: T;
}

let dbPromise: Promise<IDBDatabase> | null = null;
const migratedKeys = new Map<string, Promise<void>>();

function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined';
}

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains(STORE)) {
          d.createObjectStore(STORE, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => {
        const d = req.result;
        d.onversionchange = () => {
          d.close();
          dbPromise = null;
        };
        resolve(d);
      };
      req.onerror = () => reject(req.error);
    });
    dbPromise.catch(() => {
      dbPromise = null;
    });
  }
  return dbPromise;
}

function toStorageError(e: unknown, key: string): Error {
  if (isQuotaError(e)) return new StorageFullError(key);
  return e instanceof Error ? e : new Error(String(e ?? `IndexedDB failed for ${key}`));
}

async function runTx<T>(
  mode: IDBTransactionMode,
  key: string,
  fn: (store: IDBObjectStore) => IDBRequest | void,
): Promise<T> {
  const d = await openDb();
  return new Promise<T>((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx = d.transaction(STORE, mode);
    } catch (e) {
      reject(toStorageError(e, key));
      return;
    }
    let result: T;
    let settled = false;
    const rejectOnce = (e: unknown) => {
      if (!settled) {
        settled = true;
        reject(toStorageError(e, key));
      }
    };
    tx.oncomplete = () => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };
    tx.onabort = () => rejectOnce(tx.error);
    tx.onerror = () => rejectOnce(tx.error);
    try {
      const req = fn(tx.objectStore(STORE));
      if (req) {
        req.onsuccess = () => {
          result = req.result as T;
        };
      }
    } catch (e) {
      rejectOnce(e);
      try {
        tx.abort();
      } catch {
        /* already finished */
      }
    }
  });
}

function readLegacyJson<T>(key: string): { present: boolean; value: T | null } {
  try {
    const raw = localStorage.getItem(`${LEGACY_PREFIX}${key}`);
    if (raw === null) return { present: false, value: null };
    return { present: true, value: JSON.parse(raw) as T };
  } catch {
    return { present: false, value: null };
  }
}

function writeLegacyJson<T>(key: string, value: T): void {
  try {
    localStorage.setItem(`${LEGACY_PREFIX}${key}`, JSON.stringify(value));
  } catch (e) {
    if (isQuotaError(e)) throw new StorageFullError(key);
    throw e;
  }
}

async function migrateKeyOnce(key: string): Promise<void> {
  if (!hasIndexedDb()) return;
  let pending = migratedKeys.get(key);
  if (!pending) {
    pending = (async () => {
      const legacy = readLegacyJson(key);
      if (!legacy.present) return;
      try {
        const existing = await runTx<CollectionRecord | undefined>('readonly', key, s => s.get(key));
        if (existing === undefined) {
          await runTx<void>('readwrite', key, s => s.put({ key, value: legacy.value } satisfies CollectionRecord));
          const verified = await runTx<CollectionRecord | undefined>('readonly', key, s => s.get(key));
          if (verified === undefined) return;
        }
        try {
          localStorage.removeItem(`${LEGACY_PREFIX}${key}`);
        } catch {
          /* ignore */
        }
      } catch (e) {
        // Leave legacy localStorage data intact so it can be read/retried next time.
        console.warn(`[papyr] could not migrate papyr:${key} to IndexedDB yet (#2):`, e);
        migratedKeys.delete(key);
      }
    })();
    migratedKeys.set(key, pending);
  }
  await pending;
}

/** Reads an array collection (documents, notes, highlights, citations, etc.). */
export async function readWorkspaceList<T>(key: WorkspaceCollectionKey): Promise<T[]> {
  if (!hasIndexedDb()) {
    const legacy = readLegacyJson<T[]>(key);
    return Array.isArray(legacy.value) ? legacy.value : [];
  }
  await migrateKeyOnce(key);
  try {
    const row = await runTx<CollectionRecord<T[]> | undefined>('readonly', key, s => s.get(key));
    if (row && Array.isArray(row.value)) return row.value;
    const legacy = readLegacyJson<T[]>(key);
    return Array.isArray(legacy.value) ? legacy.value : [];
  } catch (e) {
    const legacy = readLegacyJson<T[]>(key);
    if (legacy.present && Array.isArray(legacy.value)) return legacy.value;
    throw e;
  }
}

/** Writes an array collection atomically. Throws `StorageFullError` on quota overflow. */
export async function writeWorkspaceList<T>(key: WorkspaceCollectionKey, data: T[]): Promise<void> {
  if (!hasIndexedDb()) {
    writeLegacyJson(key, data);
    return;
  }
  await migrateKeyOnce(key);
  await runTx<void>('readwrite', key, s => s.put({ key, value: data } satisfies CollectionRecord<T[]>));
}

/** Read and append annotation records in one transaction, so a citation and
 * its source highlight are saved together and concurrent inserts both survive. */
export async function appendWorkspaceAnnotations({
  citation, highlight,
}: { citation?: Citation; highlight?: Highlight }): Promise<void> {
  const records: ['highlights' | 'citations', Highlight | Citation][] = [];
  if (highlight) records.push(['highlights', highlight]);
  if (citation) records.push(['citations', citation]);
  const sourceDocId = citation && highlight ? citation.docId : null;

  const checkSourceDocument = (documents: Document[] | null | undefined) => {
    if (sourceDocId !== null && !documents?.some(doc => doc.id === sourceDocId)) {
      throw new Error('The source PDF is no longer in this workspace');
    }
  };

  const append = (key: string, existing: unknown[], row: Highlight | Citation): unknown[] => {
    if (key === 'citations' && highlight && citation
      && (existing as Citation[]).some(c => c.bibtexKey.toLowerCase() === citation.bibtexKey.toLowerCase())) {
      throw new Error('Citation key is already in use');
    }
    return [...existing, row];
  };

  if (!hasIndexedDb()) {
    if (sourceDocId !== null) checkSourceDocument(readLegacyJson<Document[]>('documents').value);
    const updates = records.map(([key, row]) => {
      const snapshot = readLegacyJson<unknown[]>(key);
      return { key, snapshot, data: append(key, Array.isArray(snapshot.value) ? snapshot.value : [], row) };
    });
    let saved = 0;
    try {
      for (const { key, data } of updates) {
        writeLegacyJson(key, data);
        saved++;
      }
    } catch (error) {
      for (const { key, snapshot } of updates.slice(0, saved)) {
        if (snapshot.present) writeLegacyJson(key, snapshot.value);
        else localStorage.removeItem(`${LEGACY_PREFIX}${key}`);
      }
      throw error;
    }
    return;
  }

  await Promise.all([
    ...records.map(([key]) => migrateKeyOnce(key)),
    ...(sourceDocId === null ? [] : [migrateKeyOnce('documents')]),
  ]);
  let failure: unknown;
  try {
    await runTx<void>('readwrite', 'annotations', store => {
      if (sourceDocId !== null) {
        const docRequest = store.get('documents');
        docRequest.onsuccess = () => {
          try {
            checkSourceDocument((docRequest.result as CollectionRecord<Document[]> | undefined)?.value
              ?? readLegacyJson<Document[]>('documents').value);
          } catch (error) {
            failure = error;
            store.transaction.abort();
          }
        };
      }
      for (const [key, row] of records) {
        const request = store.get(key);
        request.onsuccess = () => {
          try {
            const stored = (request.result as CollectionRecord<unknown[]> | undefined)?.value
              ?? readLegacyJson<unknown[]>(key).value;
            store.put({ key, value: append(key, Array.isArray(stored) ? stored : [], row) });
          } catch (error) {
            failure = error;
            store.transaction.abort();
          }
        };
      }
    });
  } catch (error) {
    throw failure ?? error;
  }
}

/** Reads a singleton record (e.g. dashboard synthesis). */
export async function readWorkspaceRecord<T>(key: WorkspaceCollectionKey): Promise<T | null> {
  if (!hasIndexedDb()) {
    const legacy = readLegacyJson<T>(key);
    return legacy.present ? legacy.value : null;
  }
  await migrateKeyOnce(key);
  try {
    const row = await runTx<CollectionRecord<T | null> | undefined>('readonly', key, s => s.get(key));
    if (row !== undefined) return row.value;
    const legacy = readLegacyJson<T>(key);
    return legacy.present ? legacy.value : null;
  } catch (e) {
    const legacy = readLegacyJson<T>(key);
    if (legacy.present) return legacy.value;
    throw e;
  }
}

/** Writes a singleton record atomically. Throws `StorageFullError` on quota overflow. */
export async function writeWorkspaceRecord<T>(key: WorkspaceCollectionKey, data: T): Promise<void> {
  if (!hasIndexedDb()) {
    writeLegacyJson(key, data);
    return;
  }
  await migrateKeyOnce(key);
  await runTx<void>('readwrite', key, s => s.put({ key, value: data } satisfies CollectionRecord<T>));
}

/** Clears every stored collection and resets the cached DB handle. Tests only. */
export async function clearWorkspaceStoreForTests(): Promise<void> {
  migratedKeys.clear();
  if (hasIndexedDb()) {
    try {
      await runTx<void>('readwrite', 'clear', s => s.clear());
    } catch {
      /* ignore */
    }
  }
  void dbPromise?.then(d => d.close(), () => {});
  dbPromise = null;
}

/** Drops the cached DB handle and migration flags without wiping data (simulates reload). Tests only. */
export function resetWorkspaceStoreForTests(): void {
  void dbPromise?.then(d => d.close(), () => {});
  dbPromise = null;
  migratedKeys.clear();
}
