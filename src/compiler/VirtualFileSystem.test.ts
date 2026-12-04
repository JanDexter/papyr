import { describe, it, expect, beforeEach } from 'vitest';
import { VirtualFileSystemImpl } from './VirtualFileSystem';
import type { PackageResolver } from './types';

describe('VirtualFileSystemImpl', () => {
  let vfs: VirtualFileSystemImpl;

  beforeEach(() => {
    vfs = new VirtualFileSystemImpl();
  });

  describe('populate()', () => {
    it('stores string content as UTF-8 encoded Uint8Array', async () => {
      const files = new Map<string, string | Uint8Array>([
        ['main.tex', '\\documentclass{article}'],
      ]);
      vfs.populate(files);

      const expected = new TextEncoder().encode('\\documentclass{article}');
      const result = await vfs.readFile('main.tex');
      expect(result).toEqual(expected);
    });

    it('stores Uint8Array content directly', () => {
      const binary = new Uint8Array([0x89, 0x50, 0x4e, 0x47]); // PNG magic bytes
      const files = new Map<string, string | Uint8Array>([
        ['image.png', binary],
      ]);
      vfs.populate(files);
      expect(vfs.exists('image.png')).toBe(true);
    });

    it('handles multiple files in a single populate call', () => {
      const files = new Map<string, string | Uint8Array>([
        ['main.tex', 'hello'],
        ['refs.bib', 'bibtex'],
        ['figures/chart.png', new Uint8Array([1, 2, 3])],
      ]);
      vfs.populate(files);
      expect(vfs.exists('main.tex')).toBe(true);
      expect(vfs.exists('refs.bib')).toBe(true);
      expect(vfs.exists('figures/chart.png')).toBe(true);
    });

    it('normalizes backslashes in paths', () => {
      const files = new Map<string, string | Uint8Array>([
        ['figures\\sub\\image.png', 'data'],
      ]);
      vfs.populate(files);
      expect(vfs.exists('figures/sub/image.png')).toBe(true);
    });

    it('strips leading ./ from paths', () => {
      const files = new Map<string, string | Uint8Array>([
        ['./main.tex', 'content'],
      ]);
      vfs.populate(files);
      expect(vfs.exists('main.tex')).toBe(true);
    });
  });

  describe('readFile()', () => {
    it('returns the exact bytes for a stored string file', async () => {
      const content = 'Hello, LaTeX!';
      vfs.populate(new Map([['test.tex', content]]));

      const result = await vfs.readFile('test.tex');
      const expected = new TextEncoder().encode(content);
      expect(result).toEqual(expected);
    });

    it('returns the exact bytes for a stored binary file', async () => {
      const binary = new Uint8Array([10, 20, 30, 40, 50]);
      vfs.populate(new Map([['data.bin', binary]]));

      const result = await vfs.readFile('data.bin');
      expect(result).toEqual(binary);
    });

    it('throws Error when file does not exist and no resolver is set', async () => {
      await expect(vfs.readFile('missing.tex')).rejects.toThrow('File not found: missing.tex');
    });

    it('resolves via PackageResolver when file is not local', async () => {
      const packageData = new Uint8Array([99, 100, 101]);
      const mockResolver: PackageResolver = {
        resolve: async () => packageData,
        isCached: async () => false,
        invalidate: async () => {},
        getCacheSize: async () => 0,
        evictToLimit: async () => {},
      };

      vfs.setResolver(mockResolver);
      const result = await vfs.readFile('texmf/geometry.sty');
      expect(result).toEqual(packageData);
    });

    it('caches resolved files for subsequent reads', async () => {
      let callCount = 0;
      const packageData = new Uint8Array([1, 2, 3]);
      const mockResolver: PackageResolver = {
        resolve: async () => { callCount++; return packageData; },
        isCached: async () => false,
        invalidate: async () => {},
        getCacheSize: async () => 0,
        evictToLimit: async () => {},
      };

      vfs.setResolver(mockResolver);
      await vfs.readFile('package.sty');
      await vfs.readFile('package.sty');
      expect(callCount).toBe(1);
    });

    it('normalizes paths before reading', async () => {
      vfs.populate(new Map([['figures/img.png', 'data']]));
      const result = await vfs.readFile('./figures/img.png');
      expect(result).toEqual(new TextEncoder().encode('data'));
    });
  });

  describe('writeFile()', () => {
    it('writes data that can be read back', async () => {
      const data = new Uint8Array([65, 66, 67]);
      vfs.writeFile('output.aux', data);

      expect(vfs.exists('output.aux')).toBe(true);
      const read = await vfs.readFile('output.aux');
      expect(read).toEqual(data);
    });

    it('overwrites existing files', async () => {
      vfs.populate(new Map([['file.tex', 'old']]));
      const newData = new Uint8Array([1, 2, 3]);
      vfs.writeFile('file.tex', newData);

      const result = await vfs.readFile('file.tex');
      expect(result).toEqual(newData);
    });

    it('handles subdirectory paths', async () => {
      const data = new Uint8Array([10, 20]);
      vfs.writeFile('output/sub/file.aux', data);

      expect(vfs.exists('output/sub/file.aux')).toBe(true);
      const result = await vfs.readFile('output/sub/file.aux');
      expect(result).toEqual(data);
    });
  });

  describe('exists()', () => {
    it('returns true for existing files', () => {
      vfs.populate(new Map([['main.tex', 'content']]));
      expect(vfs.exists('main.tex')).toBe(true);
    });

    it('returns false for non-existing files', () => {
      expect(vfs.exists('nonexistent.tex')).toBe(false);
    });

    it('does not trigger package resolution', () => {
      let resolved = false;
      const mockResolver: PackageResolver = {
        resolve: async () => { resolved = true; return new Uint8Array(); },
        isCached: async () => false,
        invalidate: async () => {},
        getCacheSize: async () => 0,
        evictToLimit: async () => {},
      };
      vfs.setResolver(mockResolver);

      expect(vfs.exists('missing.sty')).toBe(false);
      expect(resolved).toBe(false);
    });
  });

  describe('listDir()', () => {
    beforeEach(() => {
      vfs.populate(new Map([
        ['main.tex', 'root file'],
        ['refs.bib', 'bibliography'],
        ['figures/chart.png', 'chart'],
        ['figures/photo.jpg', 'photo'],
        ['figures/sub/deep.png', 'deep'],
        ['output/main.aux', 'aux'],
      ]));
    });

    it('lists files in the root directory', () => {
      const result = vfs.listDir('');
      expect(result.sort()).toEqual(['main.tex', 'refs.bib'].sort());
    });

    it('lists files in a subdirectory', () => {
      const result = vfs.listDir('figures');
      expect(result.sort()).toEqual(['chart.png', 'photo.jpg'].sort());
    });

    it('lists files with trailing slash on directory', () => {
      const result = vfs.listDir('figures/');
      expect(result.sort()).toEqual(['chart.png', 'photo.jpg'].sort());
    });

    it('lists files in nested subdirectory', () => {
      const result = vfs.listDir('figures/sub');
      expect(result).toEqual(['deep.png']);
    });

    it('returns empty array for non-existing directory', () => {
      const result = vfs.listDir('nonexistent');
      expect(result).toEqual([]);
    });
  });

  describe('getAuxFiles()', () => {
    it('returns only auxiliary files', () => {
      vfs.populate(new Map([
        ['main.tex', 'content'],
        ['main.aux', 'aux data'],
        ['main.toc', 'toc data'],
        ['main.lof', 'lof data'],
        ['main.lot', 'lot data'],
        ['refs.bbl', 'bbl data'],
        ['figures/img.png', 'not aux'],
      ]));

      const auxFiles = vfs.getAuxFiles();
      expect(auxFiles.size).toBe(5);
      expect(auxFiles.has('main.aux')).toBe(true);
      expect(auxFiles.has('main.toc')).toBe(true);
      expect(auxFiles.has('main.lof')).toBe(true);
      expect(auxFiles.has('main.lot')).toBe(true);
      expect(auxFiles.has('refs.bbl')).toBe(true);
      expect(auxFiles.has('main.tex')).toBe(false);
      expect(auxFiles.has('figures/img.png')).toBe(false);
    });

    it('returns empty map when no aux files exist', () => {
      vfs.populate(new Map([
        ['main.tex', 'content'],
        ['image.png', 'binary'],
      ]));

      const auxFiles = vfs.getAuxFiles();
      expect(auxFiles.size).toBe(0);
    });

    it('handles aux files in subdirectories', () => {
      vfs.writeFile('subdir/chapter.aux', new Uint8Array([1, 2]));
      const auxFiles = vfs.getAuxFiles();
      expect(auxFiles.has('subdir/chapter.aux')).toBe(true);
    });

    it('is case-insensitive for extensions', () => {
      vfs.writeFile('MAIN.AUX', new Uint8Array([1]));
      vfs.writeFile('file.TOC', new Uint8Array([2]));
      const auxFiles = vfs.getAuxFiles();
      expect(auxFiles.has('MAIN.AUX')).toBe(true);
      expect(auxFiles.has('file.TOC')).toBe(true);
    });
  });

  describe('clear()', () => {
    it('removes all files', () => {
      vfs.populate(new Map([
        ['main.tex', 'content'],
        ['refs.bib', 'bib'],
      ]));
      expect(vfs.exists('main.tex')).toBe(true);

      vfs.clear();
      expect(vfs.exists('main.tex')).toBe(false);
      expect(vfs.exists('refs.bib')).toBe(false);
      expect(vfs.listDir('')).toEqual([]);
    });
  });

  describe('setResolver()', () => {
    it('replaces previously set resolver', async () => {
      const resolver1: PackageResolver = {
        resolve: async () => new Uint8Array([1]),
        isCached: async () => false,
        invalidate: async () => {},
        getCacheSize: async () => 0,
        evictToLimit: async () => {},
      };
      const resolver2: PackageResolver = {
        resolve: async () => new Uint8Array([2]),
        isCached: async () => false,
        invalidate: async () => {},
        getCacheSize: async () => 0,
        evictToLimit: async () => {},
      };

      vfs.setResolver(resolver1);
      vfs.setResolver(resolver2);

      const result = await vfs.readFile('some.sty');
      expect(result).toEqual(new Uint8Array([2]));
    });
  });
});
