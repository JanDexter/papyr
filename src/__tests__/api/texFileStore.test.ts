import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { webApi, StorageFullError } from '../../api/web';
import {
  ensureTexFilesMigrated, migrateTexFilesFromLocalStorage, resetTexFileStoreForTests,
  putTexFile, isTexFileBinary,
} from '../../lib/texFileStore';

/**
 * The web build kept every LaTeX project as one localStorage entry, rewritten
 * whole on each save, inside a quota of about 5 MB per origin. A joined
 * secure-link project of any real size did not fit (#109). Files now live in
 * IndexedDB, one record per (project, file name).
 */

beforeEach(() => {
  resetTexFileStoreForTests();
  // A fresh database per test, so no state leaks between them.
  (globalThis as { indexedDB: IDBFactory }).indexedDB = new IDBFactory();
  localStorage.clear();
});

afterEach(() => vi.restoreAllMocks());

describe('per-file IndexedDB storage (#109)', () => {
  it('saves, lists, reads and deletes single files', async () => {
    await webApi.saveTexFile('p1', 'main.tex', 'hello');
    await webApi.saveTexFile('p1', 'chap/intro.tex', 'intro');
    await webApi.saveTexFile('p2', 'main.tex', 'other project');

    expect((await webApi.listTexFiles('p1')).sort()).toEqual(['chap/intro.tex', 'main.tex']);
    expect(await webApi.readTexFile('p1', 'main.tex')).toBe('hello');
    expect(await webApi.readTexFile('p1', 'missing.tex')).toBe('');

    await webApi.deleteTexFile('p1', 'main.tex');
    expect(await webApi.listTexFiles('p1')).toEqual(['chap/intro.tex']);
    expect(await webApi.listTexFiles('p2')).toEqual(['main.tex']);
  });

  it('does not keep project files in localStorage any more', async () => {
    const project = await webApi.createTexProject('Thesis');
    await webApi.saveTexFile(project.id, 'main.tex', 'x');
    expect(Object.keys(localStorage).filter(k => k.startsWith('papyr:texFiles:'))).toEqual([]);
    expect((await webApi.listTexFiles(project.id)).sort()).toEqual(['main.tex', 'references.bib']);
  });

  it('a save writes only the file it saves, not the whole project', async () => {
    for (let i = 0; i < 20; i++) await webApi.saveTexFile('p1', `f${i}.tex`, 'x'.repeat(1000));
    const put = vi.spyOn(IDBObjectStore.prototype, 'put');
    await webApi.saveTexFile('p1', 'f3.tex', 'changed');
    expect(put).toHaveBeenCalledTimes(1);
    expect(await webApi.readTexFile('p1', 'f3.tex')).toBe('changed');
  });

  it('keeps file names that look like object keys apart', async () => {
    await webApi.saveTexFile('p1', 'constructor', 'a');
    await webApi.saveTexFile('p1', 'toString', 'b');
    expect(await webApi.readTexFile('p1', 'constructor')).toBe('a');
    expect((await webApi.listTexFiles('p1')).sort()).toEqual(['constructor', 'toString']);
  });

  it('distinguishes an empty export entry from one deleted after listing', async () => {
    await webApi.saveTexFile('p1', 'empty.tex', '');
    expect(await webApi.readTexBinaryFile('p1', 'empty.tex', true)).toHaveLength(0);
    await webApi.deleteTexFile('p1', 'empty.tex');
    await expect(webApi.readTexBinaryFile('p1', 'empty.tex', true)).rejects.toThrow('empty.tex');
  });

  it('createTexFile adds an empty file without touching the others', async () => {
    await webApi.saveTexFile('p1', 'main.tex', 'keep');
    await webApi.createTexFile('p1', 'new.tex');
    expect(await webApi.readTexFile('p1', 'new.tex')).toBe('');
    expect(await webApi.readTexFile('p1', 'main.tex')).toBe('keep');
  });

  it('stores and reads binary assets separately from text files and cleans up on deleteTexProject', async () => {
    const project = await webApi.createTexProject('Paper');
    const figBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 10, 20, 30]);
    await webApi.saveTexBinaryFile(project.id, 'figures/fig1.png', figBytes);

    expect(await webApi.listTexFiles(project.id)).toContain('figures/fig1.png');
    expect(await isTexFileBinary(project.id, 'figures/fig1.png')).toBe(true);
    expect(await isTexFileBinary(project.id, 'main.tex')).toBe(false);
    expect(Array.from(await webApi.readTexBinaryFile(project.id, 'figures/fig1.png'))).toEqual(Array.from(figBytes));

    const renamed = await webApi.renameTexProject(project.id, 'Thesis Draft');
    expect(renamed.name).toBe('Thesis Draft');

    await webApi.deleteTexProject(project.id);
    expect((await webApi.listTexProjects()).some(p => p.id === project.id)).toBe(false);
    expect(await webApi.listTexFiles(project.id)).toEqual([]);
  });
});

