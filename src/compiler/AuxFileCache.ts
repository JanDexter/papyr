/**
 * IndexedDB-backed auxiliary file cache for persisting .aux, .toc, .lof, .lot, .bbl
 * files between compilations. Isolated per project using composite keys.
 *
 * @module AuxFileCache
 */

import type { AuxFileCache as IAuxFileCache, AuxCacheEntry } from './types';

/** IndexedDB database name for auxiliary file storage. */
const DB_NAME = 'papyr-aux';

/** IndexedDB database version. */
const DB_VERSION = 1;

/** Object store name within the database. */
const STORE_NAME = 'auxFiles';

/**
 * Compute a SHA-256 content hash for a Uint8Array using SubtleCrypto.
 * Falls back to a simple djb2 hash if SubtleCrypto is unavailable.
 */
async function computeContentHash(data: Uint8Array): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = new Uint8Array(hashBuffer);
    return Array.from(hashArray)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  // Fallback: djb2 hash (for environments without SubtleCrypto)
  let hash = 5381;
  for (let i = 0; i < data.length; i++) {
    hash = ((hash << 5) + hash + data[i]) | 0;
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Open (or create) the IndexedDB database for auxiliary file storage.
 */
function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'key' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Maximum total auxiliary cache size (100 MB). */
const MAX_AUX_CACHE_SIZE = 100 * 1024 * 1024;

/**
 * Implementation of the AuxFileCache interface using IndexedDB for persistence.
 *
 * Each entry is stored with a composite key `${projectId}:${filename}` to ensure
 * project isolation. Content hashes are computed for `.aux` files to enable
 * single-pass optimization when auxiliary output is stable.
 *
 * Enforces a maximum cache size with LRU-style eviction (oldest entries removed first).
 */
export class IndexedDBAuxFileCache implements IAuxFileCache {
  private dbPromise: Promise<IDBDatabase> | null = null;

  /**
   * Get the database instance, opening it lazily on first access.
   */
  private getDb(): Promise<IDBDatabase> {
    if (!this.dbPromise) {
      this.dbPromise = openDatabase();
    }
    return this.dbPromise;
  }

  /**
   * Build the composite key for an entry.
   * Validates projectId to prevent key injection.
   *
   * @throws Error if projectId contains ':' which would break key isolation.
   */
  private buildKey(projectId: string, filename: string): string {
    if (projectId.includes(':')) {
      throw new Error(
        `Invalid projectId "${projectId}": must not contain ':' (used as key separator)`,
      );
    }
    if (filename.includes(':')) {
      throw new Error(
        `Invalid filename "${filename}": must not contain ':' (used as key separator)`,
      );
    }
    return `${projectId}:${filename}`;
  }

  /**
   * Store auxiliary files for a project in IndexedDB.
   *
   * Each file in the map is stored as a separate entry with a composite key.
   * Content hashes are computed for `.aux` files to support change detection.
   */
  async store(projectId: string, files: Map<string, Uint8Array>): Promise<void> {
    const createdAt = new Date().toISOString();

    // Pre-compute all content hashes BEFORE opening the transaction,
    // since await inside a transaction causes it to auto-commit.
    const entries: AuxCacheEntry[] = [];
    for (const [filename, data] of files) {
      const key = this.buildKey(projectId, filename);
      const isAuxFile = filename.endsWith('.aux');
      const contentHash = isAuxFile ? await computeContentHash(data) : '';

      entries.push({ key, data, contentHash, createdAt });
    }

    // Now perform all writes in a single synchronous transaction
    const db = await this.getDb();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);

    for (const entry of entries) {
      store.put(entry);
    }

    // Wait for the transaction to complete
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    // Enforce cache size limit — evict oldest entries if over budget
    await this.evictIfOverLimit();
  }

  /**
   * Retrieve all cached auxiliary files for a project.
   *
   * Returns a Map of filename → content, or null if no entries exist for the project.
   * Only returns files belonging to the requested projectId (project isolation).
   */
  async retrieve(projectId: string): Promise<Map<string, Uint8Array> | null> {
    const db = await this.getDb();
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);

    const entries = await new Promise<AuxCacheEntry[]>((resolve, reject) => {
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result as AuxCacheEntry[]);
      req.onerror = () => reject(req.error);
    });

    const prefix = `${projectId}:`;
    const projectEntries = entries.filter((entry) => entry.key.startsWith(prefix));

    if (projectEntries.length === 0) {
      return null;
    }

    const result = new Map<string, Uint8Array>();
    for (const entry of projectEntries) {
      // Strip the project prefix to get the filename
      const filename = entry.key.slice(prefix.length);
      result.set(filename, entry.data);
    }

    return result;
  }

  /**
   * Discard all cached auxiliary files for a project.
   *
   * Removes every entry whose key starts with `${projectId}:`.
   */
  async discard(projectId: string): Promise<void> {
    const db = await this.getDb();

    // First, read all keys to find which ones belong to this project
    const tx1 = db.transaction(STORE_NAME, 'readonly');
    const store1 = tx1.objectStore(STORE_NAME);

    const allEntries = await new Promise<AuxCacheEntry[]>((resolve, reject) => {
      const req = store1.getAll();
      req.onsuccess = () => resolve(req.result as AuxCacheEntry[]);
      req.onerror = () => reject(req.error);
    });

    const prefix = `${projectId}:`;
    const keysToDelete = allEntries
      .filter((entry) => entry.key.startsWith(prefix))
      .map((entry) => entry.key);

    if (keysToDelete.length === 0) return;

    // Then delete them in a separate readwrite transaction
    const tx2 = db.transaction(STORE_NAME, 'readwrite');
    const store2 = tx2.objectStore(STORE_NAME);

    for (const key of keysToDelete) {
      store2.delete(key);
    }

    await new Promise<void>((resolve, reject) => {
      tx2.oncomplete = () => resolve();
      tx2.onerror = () => reject(tx2.error);
    });
  }

  /**
   * Evict oldest entries if total cache size exceeds MAX_AUX_CACHE_SIZE.
   * Entries are sorted by createdAt ascending (oldest first) and removed
   * until the total size is within bounds.
   */
  private async evictIfOverLimit(): Promise<void> {
    const db = await this.getDb();
    const tx1 = db.transaction(STORE_NAME, 'readonly');
    const store1 = tx1.objectStore(STORE_NAME);

    const allEntries = await new Promise<AuxCacheEntry[]>((resolve, reject) => {
      const req = store1.getAll();
      req.onsuccess = () => resolve(req.result as AuxCacheEntry[]);
      req.onerror = () => reject(req.error);
    });

    let totalSize = allEntries.reduce((sum, entry) => sum + entry.data.byteLength, 0);
    if (totalSize <= MAX_AUX_CACHE_SIZE) return;

    // Sort by createdAt ascending (oldest first for eviction)
    allEntries.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    const keysToDelete: string[] = [];
    for (const entry of allEntries) {
      if (totalSize <= MAX_AUX_CACHE_SIZE) break;
      keysToDelete.push(entry.key);
      totalSize -= entry.data.byteLength;
    }

    if (keysToDelete.length === 0) return;

    const tx2 = db.transaction(STORE_NAME, 'readwrite');
    const store2 = tx2.objectStore(STORE_NAME);
    for (const key of keysToDelete) {
      store2.delete(key);
    }

    await new Promise<void>((resolve, reject) => {
      tx2.oncomplete = () => resolve();
      tx2.onerror = () => reject(tx2.error);
    });
  }

  /**
   * Get the content hash of the stored `.aux` file for a project.
   *
   * Looks for `${projectId}:main.aux` first; if not found, returns the hash
   * of the first `.aux` file found for the project. Returns null if no `.aux`
   * file is cached for the project.
   */
  async getAuxHash(projectId: string): Promise<string | null> {
    const db = await this.getDb();
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);

    // Try main.aux first
    const mainKey = this.buildKey(projectId, 'main.aux');
    const mainEntry = await new Promise<AuxCacheEntry | undefined>((resolve, reject) => {
      const req = store.get(mainKey);
      req.onsuccess = () => resolve(req.result as AuxCacheEntry | undefined);
      req.onerror = () => reject(req.error);
    });

    if (mainEntry && mainEntry.contentHash) {
      return mainEntry.contentHash;
    }

    // Fallback: find first .aux file for this project
    const allEntries = await new Promise<AuxCacheEntry[]>((resolve, reject) => {
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result as AuxCacheEntry[]);
      req.onerror = () => reject(req.error);
    });

    const prefix = `${projectId}:`;
    const auxEntry = allEntries.find(
      (entry) =>
        entry.key.startsWith(prefix) && entry.key.endsWith('.aux') && entry.contentHash,
    );

    return auxEntry?.contentHash ?? null;
  }
}
