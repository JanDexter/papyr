import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { PackageResolverImpl } from './PackageResolver';

// Reset IndexedDB between tests
beforeEach(() => {
  // Clear all databases
  indexedDB = new IDBFactory();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Helper to create a mock fetch that returns given data.
 */
function mockFetchSuccess(data: Uint8Array) {
  return vi.fn().mockResolvedValue({
    ok: true,
    arrayBuffer: () => Promise.resolve(data.buffer),
  });
}

/**
 * Helper to create a mock fetch that fails with network error.
 */
function mockFetchNetworkError() {
  return vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
}

/**
 * Helper to create a mock fetch that returns HTTP error.
 */
function mockFetchHttpError(status: number, statusText: string) {
  return vi.fn().mockResolvedValue({
    ok: false,
    status,
    statusText,
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
  });
}

describe('PackageResolverImpl', () => {
  let resolver: PackageResolverImpl;

  beforeEach(() => {
    resolver = new PackageResolverImpl(
      { cdnBaseUrl: 'https://cdn.example.com/', fetchTimeout: 10_000, maxCacheSize: 500 * 1024 * 1024 },
      '1.0.0',
    );
  });

  describe('resolve()', () => {
    it('fetches a .sty file from CDN and returns its contents', async () => {
      const expected = new Uint8Array([1, 2, 3, 4, 5]);
      globalThis.fetch = mockFetchSuccess(expected);

      const result = await resolver.resolve('geometry.sty');
      expect(result).toEqual(expected);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      expect(globalThis.fetch).toHaveBeenCalledWith(
        'https://cdn.example.com/geometry.sty',
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    });

    it('returns cached data on second resolve without network request', async () => {
      const data = new Uint8Array([10, 20, 30]);
      globalThis.fetch = mockFetchSuccess(data);

      // First resolve — fetches from CDN
      await resolver.resolve('amsmath.sty');
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);

      // Second resolve — should use cache
      const result = await resolver.resolve('amsmath.sty');
      expect(Array.from(result)).toEqual(Array.from(data));
      expect(globalThis.fetch).toHaveBeenCalledTimes(1); // No additional fetch
    });

    it('rejects unsupported file extensions', async () => {
      await expect(resolver.resolve('readme.txt')).rejects.toThrow('Unsupported package file extension');
      await expect(resolver.resolve('image.png')).rejects.toThrow('Unsupported package file extension');
    });

    it('accepts all supported extensions', async () => {
      const data = new Uint8Array([1]);
      globalThis.fetch = mockFetchSuccess(data);

      for (const ext of ['.sty', '.cls', '.bst', '.fd', '.def', '.tfm']) {
        const result = await resolver.resolve(`test${ext}`);
        expect(result).toEqual(data);
      }
    });

    it('retries once on network error and succeeds', async () => {
      const data = new Uint8Array([5, 6, 7]);
      let callCount = 0;
      globalThis.fetch = vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Promise.reject(new TypeError('Failed to fetch'));
        }
        return Promise.resolve({
          ok: true,
          arrayBuffer: () => Promise.resolve(data.buffer),
        });
      });

      const result = await resolver.resolve('package.sty');
      expect(result).toEqual(data);
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    });

    it('throws after retry fails on network error', async () => {
      globalThis.fetch = mockFetchNetworkError();

      await expect(resolver.resolve('package.sty')).rejects.toThrow(
        'Failed to resolve package "package.sty" after retry',
      );
      // Initial attempt + 1 retry = 2 calls
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    });

    it('does not retry on HTTP 404 error', async () => {
      globalThis.fetch = mockFetchHttpError(404, 'Not Found');

      await expect(resolver.resolve('missing.sty')).rejects.toThrow('HTTP 404');
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    it('retries once on AbortError (timeout)', async () => {
      const data = new Uint8Array([9]);
      let callCount = 0;
      globalThis.fetch = vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          const err = new DOMException('The operation was aborted.', 'AbortError');
          return Promise.reject(err);
        }
        return Promise.resolve({
          ok: true,
          arrayBuffer: () => Promise.resolve(data.buffer),
        });
      });

      const result = await resolver.resolve('timeout.sty');
      expect(result).toEqual(data);
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    });

    it('normalizes leading slashes in file path', async () => {
      const data = new Uint8Array([1]);
      globalThis.fetch = mockFetchSuccess(data);

      await resolver.resolve('/texmf-dist/tex/latex/geometry.sty');
      expect(globalThis.fetch).toHaveBeenCalledWith(
        'https://cdn.example.com/texmf-dist/tex/latex/geometry.sty',
        expect.any(Object),
      );
    });

    it('handles CDN base URL without trailing slash', async () => {
      const noSlashResolver = new PackageResolverImpl(
        { cdnBaseUrl: 'https://cdn.example.com', fetchTimeout: 10_000, maxCacheSize: 500 * 1024 * 1024 },
        '1.0.0',
      );
      const data = new Uint8Array([1]);
      globalThis.fetch = mockFetchSuccess(data);

      await noSlashResolver.resolve('package.sty');
      expect(globalThis.fetch).toHaveBeenCalledWith(
        'https://cdn.example.com/package.sty',
        expect.any(Object),
      );
    });
  });

  describe('isCached()', () => {
    it('returns false for uncached files', async () => {
      expect(await resolver.isCached('nothere.sty')).toBe(false);
    });

    it('returns true after a file has been resolved', async () => {
      globalThis.fetch = mockFetchSuccess(new Uint8Array([1]));
      await resolver.resolve('cached.sty');
      expect(await resolver.isCached('cached.sty')).toBe(true);
    });
  });

  describe('invalidate()', () => {
    it('removes a cached entry', async () => {
      globalThis.fetch = mockFetchSuccess(new Uint8Array([1, 2, 3]));
      await resolver.resolve('removeme.sty');
      expect(await resolver.isCached('removeme.sty')).toBe(true);

      await resolver.invalidate('removeme.sty');
      expect(await resolver.isCached('removeme.sty')).toBe(false);
    });

    it('does not throw when invalidating a non-existent entry', async () => {
      await expect(resolver.invalidate('ghost.sty')).resolves.toBeUndefined();
    });
  });

  describe('getCacheSize()', () => {
    it('returns 0 for empty cache', async () => {
      expect(await resolver.getCacheSize()).toBe(0);
    });

    it('returns the sum of all cached entry sizes', async () => {
      const data10 = new Uint8Array(10);
      const data20 = new Uint8Array(20);

      globalThis.fetch = mockFetchSuccess(data10);
      await resolver.resolve('a.sty');

      globalThis.fetch = mockFetchSuccess(data20);
      await resolver.resolve('b.cls');

      expect(await resolver.getCacheSize()).toBe(30);
    });
  });

  describe('evictToLimit()', () => {
    it('does nothing when cache is under limit', async () => {
      const data = new Uint8Array(100);
      globalThis.fetch = mockFetchSuccess(data);
      await resolver.resolve('small.sty');

      await resolver.evictToLimit(500);
      expect(await resolver.isCached('small.sty')).toBe(true);
    });

    it('evicts oldest entries first (LRU)', async () => {
      // Directly populate the IndexedDB with controlled timestamps
      // to avoid issues with fake timers and fetch
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open('papyr-packages', 1);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains('packages')) {
            req.result.createObjectStore('packages', { keyPath: 'path' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });

      // Insert two entries with explicit timestamps
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('packages', 'readwrite');
        const store = tx.objectStore('packages');
        store.put({
          path: 'old.sty',
          data: new Uint8Array(100),
          lastAccessed: '2024-01-01T00:00:00.000Z',
          size: 100,
          engineVersion: '1.0.0',
        });
        store.put({
          path: 'new.cls',
          data: new Uint8Array(100),
          lastAccessed: '2024-01-01T00:00:10.000Z',
          size: 100,
          engineVersion: '1.0.0',
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });

      db.close();

      // Evict to 150 — should remove 'old.sty' (oldest lastAccessed)
      await resolver.evictToLimit(150);

      expect(await resolver.isCached('old.sty')).toBe(false);
      expect(await resolver.isCached('new.cls')).toBe(true);
    });

    it('evicts multiple entries until under limit', async () => {
      // Directly populate with controlled entries
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open('papyr-packages', 1);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains('packages')) {
            req.result.createObjectStore('packages', { keyPath: 'path' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });

      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('packages', 'readwrite');
        const store = tx.objectStore('packages');
        store.put({
          path: 'one.sty',
          data: new Uint8Array(100),
          lastAccessed: '2024-01-01T00:00:01.000Z',
          size: 100,
          engineVersion: '1.0.0',
        });
        store.put({
          path: 'two.cls',
          data: new Uint8Array(100),
          lastAccessed: '2024-01-01T00:00:02.000Z',
          size: 100,
          engineVersion: '1.0.0',
        });
        store.put({
          path: 'three.bst',
          data: new Uint8Array(100),
          lastAccessed: '2024-01-01T00:00:03.000Z',
          size: 100,
          engineVersion: '1.0.0',
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });

      db.close();

      // Cache is 300 bytes. Evict to 50 — should remove entries until ≤50
      await resolver.evictToLimit(50);

      const size = await resolver.getCacheSize();
      expect(size).toBeLessThanOrEqual(50);
    });
  });

  describe('LRU ordering', () => {
    it('updates lastAccessed on resolve hit', async () => {
      // Populate entries directly with controlled timestamps
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open('papyr-packages', 1);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains('packages')) {
            req.result.createObjectStore('packages', { keyPath: 'path' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });

      const data = new Uint8Array(100);
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('packages', 'readwrite');
        const store = tx.objectStore('packages');
        // 'first.sty' is older
        store.put({
          path: 'first.sty',
          data,
          lastAccessed: '2024-01-01T00:00:00.000Z',
          size: 100,
          engineVersion: '1.0.0',
        });
        // 'second.cls' is newer
        store.put({
          path: 'second.cls',
          data,
          lastAccessed: '2024-01-01T00:00:05.000Z',
          size: 100,
          engineVersion: '1.0.0',
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });

      db.close();

      // Access 'first.sty' to update its lastAccessed to now (which is > second's)
      globalThis.fetch = mockFetchSuccess(data);
      await resolver.resolve('first.sty');

      // Now evict to 100 — 'second.cls' should be evicted as it's now least recently used
      await resolver.evictToLimit(100);

      expect(await resolver.isCached('first.sty')).toBe(true);
      expect(await resolver.isCached('second.cls')).toBe(false);
    });
  });
});