describe('quota errors from IndexedDB (#109)', () => {
  it('a full quota on put becomes StorageFullError and keeps the old copy', async () => {
    await webApi.saveTexFile('p1', 'main.tex', 'old');
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    const err = await webApi.saveTexFile('p1', 'main.tex', 'new').catch(e => e);
    expect(err).toBeInstanceOf(StorageFullError);
    expect(err.message).toMatch(/storage for Papyr is full/i);
    vi.restoreAllMocks();
    expect(await webApi.readTexFile('p1', 'main.tex')).toBe('old');
  });

  it('a transaction aborted for quota becomes StorageFullError', async () => {
    await webApi.saveTexFile('p1', 'main.tex', 'old');
    // Browsers report a full quota on the transaction, after put() returned.
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore) {
      const tx = this.transaction;
      Object.defineProperty(tx, 'error', {
        value: new DOMException('quota', 'QuotaExceededError'), writable: true, configurable: true,
      });
      tx.abort();
      return {} as IDBRequest;
    });
    await expect(webApi.saveTexFile('p1', 'main.tex', 'new')).rejects.toBeInstanceOf(StorageFullError);
    vi.restoreAllMocks();
    expect(await webApi.readTexFile('p1', 'main.tex')).toBe('old');
  });
});

describe('one-time migration from localStorage (#109)', () => {
  const seed = (projectId: string, files: unknown) =>
    localStorage.setItem(`papyr:texFiles:${projectId}`, typeof files === 'string' ? files : JSON.stringify(files));

  it('moves every project into IndexedDB and then removes the old keys', async () => {
    seed('a', { 'main.tex': 'A main', 'refs.bib': '@a{}' });
    seed('b', { 'main.tex': 'B main' });
    localStorage.setItem('papyr:notes', '[]');

    expect((await webApi.listTexFiles('a')).sort()).toEqual(['main.tex', 'refs.bib']);
    expect(await webApi.readTexFile('a', 'refs.bib')).toBe('@a{}');
    expect(await webApi.readTexFile('b', 'main.tex')).toBe('B main');
    expect(localStorage.getItem('papyr:texFiles:a')).toBeNull();
    expect(localStorage.getItem('papyr:texFiles:b')).toBeNull();
    expect(localStorage.getItem('papyr:notes')).toBe('[]');
  });

  it('runs on first load, through listTexProjects', async () => {
    seed('a', { 'main.tex': 'A' });
    await webApi.listTexProjects();
    expect(localStorage.getItem('papyr:texFiles:a')).toBeNull();
  });

  it('runs once per load and is safe to run again', async () => {
    seed('a', { 'main.tex': 'A' });
    await Promise.all([ensureTexFilesMigrated(), ensureTexFilesMigrated()]);
    await migrateTexFilesFromLocalStorage();
    expect(await webApi.listTexFiles('a')).toEqual(['main.tex']);
    expect(await webApi.readTexFile('a', 'main.tex')).toBe('A');
  });

  it('keeps corrupt JSON in localStorage rather than losing it, and moves the rest', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    seed('bad', '{"main.tex": "unterminated');
    seed('wrongShape', [1, 2, 3]);
    seed('good', { 'main.tex': 'G' });

    expect(await webApi.readTexFile('good', 'main.tex')).toBe('G');
    expect(localStorage.getItem('papyr:texFiles:bad')).toBe('{"main.tex": "unterminated');
    expect(localStorage.getItem('papyr:texFiles:wrongShape')).toBe('[1,2,3]');
    expect(localStorage.getItem('papyr:texFiles:good')).toBeNull();
    expect(warn).toHaveBeenCalled();
  });

  it('an IndexedDB failure leaves the localStorage copy intact for the next load', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    seed('a', { 'main.tex': 'A' });
    const add = vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    await ensureTexFilesMigrated();
    expect(localStorage.getItem('papyr:texFiles:a')).toBe('{"main.tex":"A"}');

    add.mockRestore();
    resetTexFileStoreForTests(); // the next page load
    expect(await webApi.readTexFile('a', 'main.tex')).toBe('A');
    expect(localStorage.getItem('papyr:texFiles:a')).toBeNull();
  });

  it('interrupted after the copy but before the cleanup: the newer IndexedDB copy wins', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    seed('a', { 'main.tex': 'old', 'refs.bib': 'bib' });
    const remove = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('tab closed');
    });
    await ensureTexFilesMigrated();
    remove.mockRestore();
    expect(localStorage.getItem('papyr:texFiles:a')).not.toBeNull();

    // The user edits after that load. Then the page reloads and the
    // migration sees the old key again: it must not undo the edit.
    await putTexFile('a', 'main.tex', 'edited');
    resetTexFileStoreForTests();
    expect(await webApi.readTexFile('a', 'main.tex')).toBe('edited');
    expect(await webApi.readTexFile('a', 'refs.bib')).toBe('bib');
    expect(localStorage.getItem('papyr:texFiles:a')).toBeNull();
  });
});

