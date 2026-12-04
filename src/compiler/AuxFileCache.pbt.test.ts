/**
 * Property-Based Tests for AuxFileCache
 *
 * Feature: in-browser-latex-compilation
 * Property 14: Auxiliary file persistence round-trip
 * Property 17: Auxiliary cache project isolation
 *
 * **Validates: Requirements 8.1, 8.4**
 */

import 'fake-indexeddb/auto';
import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { IndexedDBAuxFileCache } from './AuxFileCache';

/**
 * Helper to compare two Uint8Arrays byte-by-byte.
 * Works around potential structuredClone prototype mismatches in fake-indexeddb.
 */
function assertBytesEqual(actual: Uint8Array, expected: Uint8Array): void {
  expect(actual.length).toBe(expected.length);
  for (let i = 0; i < expected.length; i++) {
    expect(actual[i]).toBe(expected[i]);
  }
}

/**
 * Generates a random project ID (3–12 alphanumeric characters).
 */
const projectIdArb = fc
  .array(
    fc.constantFrom(...'abcdefghijklmnop0123456789'.split('')),
    { minLength: 3, maxLength: 12 }
  )
  .map((chars) => chars.join(''));

/**
 * Generates a realistic aux filename (common LaTeX auxiliary file names).
 */
const auxFilenameArb = fc.constantFrom(
  'main.aux',
  'chapter1.aux',
  'chapter2.aux',
  'main.toc',
  'main.lof',
  'main.lot',
  'refs.bbl',
  'main.bbl',
  'main.blg',
  'appendix.aux'
);

/**
 * Generates random Uint8Array content (1–200 bytes) for aux file data.
 */
const auxContentArb = fc
  .array(fc.integer({ min: 0, max: 255 }), { minLength: 1, maxLength: 200 })
  .map((arr) => new Uint8Array(arr));

/**
 * Generates a random aux file map (Map<string, Uint8Array>) with 1–6 unique filenames.
 */
const auxFileMapArb = fc
  .uniqueArray(
    fc.tuple(auxFilenameArb, auxContentArb),
    { minLength: 1, maxLength: 6, comparator: ([a], [b]) => a === b }
  )
  .map((entries) => new Map(entries));

