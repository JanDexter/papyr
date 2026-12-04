/**
 * Property-Based Tests for VirtualFileSystem
 *
 * Feature: in-browser-latex-compilation
 * Property 1: VFS population preserves all project files and contents
 * Property 2: Dirty buffer override
 * Property 3: Subdirectory path preservation
 */

import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { VirtualFileSystemImpl } from './VirtualFileSystem';

/**
 * Generates a valid file name segment (no path separators).
 */
const fileNameArb = fc
  .array(
    fc.constantFrom(
      ...'abcdefghijklmnopqrstuvwxyz0123456789_-'.split('')
    ),
    { minLength: 1, maxLength: 12 }
  )
  .map((chars) => chars.join(''));

/**
 * Generates a valid file path with optional subdirectories (e.g. "dir/sub/file.tex").
 */
const filePathArb = fc
  .tuple(
    fc.array(fileNameArb, { minLength: 0, maxLength: 2 }),
    fileNameArb,
    fc.constantFrom('.tex', '.bib', '.png', '.sty', '.cls', '.txt')
  )
  .map(([dirs, name, ext]) => [...dirs, `${name}${ext}`].join('/'));

/**
 * Generates non-empty string content for files.
 */
const fileContentArb = fc.string({ minLength: 1, maxLength: 100 });

