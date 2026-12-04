/**
 * Property-Based Tests for PackageResolver
 *
 * Feature: in-browser-latex-compilation
 * Property 5: Package resolution caching round-trip
 * Property 6: Supported package file extensions
 * Property 19: Package cache size enforcement with LRU eviction
 */

import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fc from 'fast-check';
import { PackageResolverImpl } from './PackageResolver';

/**
 * Helper to compare two Uint8Arrays byte-by-byte.
 * Works around structuredClone prototype mismatches in fake-indexeddb where
 * toEqual fails on visually identical Uint8Arrays.
 */
function assertBytesEqual(actual: Uint8Array, expected: Uint8Array): void {
  expect(actual.length).toBe(expected.length);
  for (let i = 0; i < expected.length; i++) {
    expect(actual[i]).toBe(expected[i]);
  }
}

/**
 * Generates a supported file extension for LaTeX packages.
 */
const supportedExtArb = fc.constantFrom('.sty', '.cls', '.bst', '.fd', '.def', '.tfm');

/**
 * Generates an unsupported file extension.
 */
const unsupportedExtArb = fc.constantFrom(
  '.txt', '.png', '.pdf', '.jpg', '.doc', '.zip', '.exe', '.html', '.css', '.js',
);

/**
 * Generates a valid file name segment (alphanumeric with allowed chars).
 */
const fileNameSegmentArb = fc
  .array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789'.split('')), {
    minLength: 1,
    maxLength: 10,
  })
  .map((chars) => chars.join(''));

/**
 * Generates a file path base with optional directory segments.
 */
const filePathBaseArb = fc
  .tuple(
    fc.array(fileNameSegmentArb, { minLength: 0, maxLength: 2 }),
    fileNameSegmentArb,
  )
  .map(([dirs, name]) => [...dirs, name].join('/'));

/**
 * Generates a valid package file path with a supported extension.
 */
const packagePathWithSupportedExtArb = fc
  .tuple(filePathBaseArb, supportedExtArb)
  .map(([base, ext]) => `${base}${ext}`);

/**
 * Generates a file path with an unsupported extension.
 */
const packagePathWithUnsupportedExtArb = fc
  .tuple(filePathBaseArb, unsupportedExtArb)
  .map(([base, ext]) => `${base}${ext}`);

/**
 * Generates a simple package path (name + supported ext, no directories).
 */
const simplePackagePathArb = fc
  .tuple(fileNameSegmentArb, supportedExtArb)
  .map(([name, ext]) => name + ext);

/**
 * Generates random binary content for a package file.
 */
const packageContentArb = fc
  .array(fc.integer({ min: 0, max: 255 }), { minLength: 1, maxLength: 100 })
  .map((arr) => new Uint8Array(arr));

/**
 * Helper to create a mock fetch that returns given content.
 */
function createMockFetch(content: Uint8Array) {
  return vi.fn(async () => {
    const copy = new Uint8Array(content.length);
    copy.set(content);
    return {
      ok: true,
      arrayBuffer: () => Promise.resolve(copy.buffer),
    };
  }) as unknown as typeof globalThis.fetch;
}