describe('AuxFileCache Property-Based Tests', () => {
  describe('Property 14: Auxiliary file persistence round-trip', () => {
    /**
     * **Validates: Requirements 8.1**
     *
     * For any project, auxiliary files (.aux, .toc, .lof, .lot, .bbl) produced by
     * compilation SHALL be retrievable from the cache in the subsequent compilation
     * of the same project.
     */

    it('stored aux files are retrievable with identical keys and byte-identical values', async () => {
      let counter = 0;
      await fc.assert(
        fc.asyncProperty(projectIdArb, auxFileMapArb, async (baseProjectId, files) => {
          // Use a unique project ID per iteration to avoid cross-iteration interference
          const projectId = `${baseProjectId}_${counter++}`;
          const cache = new IndexedDBAuxFileCache();

          // Store the aux file map for the project
          await cache.store(projectId, files);

          // Retrieve the cached aux files
          const retrieved = await cache.retrieve(projectId);

          // Retrieved map must not be null
          expect(retrieved).not.toBeNull();

          // Retrieved map must have the same number of entries
          expect(retrieved!.size).toBe(files.size);

          // Every key must be present and every value must be byte-identical
          for (const [filename, content] of files) {
            expect(retrieved!.has(filename)).toBe(true);
            const retrievedContent = retrieved!.get(filename)!;
            assertBytesEqual(retrievedContent, content);
          }
        }),
        { numRuns: 100 }
      );
    }, 60_000);

    it('storing new aux files for the same project overwrites previous entries', async () => {
      let counter = 0;
      await fc.assert(
        fc.asyncProperty(
          projectIdArb,
          auxFileMapArb,
          auxFileMapArb,
          async (baseProjectId, firstFiles, secondFiles) => {
            const projectId = `${baseProjectId}_ow_${counter++}`;
            const cache = new IndexedDBAuxFileCache();

            // Store first set
            await cache.store(projectId, firstFiles);

            // Store second set (should overwrite)
            await cache.store(projectId, secondFiles);

            // Retrieve should return the second set's files
            const retrieved = await cache.retrieve(projectId);
            expect(retrieved).not.toBeNull();

            // All second-set files must be present and byte-identical
            for (const [filename, content] of secondFiles) {
              expect(retrieved!.has(filename)).toBe(true);
              assertBytesEqual(retrieved!.get(filename)!, content);
            }
          }
        ),
        { numRuns: 100 }
      );
    }, 60_000);

    it('retrieve returns null for a project with no stored aux files', async () => {
      let counter = 0;
      await fc.assert(
        fc.asyncProperty(projectIdArb, async (baseProjectId) => {
          const projectId = `${baseProjectId}_null_${counter++}`;
          const cache = new IndexedDBAuxFileCache();

          // Without storing anything, retrieve should return null
          const retrieved = await cache.retrieve(projectId);
          expect(retrieved).toBeNull();
        }),
        { numRuns: 100 }
      );
    }, 60_000);

    it('round-trip preserves empty byte arrays correctly', async () => {
      let counter = 0;
      await fc.assert(
        fc.asyncProperty(projectIdArb, auxFilenameArb, async (baseProjectId, filename) => {
          const projectId = `${baseProjectId}_empty_${counter++}`;
          const cache = new IndexedDBAuxFileCache();

          // Store a map with a single file containing an empty Uint8Array
          const emptyContent = new Uint8Array(0);
          const files = new Map<string, Uint8Array>([[filename, emptyContent]]);

          await cache.store(projectId, files);
          const retrieved = await cache.retrieve(projectId);

          expect(retrieved).not.toBeNull();
          expect(retrieved!.has(filename)).toBe(true);
          expect(retrieved!.get(filename)!.length).toBe(0);
          assertBytesEqual(retrieved!.get(filename)!, emptyContent);
        }),
        { numRuns: 100 }
      );
    }, 60_000);
  });

  describe('Property 17: Auxiliary cache project isolation', () => {
    /**
     * **Validates: Requirements 8.4**
     *
     * For any two distinct projects, auxiliary files cached for one project SHALL
     * never be accessible when compiling the other project. Retrieval for project A
     * returns only project A's files, and retrieval for project B returns only
     * project B's files — no cross-contamination.
     */

    it('two distinct projects with overlapping file names retrieve only their own content', async () => {
      let counter = 0;
      await fc.assert(
        fc.asyncProperty(
          projectIdArb,
          projectIdArb,
          auxFileMapArb,
          auxFileMapArb,
          async (baseA, baseB, filesA, filesB) => {
            // Ensure project IDs are distinct
            fc.pre(baseA !== baseB);

            const projectA = `${baseA}_isoA_${counter}`;
            const projectB = `${baseB}_isoB_${counter}`;
            counter++;

            const cache = new IndexedDBAuxFileCache();

            // Store aux files for both projects
            await cache.store(projectA, filesA);
            await cache.store(projectB, filesB);

            // Retrieve for project A
            const retrievedA = await cache.retrieve(projectA);
            expect(retrievedA).not.toBeNull();
            expect(retrievedA!.size).toBe(filesA.size);

            // Assert A only has A's content (byte-identical)
            for (const [filename, content] of filesA) {
              expect(retrievedA!.has(filename)).toBe(true);
              assertBytesEqual(retrievedA!.get(filename)!, content);
            }

            // Assert A does NOT have any of B's unique keys
            for (const [filename] of filesB) {
              if (!filesA.has(filename)) {
                expect(retrievedA!.has(filename)).toBe(false);
              }
            }

            // Retrieve for project B
            const retrievedB = await cache.retrieve(projectB);
            expect(retrievedB).not.toBeNull();
            expect(retrievedB!.size).toBe(filesB.size);

            // Assert B only has B's content (byte-identical)
            for (const [filename, content] of filesB) {
              expect(retrievedB!.has(filename)).toBe(true);
              assertBytesEqual(retrievedB!.get(filename)!, content);
            }

            // Assert B does NOT have any of A's unique keys
            for (const [filename] of filesA) {
              if (!filesB.has(filename)) {
                expect(retrievedB!.has(filename)).toBe(false);
              }
            }
          }
        ),
        { numRuns: 100 }
      );
    }, 60_000);

    it('projects with identical overlapping file names store different content independently', async () => {
      let counter = 0;
      await fc.assert(
        fc.asyncProperty(
          projectIdArb,
          projectIdArb,
          auxContentArb,
          auxContentArb,
          async (baseA, baseB, contentA, contentB) => {
            // Ensure project IDs are distinct
            fc.pre(baseA !== baseB);

            const projectA = `${baseA}_sharedA_${counter}`;
            const projectB = `${baseB}_sharedB_${counter}`;
            counter++;

            const cache = new IndexedDBAuxFileCache();

            // Use the SAME set of overlapping file names for both projects
            const sharedFilenames = ['main.aux', 'main.toc', 'main.bbl'];
            const filesA = new Map<string, Uint8Array>(
              sharedFilenames.map((name) => [name, contentA])
            );
            const filesB = new Map<string, Uint8Array>(
              sharedFilenames.map((name) => [name, contentB])
            );

            // Store both
            await cache.store(projectA, filesA);
            await cache.store(projectB, filesB);

            // Retrieve project A — content should be A's content, not B's
            const retrievedA = await cache.retrieve(projectA);
            expect(retrievedA).not.toBeNull();
            expect(retrievedA!.size).toBe(sharedFilenames.length);
            for (const name of sharedFilenames) {
              assertBytesEqual(retrievedA!.get(name)!, contentA);
            }

            // Retrieve project B — content should be B's content, not A's
            const retrievedB = await cache.retrieve(projectB);
            expect(retrievedB).not.toBeNull();
            expect(retrievedB!.size).toBe(sharedFilenames.length);
            for (const name of sharedFilenames) {
              assertBytesEqual(retrievedB!.get(name)!, contentB);
            }
          }
        ),
        { numRuns: 100 }
      );
    }, 60_000);

    it('discarding one project does not affect the other project\'s cached files', async () => {
      let counter = 0;
      await fc.assert(
        fc.asyncProperty(
          projectIdArb,
          projectIdArb,
          auxFileMapArb,
          auxFileMapArb,
          async (baseA, baseB, filesA, filesB) => {
            // Ensure project IDs are distinct
            fc.pre(baseA !== baseB);

            const projectA = `${baseA}_discA_${counter}`;
            const projectB = `${baseB}_discB_${counter}`;
            counter++;

            const cache = new IndexedDBAuxFileCache();

            // Store both projects
            await cache.store(projectA, filesA);
            await cache.store(projectB, filesB);

            // Discard project A
            await cache.discard(projectA);

            // Project A should be gone
            const retrievedA = await cache.retrieve(projectA);
            expect(retrievedA).toBeNull();

            // Project B should still be intact
            const retrievedB = await cache.retrieve(projectB);
            expect(retrievedB).not.toBeNull();
            expect(retrievedB!.size).toBe(filesB.size);
            for (const [filename, content] of filesB) {
              expect(retrievedB!.has(filename)).toBe(true);
              assertBytesEqual(retrievedB!.get(filename)!, content);
            }
          }
        ),
        { numRuns: 100 }
      );
    }, 60_000);
  });
});