describe('VirtualFileSystem Property-Based Tests', () => {
  describe('Property 1: VFS population preserves all project files and contents', () => {
    /**
     * **Validates: Requirements 2.1, 2.2**
     *
     * For any set of project files returned by FileBackend.list(), populating the
     * Virtual File System and then reading each file back SHALL return the exact
     * contents provided by FileBackend.read() for that file.
     */

    /** Generates a file map with string contents (simulating text .tex/.bib files). */
    const stringFileMapArb = fc
      .uniqueArray(
        fc.tuple(filePathArb, fileContentArb),
        { minLength: 1, maxLength: 20, comparator: ([a], [b]) => a === b }
      )
      .map((entries) => new Map(entries));

    /** Generates a file map with binary contents (simulating images, fonts, etc.). */
    const binaryFileContentArb = fc
      .array(fc.integer({ min: 0, max: 255 }), { minLength: 0, maxLength: 200 })
      .map((bytes) => new Uint8Array(bytes));

    const binaryFileMapArb = fc
      .uniqueArray(
        fc.tuple(filePathArb, binaryFileContentArb),
        { minLength: 1, maxLength: 20, comparator: ([a], [b]) => a === b }
      )
      .map((entries) => new Map(entries));

    /** Generates a mixed file map (string and Uint8Array contents). */
    const mixedContentArb: fc.Arbitrary<string | Uint8Array> = fc.oneof(
      fileContentArb,
      binaryFileContentArb
    );

    const mixedFileMapArb = fc
      .uniqueArray(
        fc.tuple(filePathArb, mixedContentArb),
        { minLength: 1, maxLength: 20, comparator: ([a], [b]) => a === b }
      )
      .map((entries) => new Map(entries));

    it('should preserve all string file contents after populate (round-trip via TextEncoder/TextDecoder)', async () => {
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();

      await fc.assert(
        fc.asyncProperty(stringFileMapArb, async (files) => {
          const vfs = new VirtualFileSystemImpl();
          vfs.populate(files);

          for (const [path, content] of files) {
            const result = await vfs.readFile(path);
            // String content is encoded via TextEncoder, so decode it back
            const decoded = decoder.decode(result);
            expect(decoded).toBe(content);
            // Also verify the raw bytes match the encoder output
            expect(result).toEqual(encoder.encode(content));
          }
        }),
        { numRuns: 100 }
      );
    });

    it('should preserve all binary file contents after populate (byte-identical)', async () => {
      await fc.assert(
        fc.asyncProperty(binaryFileMapArb, async (files) => {
          const vfs = new VirtualFileSystemImpl();
          vfs.populate(files);

          for (const [path, content] of files) {
            const result = await vfs.readFile(path);
            expect(result).toEqual(content);
            expect(result.length).toBe(content.length);
          }
        }),
        { numRuns: 100 }
      );
    });

    it('should preserve all mixed (string and binary) file contents after populate', async () => {
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();

      await fc.assert(
        fc.asyncProperty(mixedFileMapArb, async (files) => {
          const vfs = new VirtualFileSystemImpl();
          vfs.populate(files);

          for (const [path, content] of files) {
            const result = await vfs.readFile(path);

            if (typeof content === 'string') {
              const decoded = decoder.decode(result);
              expect(decoded).toBe(content);
              expect(result).toEqual(encoder.encode(content));
            } else {
              expect(result).toEqual(content);
              expect(result.length).toBe(content.length);
            }
          }
        }),
        { numRuns: 100 }
      );
    });

    it('should report all populated files as existing', async () => {
      await fc.assert(
        fc.asyncProperty(mixedFileMapArb, async (files) => {
          const vfs = new VirtualFileSystemImpl();
          vfs.populate(files);

          for (const [path] of files) {
            expect(vfs.exists(path)).toBe(true);
          }
        }),
        { numRuns: 100 }
      );
    });
  });

  describe('Property 2: Dirty buffer override', () => {
    /**
     * **Validates: Requirements 2.3**
     *
     * For any project file that has an unsaved editor buffer (dirty), the VFS
     * SHALL contain the dirty buffer content rather than the persisted version;
     * for all other files (clean), the VFS SHALL contain the persisted content.
     */
    it('dirty buffers override persisted versions and clean files remain unchanged', async () => {
      const encoder = new TextEncoder();

      await fc.assert(
        fc.asyncProperty(
          // Generate unique file paths
          fc.uniqueArray(filePathArb, { minLength: 2, maxLength: 15, comparator: (a, b) => a === b })
            .chain((allPaths) => {
              // Generate persisted content for each file
              const persistedArb = fc.tuple(
                ...allPaths.map(() => fileContentArb)
              );
              // Choose a non-empty subset of indices to be dirty
              const dirtyIndicesArb = fc.subarray(
                allPaths.map((_, i) => i),
                { minLength: 1, maxLength: allPaths.length }
              );
              // Generate dirty content for each file position
              const dirtyArb = fc.tuple(
                ...allPaths.map(() => fileContentArb)
              );

              return fc.tuple(
                fc.constant(allPaths),
                persistedArb,
                dirtyIndicesArb,
                dirtyArb
              ).map(([paths, persisted, dirtyIndices, dirty]) => ({
                paths,
                persistedContents: persisted as string[],
                dirtyIndices,
                dirtyContents: dirty as string[],
              }));
            }),
          async ({ paths, persistedContents, dirtyIndices, dirtyContents }) => {
            const vfs = new VirtualFileSystemImpl();

            // Step 1: Populate VFS with all persisted files
            const persistedFiles = new Map<string, string | Uint8Array>();
            for (let i = 0; i < paths.length; i++) {
              persistedFiles.set(paths[i], persistedContents[i]);
            }
            vfs.populate(persistedFiles);

            // Step 2: Populate VFS with dirty buffers (overrides for the dirty subset)
            const dirtyBuffers = new Map<string, string | Uint8Array>();
            const dirtyPathSet = new Set<string>();
            const dirtyContentByPath = new Map<string, string>();
            for (const idx of dirtyIndices) {
              dirtyBuffers.set(paths[idx], dirtyContents[idx]);
              dirtyPathSet.add(paths[idx]);
              dirtyContentByPath.set(paths[idx], dirtyContents[idx]);
            }
            vfs.populate(dirtyBuffers);

            // Step 3: Assert dirty files contain the new (dirty buffer) content
            for (const [path, dirtyContent] of dirtyContentByPath) {
              const expected = encoder.encode(dirtyContent);
              const actual = await vfs.readFile(path);
              expect(actual).toEqual(expected);
            }

            // Step 4: Assert clean (non-dirty) files still contain original persisted content
            for (let i = 0; i < paths.length; i++) {
              if (!dirtyPathSet.has(paths[i])) {
                const expected = encoder.encode(persistedContents[i]);
                const actual = await vfs.readFile(paths[i]);
                expect(actual).toEqual(expected);
              }
            }
          }
        ),
        { numRuns: 100 }
      );
    });
  });

  describe('Property 3: Subdirectory path preservation', () => {
    /**
     * **Validates: Requirements 2.4**
     *
     * For any file path containing subdirectory separators (e.g. `figures/sub/image.png`),
     * the Virtual File System SHALL store and retrieve the file at the correct nested path,
     * maintaining the full directory hierarchy.
     */

    /** Generates random directory segments for nested paths. */
    const dirSegmentArb = fc
      .array(
        fc.constantFrom(...'abcdefghijklmnop'.split('')),
        { minLength: 1, maxLength: 8 }
      )
      .map((chars) => chars.join(''));

    /** Generates nested file paths with at least one directory level. */
    const nestedPathArb = fc
      .tuple(
        fc.array(dirSegmentArb, { minLength: 1, maxLength: 4 }),
        fc
          .array(fc.constantFrom(...'abcdefghijklmnop'.split('')), { minLength: 1, maxLength: 8 })
          .map((chars) => chars.join('')),
        fc.constantFrom('.tex', '.png', '.bib', '.sty', '.cls')
      )
      .map(([dirs, file, ext]) => dirs.join('/') + '/' + file + ext);

    /** Generates binary content as Uint8Array for byte-identity testing. */
    const binaryContentArb = fc
      .array(fc.integer({ min: 0, max: 255 }), { minLength: 1, maxLength: 100 })
      .map((bytes) => new Uint8Array(bytes));

    it('files stored at nested paths can be read back at the same normalized path', async () => {
      const encoder = new TextEncoder();

      await fc.assert(
        fc.asyncProperty(
          nestedPathArb,
          fileContentArb,
          async (nestedPath, content) => {
            const vfs = new VirtualFileSystemImpl();

            const files = new Map<string, string | Uint8Array>();
            files.set(nestedPath, content);
            vfs.populate(files);

            // File should exist at the nested path
            expect(vfs.exists(nestedPath)).toBe(true);

            // Content should be byte-identical to the UTF-8 encoding of what was stored
            const expected = encoder.encode(content);
            const actual = await vfs.readFile(nestedPath);
            expect(actual).toEqual(expected);
          }
        ),
        { numRuns: 100 }
      );
    });

    it('paths with backslashes are normalized to forward slashes', async () => {
      const encoder = new TextEncoder();

      await fc.assert(
        fc.asyncProperty(
          fc
            .tuple(
              fc.array(dirSegmentArb, { minLength: 1, maxLength: 4 }),
              fc
                .array(fc.constantFrom(...'abcdefghijklmnop'.split('')), { minLength: 1, maxLength: 8 })
                .map((chars) => chars.join('')),
              fc.constantFrom('.tex', '.png', '.bib')
            )
            .map(([dirs, file, ext]) => ({
              backslashPath: dirs.join('\\') + '\\' + file + ext,
              forwardSlashPath: dirs.join('/') + '/' + file + ext,
            })),
          fileContentArb,
          async ({ backslashPath, forwardSlashPath }, content) => {
            const vfs = new VirtualFileSystemImpl();

            // Store using backslash-separated path
            const files = new Map<string, string | Uint8Array>();
            files.set(backslashPath, content);
            vfs.populate(files);

            // Should be accessible via the normalized forward-slash path
            expect(vfs.exists(forwardSlashPath)).toBe(true);

            const expected = encoder.encode(content);
            const actual = await vfs.readFile(forwardSlashPath);
            expect(actual).toEqual(expected);
          }
        ),
        { numRuns: 100 }
      );
    });

    it('paths with leading "./" are normalized', async () => {
      const encoder = new TextEncoder();

      await fc.assert(
        fc.asyncProperty(
          nestedPathArb,
          fileContentArb,
          async (nestedPath, content) => {
            const vfs = new VirtualFileSystemImpl();

            // Store using path with leading "./"
            const dotSlashPath = './' + nestedPath;
            const files = new Map<string, string | Uint8Array>();
            files.set(dotSlashPath, content);
            vfs.populate(files);

            // Should be accessible via the normalized path (without leading "./")
            expect(vfs.exists(nestedPath)).toBe(true);

            const expected = encoder.encode(content);
            const actual = await vfs.readFile(nestedPath);
            expect(actual).toEqual(expected);

            // Also accessible using the dot-slash path (normalization applies at read too)
            const actualViaDotSlash = await vfs.readFile(dotSlashPath);
            expect(actualViaDotSlash).toEqual(expected);
          }
        ),
        { numRuns: 100 }
      );
    });

    it('content at nested paths is byte-identical to what was stored', async () => {
      await fc.assert(
        fc.asyncProperty(
          nestedPathArb,
          binaryContentArb,
          async (nestedPath, binaryContent) => {
            const vfs = new VirtualFileSystemImpl();

            // Store binary content directly via populate
            const files = new Map<string, string | Uint8Array>();
            files.set(nestedPath, binaryContent);
            vfs.populate(files);

            // Read back and verify byte-identity
            const actual = await vfs.readFile(nestedPath);
            expect(actual).toEqual(binaryContent);
            expect(actual.length).toBe(binaryContent.length);
          }
        ),
        { numRuns: 100 }
      );
    });
  });
});
