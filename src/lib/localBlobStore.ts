/**
 * Local binary PDF storage for the standalone web app (#3).
 *
 * Uses the browser's Origin Private File System (OPFS) when available for
 * near-native disk I/O with zero base64 overhead, falling back to binary
 * `Uint8Array` records in IndexedDB (`papyr` / `blobs`). Reads remain 100%
 * backwards-compatible with legacy base64 strings stored in IndexedDB.
 */
import { StorageFullError, isQuotaError } from './storageFull';

const DB_NAME = 'papyr';
const STORE_NAME = 'blobs';
const DB_VERSION = 1;
const OPFS_DIR = 'papyr-pdfs';

let idbPromise: Promise<IDBDatabase> | null = null;

/** Decodes a base64 string into raw bytes. */
export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Encodes raw bytes as base64 in chunks so large PDFs never blow call-stack limits. */
export function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/** Computes lowercase hex SHA-256 of raw bytes via WebCrypto. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Safe filename for OPFS entries (no path separators or traversal). */
function opfsFileName(docId: string): string {
  return `${docId.replace(/[^A-Za-z0-9._-]/g, '_')}.pdf`;
}

async function getOpfsDir(): Promise<FileSystemDirectoryHandle | null> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return null;
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(OPFS_DIR, { create: true });
  } catch {
    return null;
  }
}

function openBlobDb(): Promise<IDBDatabase> {
  if (!idbPromise) {
    idbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB is unavailable in this browser.'));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => { db.close(); idbPromise = null; };
        resolve(db);
      };
      req.onerror = () => reject(req.error);
    });
    idbPromise.catch(() => { idbPromise = null; });
  }
  return idbPromise;
}

async function idbPutRaw(key: string, value: Uint8Array): Promise<void> {
  const db = await openBlobDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(isQuotaError(tx.error) ? new StorageFullError(key) : tx.error);
    tx.onabort = () => reject(isQuotaError(tx.error) ? new StorageFullError(key) : tx.error);
  });
}

async function idbGetRaw(key: string): Promise<Uint8Array | ArrayBuffer | string | undefined> {
  const db = await openBlobDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(key);
    req.onsuccess = () => resolve(req.result as Uint8Array | ArrayBuffer | string | undefined);
    req.onerror = () => reject(req.error);
  });
}

async function idbDeleteRaw(key: string): Promise<void> {
  const db = await openBlobDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * Persists raw PDF bytes locally. Prefers OPFS (fast, no base64 bloat) and falls
 * back seamlessly to binary `Uint8Array` in IndexedDB.
 */
export async function putPdfBlob(docId: string, bytes: Uint8Array): Promise<void> {
  const dir = await getOpfsDir();
  if (dir) {
    try {
      const handle = await dir.getFileHandle(opfsFileName(docId), { create: true });
      const writable = await handle.createWritable();
      await writable.write(bytes as BufferSource);
      await writable.close();
      // Remove any stale legacy IndexedDB entry so we don't store two copies.
      await idbDeleteRaw(`pdf:${docId}`).catch(() => {});
      return;
    } catch (e) {
      if (isQuotaError(e)) throw new StorageFullError(`pdf:${docId}`);
      // Fall back to binary IndexedDB when OPFS createWritable isn't supported.
    }
  }
  await idbPutRaw(`pdf:${docId}`, bytes);
}

/**
 * Reads a stored PDF as raw `Uint8Array`. Checks OPFS first, then IndexedDB
 * (supporting both binary `Uint8Array`/`ArrayBuffer` and legacy base64 strings).
 */
export async function getPdfBlob(docId: string): Promise<Uint8Array | null> {
  const dir = await getOpfsDir();
  if (dir) {
    try {
      const handle = await dir.getFileHandle(opfsFileName(docId));
      const file = await handle.getFile();
      return new Uint8Array(await file.arrayBuffer());
    } catch {
      // Not in OPFS — check IndexedDB below.
    }
  }

  const stored = await idbGetRaw(`pdf:${docId}`).catch(() => undefined);
  if (stored === undefined || stored === null) return null;
  // ArrayBuffer.isView is realm-safe (fake-indexeddb / workers return views from another realm).
  if (ArrayBuffer.isView(stored)) {
    return new Uint8Array(stored.buffer.slice(stored.byteOffset, stored.byteOffset + stored.byteLength));
  }
  if (stored instanceof ArrayBuffer || Object.prototype.toString.call(stored) === '[object ArrayBuffer]') {
    return new Uint8Array(stored as ArrayBuffer);
  }
  if (typeof stored === 'string') return stored.length > 0 ? base64ToBytes(stored) : null;
  return null;
}

/** Deletes a stored PDF from both OPFS and IndexedDB. */
export async function deletePdfBlob(docId: string): Promise<void> {
  const dir = await getOpfsDir();
  if (dir) {
    await dir.removeEntry(opfsFileName(docId)).catch(() => {});
  }
  await idbDeleteRaw(`pdf:${docId}`).catch(() => {});
}

/** Resets cached IndexedDB handle (tests only). */
export function resetBlobStoreForTests(): void {
  void idbPromise?.then(d => d.close(), () => {});
  idbPromise = null;
}
