import { describe, it, expect, vi, afterEach } from 'vitest';
import { webApi, StorageFullError } from '../../api/web';

/**
 * Notes, citations and settings still live in localStorage. A full quota
 * made `setItem` throw a bare DOMException out of whichever save happened to
 * hit it (#101). It now fails with a clear, named error and leaves what was
 * stored before untouched. LaTeX project files moved to IndexedDB (#109);
 * their quota handling is tested in texFileStore.test.ts.
 */
describe('web storage when the quota is full (#101)', () => {
  afterEach(() => vi.restoreAllMocks());

  const note = (content: string) => ({
    highlightId: 'h', docId: 'd', content, aiGenerated: false, sourceText: '',
  });

  it('updateNote rejects with a clear StorageFullError and keeps the old copy', async () => {
    const created = await webApi.createNote(note('old'));
    const real = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (k === 'papyr:notes') throw new DOMException('quota', 'QuotaExceededError');
      return real.call(this, k, v);
    });
    const err = await webApi.updateNote(created.id, 'new').catch(e => e);
    expect(err).toBeInstanceOf(StorageFullError);
    expect(err.message).toMatch(/storage for Papyr is full/i);
    vi.restoreAllMocks();
    expect((await webApi.listNotes()).find(n => n.id === created.id)?.content).toBe('old');
  });

  it('other saves still work after one hit the quota', async () => {
    const real = Storage.prototype.setItem;
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    await expect(webApi.createNote(note('big'))).rejects.toBeInstanceOf(StorageFullError);
    spy.mockImplementation(function (this: Storage, k: string, v: string) { return real.call(this, k, v); });
    const small = await webApi.createNote(note('small'));
    expect((await webApi.listNotes()).some(n => n.id === small.id)).toBe(true);
  });
});