describe('PackageResolver Property-Based Tests', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe('Property 5: Package resolution caching round-trip', () => {
    /**
     * **Validates: Requirements 3.1, 3.2**
     *
     * For any package file path resolved from the Package Registry, resolving the
     * same path a second time SHALL return identical bytes without issuing a network
     * request (served from persistent cache).
     */

    it('resolving the same path twice returns identical bytes and only fetches once', async () => {
      await fc.assert(
        fc.asyncProperty(simplePackagePathArb, packageContentArb, async (path, content) => {
          indexedDB = new IDBFactory();

          let fetchCallCount = 0;
          globalThis.fetch = vi.fn(async () => {
            fetchCallCount++;
            const copy = new Uint8Array(content.length);
            copy.set(content);
            return {
              ok: true,
              arrayBuffer: () => Promise.resolve(copy.buffer),
            };
          }) as unknown as typeof globalThis.fetch;

          const resolver = new PackageResolverImpl(
            { cdnBaseUrl: 'https://texlive.net/', fetchTimeout: 5000, maxCacheSize: 500 * 1024 * 1024 },
          );

          const firstResult = await resolver.resolve(path);
          const secondResult = await resolver.resolve(path);

          assertBytesEqual(firstResult, content);
          assertBytesEqual(secondResult, content);
          expect(fetchCallCount).toBe(1);
        }),
        { numRuns: 100 },
      );
    }, 60_000);

    it('cached content survives across resolver instances (persistent IndexedDB cache)', async () => {
      await fc.assert(
        fc.asyncProperty(simplePackagePathArb, packageContentArb, async (path, content) => {
          indexedDB = new IDBFactory();

          let fetchCallCount = 0;
          globalThis.fetch = vi.fn(async () => {
            fetchCallCount++;
            const copy = new Uint8Array(content.length);
            copy.set(content);
            return {
              ok: true,
              arrayBuffer: () => Promise.resolve(copy.buffer),
            };
          }) as unknown as typeof globalThis.fetch;

          const config = { cdnBaseUrl: 'https://texlive.net/', fetchTimeout: 5000, maxCacheSize: 500 * 1024 * 1024 };

          const resolver1 = new PackageResolverImpl(config);
          const firstResult = await resolver1.resolve(path);

          const resolver2 = new PackageResolverImpl(config);
          const secondResult = await resolver2.resolve(path);

          assertBytesEqual(firstResult, content);
          assertBytesEqual(secondResult, content);
          expect(fetchCallCount).toBe(1);
        }),
        { numRuns: 100 },
      );
    }, 60_000);
  });

  describe('Property 6: Supported package file extensions', () => {
    /**
     * **Validates: Requirements 3.4**
     *
     * For any file path with extension .sty, .cls, .bst, .fd, .def, or .tfm,
     * the Package Resolver SHALL accept and attempt resolution without rejecting
     * based on extension.
     */

    it('supported extensions should resolve successfully without extension-based rejection', async () => {
      await fc.assert(
        fc.asyncProperty(
          packagePathWithSupportedExtArb,
          packageContentArb,
          async (path, content) => {
            indexedDB = new IDBFactory();

            const resolver = new PackageResolverImpl(
              { cdnBaseUrl: 'https://cdn.example.com/', fetchTimeout: 10_000, maxCacheSize: 500 * 1024 * 1024 },
              '1.0.0',
            );

            globalThis.fetch = createMockFetch(content);

            const result = await resolver.resolve(path);
            assertBytesEqual(result, content);
          },
        ),
        { numRuns: 100 },
      );
    }, 60_000);

    it('unsupported extensions should be rejected with an extension error', async () => {
      await fc.assert(
        fc.asyncProperty(packagePathWithUnsupportedExtArb, async (path) => {
          const resolver = new PackageResolverImpl(
            { cdnBaseUrl: 'https://cdn.example.com/', fetchTimeout: 10_000, maxCacheSize: 500 * 1024 * 1024 },
            '1.0.0',
          );

          const mockFn = vi.fn().mockRejectedValue(new Error('Should not be called'));
          globalThis.fetch = mockFn as unknown as typeof globalThis.fetch;

          await expect(resolver.resolve(path)).rejects.toThrow('Unsupported');
          expect(mockFn).not.toHaveBeenCalled();
        }),
        { numRuns: 100 },
      );
    }, 60_000);
  });

  describe('Property 19: Package cache size enforcement with LRU eviction', () => {
    /**
     * **Validates: Requirements 10.3**
     *
     * For any state of the package cache, the total size of cached entries SHALL not
     * exceed the configured maximum, and when eviction is needed, the least-recently-used
     * entries SHALL be removed first.
     */

    const DB_NAME = 'papyr-packages';
    const STORE_NAME = 'packages';

    function openTestDb(): Promise<IDBDatabase> {
      return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1);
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

    async function clearAndPopulate(
      entries: Array<{ path: string; size: number; lastAccessed: string }>
    ): Promise<void> {
      const db = await openTestDb();
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.clear();
      for (const entry of entries) {
        store.put({
          path: entry.path,
          data: new Uint8Array(entry.size),
          lastAccessed: entry.lastAccessed,
          size: entry.size,
          engineVersion: '1.0.0',
        });
      }
      return new Promise((resolve, reject) => {
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      });
    }

    async function getRemaining(): Promise<
      Array<{ path: string; size: number; lastAccessed: string }>
    > {
      const db = await openTestDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const request = store.getAll();
        request.onsuccess = () => {
          db.close();
          resolve(
            (request.result as Array<{ path: string; size: number; lastAccessed: string }>).map((e) => ({
              path: e.path, size: e.size, lastAccessed: e.lastAccessed,
            }))
          );
        };
        request.onerror = () => { db.close(); reject(request.error); };
      });
    }

    const packageNameArb = fc
      .array(fc.constantFrom(...'abcdefghijklmnop'.split('')), { minLength: 1, maxLength: 8 })
      .map((chars) => chars.join('') + '.sty');

    const timestampArb = fc
      .integer({ min: new Date('2024-01-01T00:00:00Z').getTime(), max: new Date('2024-12-31T23:59:59Z').getTime() })
      .map((ms) => new Date(ms).toISOString());

    const cacheEntryArb = fc.record({
      name: packageNameArb,
      size: fc.integer({ min: 10, max: 200 }),
      lastAccessed: timestampArb,
    });

    const uniqueEntriesArb = fc
      .array(cacheEntryArb, { minLength: 3, maxLength: 20 })
      .map((entries) => {
        const seen = new Set<string>();
        return entries.filter((e) => {
          if (seen.has(e.name)) return false;
          seen.add(e.name);
          return true;
        });
      })
      .filter((entries) => entries.length >= 3);

    it('total cache size never exceeds maxBytes after eviction', async () => {
      await fc.assert(
        fc.asyncProperty(
          uniqueEntriesArb,
          fc.integer({ min: 50, max: 500 }),
          async (entries, maxBytes) => {
            // Use a fresh IDBFactory per iteration for isolation
            indexedDB = new IDBFactory();

            const populateData = entries.map((e) => ({
              path: e.name, size: e.size, lastAccessed: e.lastAccessed,
            }));
            await clearAndPopulate(populateData);

            const resolver = new PackageResolverImpl({ maxCacheSize: maxBytes }, '1.0.0');
            await resolver.evictToLimit(maxBytes);

            const cacheSize = await resolver.getCacheSize();
            expect(cacheSize).toBeLessThanOrEqual(maxBytes);
          }
        ),
        { numRuns: 100 }
      );
    }, 60_000);

    it('LRU entries are evicted first - remaining entries have newest lastAccessed timestamps', async () => {
      await fc.assert(
        fc.asyncProperty(
          uniqueEntriesArb,
          fc.integer({ min: 50, max: 500 }),
          async (entries, maxBytes) => {
            indexedDB = new IDBFactory();

            const totalSize = entries.reduce((sum, e) => sum + e.size, 0);
            fc.pre(totalSize > maxBytes);

            const populateData = entries.map((e) => ({
              path: e.name, size: e.size, lastAccessed: e.lastAccessed,
            }));
            await clearAndPopulate(populateData);

            const resolver = new PackageResolverImpl({ maxCacheSize: maxBytes }, '1.0.0');
            await resolver.evictToLimit(maxBytes);

            const remaining = await getRemaining();
            const remainingPaths = new Set(remaining.map((r) => r.path));
            const evictedEntries = populateData.filter((e) => !remainingPaths.has(e.path));

            // Verify LRU: every retained entry's lastAccessed >= every evicted entry's lastAccessed
            for (const retained of remaining) {
              for (const evicted of evictedEntries) {
                expect(retained.lastAccessed >= evicted.lastAccessed).toBe(true);
              }
            }
          }
        ),
        { numRuns: 100 }
      );
    }, 60_000);
  });
});
