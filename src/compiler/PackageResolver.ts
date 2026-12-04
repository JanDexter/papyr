/**
 * On-demand LaTeX package resolver with IndexedDB persistent caching.
 *
 * Fetches TeX files from this install's own TeX tree (/texlive/pdftex/,
 * built by scripts/fetch-texlive.mjs) and stores them in IndexedDB for
 * offline/fast re-use. Implements LRU eviction when the cache exceeds its
 * configured size limit.
 *
 * The base URL used to be https://texlive.net/, a third party. A
 * self-hosted Papyr contacts no one but itself (#35, #99), so the default
 * is now a same-origin path.
 */

import type {
  PackageResolver as IPackageResolver,
  PackageResolverConfig,
  PackageCacheEntry,
} from './types';

/** File extensions the resolver will accept. */
const SUPPORTED_EXTENSIONS = new Set([
  '.sty', '.cls', '.bst', '.fd', '.def', '.tfm',
  // The rest of what pdfTeX reads from the tree (#35): class options,
  // configuration, babel languages, fonts, encodings, font maps, the format.
  '.tex', '.clo', '.cfg', '.ldf', '.dfu', '.pfb', '.vf', '.enc', '.map', '.fmt', '.ltx',
  '.cbx', '.bbx', '.lbx', '.dbx', '.ini', '.dat',
]);

/** Default configuration values. */
const DEFAULT_CONFIG: PackageResolverConfig = {
  cdnBaseUrl: '/texlive/pdftex/',
  fetchTimeout: 10_000,
  maxCacheSize: 500 * 1024 * 1024, // 500 MB
};

/** IndexedDB database name. */
const DB_NAME = 'papyr-packages';
/** IndexedDB database version. */
const DB_VERSION = 1;
/** Object store name for package entries. */
const STORE_NAME = 'packages';

/**
 * Opens (or creates) the IndexedDB database for package caching.
 */
function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'path' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * Extracts the file extension from a path (lowercased, including the dot).
 */
function getExtension(filePath: string): string {
  const lastDot = filePath.lastIndexOf('.');
  if (lastDot === -1) return '';
  return filePath.slice(lastDot).toLowerCase();
}

/**
 * Concrete implementation of the PackageResolver interface.
 *
 * Resolves LaTeX package files by first checking IndexedDB cache,
 * then fetching from a configurable CDN with timeout and retry logic.
 */
export class PackageResolverImpl implements IPackageResolver {
  private config: PackageResolverConfig;
  private engineVersion: string;
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(config?: Partial<PackageResolverConfig>, engineVersion: string = '1.0.0') {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.engineVersion = engineVersion;
  }

  /**
   * Get (or lazily open) the IndexedDB database connection.
   */
  private getDb(): Promise<IDBDatabase> {
    if (!this.dbPromise) {
      this.dbPromise = openDatabase();
    }
    return this.dbPromise;
  }

  /**
   * Resolve a package file path to its contents.
   *
   * 1. Validates the file extension is supported.
   * 2. Checks IndexedDB cache — if found, updates lastAccessed and returns data.
   * 3. On cache miss, fetches from CDN with timeout and retry.
   * 4. Stores the fetched result in IndexedDB.
   * 5. Enforces cache size limit via LRU eviction.
   */
  async resolve(filePath: string): Promise<Uint8Array> {
    const ext = getExtension(filePath);
    if (!SUPPORTED_EXTENSIONS.has(ext)) {
      throw new Error(
        `Unsupported package file extension "${ext}" for path: ${filePath}. ` +
          `Supported: ${[...SUPPORTED_EXTENSIONS].join(', ')}`,
      );
    }

    // Check cache first
    const cached = await this.getFromCache(filePath);
    if (cached) {
      // Update lastAccessed for LRU tracking
      await this.touchEntry(filePath);
      return cached.data;
    }

    // Fetch from CDN with retry
    const data = await this.fetchWithRetry(filePath);

    // Store in cache
    await this.storeInCache(filePath, data);

    // Enforce cache size limit
    await this.evictToLimit(this.config.maxCacheSize);

    return data;
  }

