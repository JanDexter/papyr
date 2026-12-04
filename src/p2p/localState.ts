/**
 * Local copy of each secure project's Y.Doc, plus the updates the relay has
 * not acknowledged yet (#92).
 *
 * Without it, a session started with an empty doc. After an offline edit
 * and a reload, the relay's older copy would arrive, look complete, and be
 * mirrored over the newer local files. Restoring the doc first means the
 * relay's copy merges into the local one instead.
 *
 * IndexedDB rather than localStorage: a doc with its history can outgrow
 * localStorage's few megabytes.
 */

const DB_NAME = 'papyr-secure';
const STORE = 'docs';

export interface SavedDocState {
  state?: Uint8Array;
  pending?: Uint8Array[];
  /** The newest member list this device has verified (#107), so a relay
   * cannot serve an older one after a reload. */
  listFrame?: Uint8Array;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function db(): Promise<IDBDatabase | null> {
  if (!dbPromise) {
    dbPromise = new Promise(resolve => {
      try {
        if (typeof indexedDB === 'undefined') return resolve(null);
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  return dbPromise;
}

function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T | undefined> {
  return db().then(d => new Promise<T | undefined>(resolve => {
    if (!d) return resolve(undefined);
    try {
      const req = fn(d.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => resolve(req.result as T);
      req.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  }));
}

export function loadDocState(key: string): Promise<SavedDocState> {
  return run<SavedDocState>('readonly', s => s.get(key)).then(v => v ?? {});
}

export async function saveDocState(key: string, value: SavedDocState): Promise<void> {
  await run('readwrite', s => s.put(value, key));
}

export async function deleteDocState(key: string): Promise<void> {
  await run('readwrite', s => s.delete(key));
}
