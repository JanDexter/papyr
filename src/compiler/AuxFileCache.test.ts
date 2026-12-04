/**
 * Unit tests for IndexedDBAuxFileCache.
 *
 * Uses fake-indexeddb to provide a working IndexedDB implementation in the
 * jsdom test environment.
 */

import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';
import { IndexedDBAuxFileCache } from './AuxFileCache';

function toBytes(str: string): Uint8Array {
  return new TextEncoder().encode(str);
}

describe('IndexedDBAuxFileCache', () => {
  let cache: IndexedDBAuxFileCache;

  beforeEach(() => {
    // Create a fresh instance for each test (uses fresh DB connection)
    cache = new IndexedDBAuxFileCache();
  });

  describe('store() and retrieve()', () => {
    it('stores and retrieves auxiliary files for a project', async () => {
      const files = new Map<string, Uint8Array>([
        ['main.aux', toBytes('\\relax\n\\citation{foo}')],
        ['main.toc', toBytes('\\contentsline {section}{Intro}{1}')],
      ]);

      await cache.store('project-1', files);
      const result = await cache.retrieve('project-1');

      expect(result).not.toBeNull();
      expect(result!.size).toBe(2);
      expect(result!.get('main.aux')).toEqual(files.get('main.aux'));
      expect(result!.get('main.toc')).toEqual(files.get('main.toc'));
    });

    it('returns null when no files are stored for a project', async () => {
      const result = await cache.retrieve('nonexistent-project');
      expect(result).toBeNull();
    });

    it('overwrites existing entries on subsequent store calls', async () => {
      const files1 = new Map([['main.aux', toBytes('version 1')]]);
      const files2 = new Map([['main.aux', toBytes('version 2')]]);

      await cache.store('project-1', files1);
      await cache.store('project-1', files2);

      const result = await cache.retrieve('project-1');
      expect(result!.get('main.aux')).toEqual(toBytes('version 2'));
    });
  });

  describe('project isolation', () => {
    it('retrieve only returns files for the requested project', async () => {
      const filesA = new Map([['main.aux', toBytes('project A aux')]]);
      const filesB = new Map([['main.aux', toBytes('project B aux')]]);

      await cache.store('project-a', filesA);
      await cache.store('project-b', filesB);

      const resultA = await cache.retrieve('project-a');
      const resultB = await cache.retrieve('project-b');

      expect(resultA!.get('main.aux')).toEqual(toBytes('project A aux'));
      expect(resultB!.get('main.aux')).toEqual(toBytes('project B aux'));
    });

    it('does not leak files between projects with similar IDs', async () => {
      const files1 = new Map([['main.aux', toBytes('data for proj')]]);
      const files2 = new Map([['main.aux', toBytes('data for proj-extra')]]);

      await cache.store('proj', files1);
      await cache.store('proj-extra', files2);

      const result = await cache.retrieve('proj');
      expect(result!.size).toBe(1);
      expect(result!.get('main.aux')).toEqual(toBytes('data for proj'));
    });
  });

  describe('discard()', () => {
    it('removes all entries for a project', async () => {
      const files = new Map([
        ['main.aux', toBytes('aux content')],
        ['main.toc', toBytes('toc content')],
      ]);

      await cache.store('project-1', files);
      await cache.discard('project-1');

      const result = await cache.retrieve('project-1');
      expect(result).toBeNull();
    });

    it('does not affect other projects', async () => {
      await cache.store('project-a', new Map([['main.aux', toBytes('A')]]));
      await cache.store('project-b', new Map([['main.aux', toBytes('B')]]));

      await cache.discard('project-a');

      const resultA = await cache.retrieve('project-a');
      const resultB = await cache.retrieve('project-b');

      expect(resultA).toBeNull();
      expect(resultB).not.toBeNull();
      expect(resultB!.get('main.aux')).toEqual(toBytes('B'));
    });
  });

  describe('getAuxHash()', () => {
    it('returns content hash for main.aux when stored', async () => {
      const files = new Map([['main.aux', toBytes('\\relax')]]);
      await cache.store('project-1', files);

      const hash = await cache.getAuxHash('project-1');
      expect(hash).not.toBeNull();
      expect(typeof hash).toBe('string');
      expect(hash!.length).toBeGreaterThan(0);
    });

    it('returns null when no aux file is stored', async () => {
      const files = new Map([['main.toc', toBytes('toc content')]]);
      await cache.store('project-no-aux', files);

      const hash = await cache.getAuxHash('project-no-aux');
      expect(hash).toBeNull();
    });

    it('returns null for nonexistent project', async () => {
      const hash = await cache.getAuxHash('nonexistent');
      expect(hash).toBeNull();
    });

    it('returns different hashes for different aux content', async () => {
      await cache.store('proj-1', new Map([['main.aux', toBytes('content A')]]));
      await cache.store('proj-2', new Map([['main.aux', toBytes('content B')]]));

      const hash1 = await cache.getAuxHash('proj-1');
      const hash2 = await cache.getAuxHash('proj-2');

      expect(hash1).not.toBeNull();
      expect(hash2).not.toBeNull();
      expect(hash1).not.toBe(hash2);
    });

    it('falls back to first .aux file when main.aux is absent', async () => {
      const files = new Map([['chapter1.aux', toBytes('chapter aux')]]);
      await cache.store('project-1', files);

      const hash = await cache.getAuxHash('project-1');
      expect(hash).not.toBeNull();
      expect(typeof hash).toBe('string');
    });

    it('returns same hash for identical content', async () => {
      const content = toBytes('identical content');
      await cache.store('proj-a', new Map([['main.aux', content]]));
      await cache.store('proj-b', new Map([['main.aux', content]]));

      const hashA = await cache.getAuxHash('proj-a');
      const hashB = await cache.getAuxHash('proj-b');

      expect(hashA).toBe(hashB);
    });
  });
});