describe('a project whose migration has not succeeded yet (#109)', () => {
  const KEY = 'papyr:texFiles:a';
  const LEGACY = JSON.stringify({ 'main.tex': 'legacy main', 'refs.bib': 'legacy bib' });

  /** Makes this load's migration fail, as a full IndexedDB would. */
  async function failMigration() {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    localStorage.setItem(KEY, LEGACY);
    const add = vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    await ensureTexFilesMigrated();
    add.mockRestore();
    expect(localStorage.getItem(KEY)).toBe(LEGACY);
  }

  it('still lists and reads its files from the legacy copy, not as empty', async () => {
    await failMigration();
    expect((await webApi.listTexFiles('a')).sort()).toEqual(['main.tex', 'refs.bib']);
    expect(await webApi.readTexFile('a', 'main.tex')).toBe('legacy main');
  });

  it('writes go to IndexedDB only, win over the legacy copy, and the next migration merges', async () => {
    await failMigration();
    await webApi.saveTexFile('a', 'main.tex', 'edited');
    await webApi.createTexFile('a', 'new.tex');
    expect(localStorage.getItem(KEY)).toBe(LEGACY); // never modified
    expect(await webApi.readTexFile('a', 'main.tex')).toBe('edited');
    expect((await webApi.listTexFiles('a')).sort()).toEqual(['main.tex', 'new.tex', 'refs.bib']);

    resetTexFileStoreForTests(); // next load, migration succeeds
    expect(await webApi.readTexFile('a', 'main.tex')).toBe('edited');
    expect(await webApi.readTexFile('a', 'refs.bib')).toBe('legacy bib');
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('a deleted legacy-only file stays deleted, now and after the migration', async () => {
    await failMigration();
    await webApi.deleteTexFile('a', 'refs.bib');
    expect(await webApi.listTexFiles('a')).toEqual(['main.tex']);
    expect(await webApi.readTexFile('a', 'refs.bib')).toBe('');
    expect(localStorage.getItem(KEY)).toBe(LEGACY);

    resetTexFileStoreForTests();
    expect(await webApi.listTexFiles('a')).toEqual(['main.tex']);
    expect(localStorage.getItem(KEY)).toBeNull();
    // Re-creating the name later works normally.
    await webApi.saveTexFile('a', 'refs.bib', 'again');
    expect((await webApi.listTexFiles('a')).sort()).toEqual(['main.tex', 'refs.bib']);
  });

  it('when storage stays full, a save says so with StorageFullError while reads keep working', async () => {
    await failMigration();
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    await expect(webApi.saveTexFile('a', 'main.tex', 'x')).rejects.toBeInstanceOf(StorageFullError);
    expect(await webApi.readTexFile('a', 'main.tex')).toBe('legacy main');
  });

  it('falls back to the legacy copy when IndexedDB cannot be opened at all', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    localStorage.setItem(KEY, LEGACY);
    vi.spyOn(indexedDB, 'open').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    expect((await webApi.listTexFiles('a')).sort()).toEqual(['main.tex', 'refs.bib']);
    expect(await webApi.readTexFile('a', 'refs.bib')).toBe('legacy bib');
    await expect(webApi.saveTexFile('a', 'main.tex', 'x')).rejects.toThrow();
    expect(localStorage.getItem(KEY)).toBe(LEGACY);
  });
});