  /**
   * Check if a file is already in the persistent cache.
   */
  async isCached(filePath: string): Promise<boolean> {
    const entry = await this.getFromCache(filePath);
    return entry !== null;
  }

  /**
   * Every cached file written for `engineVersion`. The compile worker
   * preloads these into the engine at start, which is what lets a project
   * that compiled once compile again offline (#35). Entries for another
   * version are skipped: a format file only loads into the engine and tree
   * it was built with.
   */
  async listCached(engineVersion: string = this.engineVersion): Promise<PackageCacheEntry[]> {
    const db = await this.getDb();
    const entries = await this.getAllEntries(db);
    return entries.filter((e) => e.engineVersion === engineVersion);
  }

  /** Cache a file the engine downloaded itself during a compile. */
  async store(filePath: string, data: Uint8Array): Promise<void> {
    await this.storeInCache(filePath, data);
    await this.evictToLimit(this.config.maxCacheSize);
  }

  /**
   * Remove a corrupt or stale entry from the cache.
   */
  async invalidate(filePath: string): Promise<void> {
    const db = await this.getDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const request = store.delete(filePath);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  }

  /**
   * Get total size of all cached packages in bytes.
   */
  async getCacheSize(): Promise<number> {
    const db = await this.getDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const request = store.getAll();

      request.onsuccess = () => {
        const entries = request.result as PackageCacheEntry[];
        const totalSize = entries.reduce((sum, entry) => sum + entry.size, 0);
        resolve(totalSize);
      };
      request.onerror = () => reject(request.error);
    });
  }

  /**
   * Evict least-recently-used entries until cache is under the given byte limit.
   * Entries are sorted by lastAccessed ascending (oldest first) and removed
   * one by one until the total size is within bounds.
   */
  async evictToLimit(maxBytes: number): Promise<void> {
    const db = await this.getDb();
    const entries = await this.getAllEntries(db);

    let totalSize = entries.reduce((sum, entry) => sum + entry.size, 0);
    if (totalSize <= maxBytes) return;

    // Sort by lastAccessed ascending (oldest first for eviction)
    entries.sort((a, b) => a.lastAccessed.localeCompare(b.lastAccessed));

    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);

    for (const entry of entries) {
      if (totalSize <= maxBytes) break;
      store.delete(entry.path);
      totalSize -= entry.size;
    }

    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /**
   * Retrieve a cache entry from IndexedDB, or null if not found.
   */
  private async getFromCache(filePath: string): Promise<PackageCacheEntry | null> {
    const db = await this.getDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const request = store.get(filePath);

      request.onsuccess = () => {
        const entry = request.result as PackageCacheEntry | undefined;
        resolve(entry ?? null);
      };
      request.onerror = () => reject(request.error);
    });
  }

  /**
   * Update the lastAccessed timestamp of a cached entry.
   */
  private async touchEntry(filePath: string): Promise<void> {
    const db = await this.getDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const getRequest = store.get(filePath);

      getRequest.onsuccess = () => {
        const entry = getRequest.result as PackageCacheEntry | undefined;
        if (entry) {
          entry.lastAccessed = new Date().toISOString();
          const putRequest = store.put(entry);
          putRequest.onsuccess = () => resolve();
          putRequest.onerror = () => reject(putRequest.error);
        } else {
          resolve();
        }
      };
      getRequest.onerror = () => reject(getRequest.error);
    });
  }

  /**
   * Store a package file in the IndexedDB cache.
   */
  private async storeInCache(filePath: string, data: Uint8Array): Promise<void> {
    const db = await this.getDb();
    const entry: PackageCacheEntry = {
      path: filePath,
      data,
      lastAccessed: new Date().toISOString(),
      size: data.byteLength,
      engineVersion: this.engineVersion,
    };

    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const request = store.put(entry);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  }

  /**
   * Retrieve all cache entries from IndexedDB.
   */
  private async getAllEntries(db: IDBDatabase): Promise<PackageCacheEntry[]> {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const request = store.getAll();
      request.onsuccess = () => resolve(request.result as PackageCacheEntry[]);
      request.onerror = () => reject(request.error);
    });
  }

  /**
   * Fetch a file from the CDN with AbortController timeout.
   * Retries once on timeout or network error.
   * Validates the response content type and size before accepting.
   */
  private async fetchWithRetry(filePath: string): Promise<Uint8Array> {
    const attempt = async (): Promise<Uint8Array> => {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.config.fetchTimeout);

      try {
        // Relative to the page or worker, so the default base stays same-origin.
        const url = new URL(this.buildUrl(filePath), typeof location !== 'undefined' ? location.href : undefined).href;
        const response = await fetch(url, { signal: controller.signal });

        if (!response.ok) {
          throw new Error(
            `Failed to fetch package "${filePath}": HTTP ${response.status} ${response.statusText}`,
          );
        }

        // Validate response size — reject suspiciously large files (>10 MB for a single package file)
        const MAX_PACKAGE_FILE_SIZE = this.config.maxFileSize ?? 10 * 1024 * 1024; // 10 MB
        const contentLength = response.headers?.get('content-length');
        if (contentLength && parseInt(contentLength, 10) > MAX_PACKAGE_FILE_SIZE) {
          throw new Error(
            `Package file "${filePath}" exceeds maximum allowed size (${contentLength} bytes > ${MAX_PACKAGE_FILE_SIZE})`,
          );
        }

        const buffer = await response.arrayBuffer();

        // Enforce size limit on the actual downloaded content
        if (buffer.byteLength > MAX_PACKAGE_FILE_SIZE) {
          throw new Error(
            `Package file "${filePath}" exceeds maximum allowed size (${buffer.byteLength} bytes)`,
          );
        }

        // Reject empty responses — a valid package file should have content
        if (buffer.byteLength === 0) {
          throw new Error(
            `Package file "${filePath}" is empty (0 bytes). Possible CDN error.`,
          );
        }

        return new Uint8Array(buffer);
      } finally {
        clearTimeout(timeoutId);
      }
    };

    try {
      return await attempt();
    } catch (firstError) {
      // Retry once on timeout or network error
      if (isRetryableError(firstError)) {
        try {
          return await attempt();
        } catch (retryError) {
          throw new Error(
            `Failed to resolve package "${filePath}" after retry. ` +
              `A network connection is required. ` +
              `Original error: ${errorMessage(firstError)}`,
          );
        }
      }
      // Non-retryable errors (e.g. HTTP 404) throw immediately
      throw firstError;
    }
  }

  /**
   * Build the full CDN URL for a package file path.
   * Validates the path to prevent path traversal attacks.
   *
   * @throws Error if the path contains traversal sequences or invalid characters.
   */
  private buildUrl(filePath: string): string {
    const base = this.config.cdnBaseUrl.endsWith('/')
      ? this.config.cdnBaseUrl
      : this.config.cdnBaseUrl + '/';

    // Normalize the file path — remove leading slashes
    const normalized = filePath.replace(/^\/+/, '');

    // Reject path traversal sequences
    if (normalized.includes('..')) {
      throw new Error(
        `Path traversal not allowed in package path: "${filePath}"`,
      );
    }

    // Reject URL-encoded traversal patterns (%2e = '.', %2f = '/')
    if (/%2[eEfF]/i.test(normalized)) {
      throw new Error(
        `URL-encoded traversal characters not allowed in package path: "${filePath}"`,
      );
    }

    // Reject absolute URLs or protocol-relative paths
    if (/^[a-z]+:/i.test(normalized) || normalized.startsWith('//')) {
      throw new Error(
        `Absolute URLs not allowed in package path: "${filePath}"`,
      );
    }

    // Reject null bytes
    if (normalized.includes('\0')) {
      throw new Error(
        `Null bytes not allowed in package path: "${filePath}"`,
      );
    }

    return base + normalized;
  }
}

/**
 * Determine if an error is retryable (network error or timeout).
 */
function isRetryableError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'AbortError') {
    return true; // Timeout via AbortController
  }
  if (error instanceof TypeError) {
    // fetch() throws TypeError for network failures (e.g. offline, DNS)
    return true;
  }
  return false;
}

/**
 * Extract a message string from an unknown error.
 */
function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
