import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  putPdfBlob,
  getPdfBlob,
  deletePdfBlob,
  bytesToBase64,
  base64ToBytes,
  sha256Hex,
  resetBlobStoreForTests,
} from '../../lib/localBlobStore';
import { idbPut } from '../../lib/idb';

describe('localBlobStore (OPFS + binary IndexedDB, #3)', () => {
  beforeEach(() => {
    resetBlobStoreForTests();
  });

  afterEach(async () => {
    await deletePdfBlob('doc-bin');
    await deletePdfBlob('doc-legacy');
    await deletePdfBlob('doc-opfs');
    resetBlobStoreForTests();
  });

  it('round-trips raw binary PDF bytes without base64 loss', async () => {
    const raw = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x00, 0xff]);
    await putPdfBlob('doc-bin', raw);
    const loaded = await getPdfBlob('doc-bin');
    expect(loaded).toBeInstanceOf(Uint8Array);
    expect(Array.from(loaded!)).toEqual(Array.from(raw));

    await deletePdfBlob('doc-bin');
    expect(await getPdfBlob('doc-bin')).toBeNull();
  });

  it('reads legacy base64 IndexedDB records transparently', async () => {
    const raw = new TextEncoder().encode('%PDF-1.4 legacy content');
    await idbPut('pdf:doc-legacy', bytesToBase64(raw));

    const loaded = await getPdfBlob('doc-legacy');
    expect(loaded).toBeInstanceOf(Uint8Array);
    expect(Array.from(loaded!)).toEqual(Array.from(raw));
  });

  it('prefers OPFS when navigator.storage.getDirectory is available', async () => {
    const files = new Map<string, Uint8Array>();
    const fakeDir = {
      async getFileHandle(name: string, opts?: { create?: boolean }) {
        if (!opts?.create && !files.has(name)) throw new Error('NotFoundError');
        return {
          async createWritable() {
            const chunks: Uint8Array[] = [];
            return {
              async write(data: BufferSource) {
                const view = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
                chunks.push(new Uint8Array(view));
              },
              async close() {
                const total = chunks.reduce((s, c) => s + c.length, 0);
                const merged = new Uint8Array(total);
                let off = 0;
                for (const c of chunks) { merged.set(c, off); off += c.length; }
                files.set(name, merged);
              },
            };
          },
          async getFile() {
            const data = files.get(name)!;
            return { arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) };
          },
        };
      },
      async removeEntry(name: string) {
        files.delete(name);
      },
    };

    const origStorage = navigator.storage;
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        getDirectory: async () => ({
          getDirectoryHandle: async () => fakeDir,
        }),
      },
    });

    try {
      const bytes = new TextEncoder().encode('%PDF-1.7 opfs bytes');
      await putPdfBlob('doc-opfs', bytes);
      expect(files.has('doc-opfs.pdf')).toBe(true);

      const loaded = await getPdfBlob('doc-opfs');
      expect(Array.from(loaded!)).toEqual(Array.from(bytes));

      await deletePdfBlob('doc-opfs');
      expect(files.has('doc-opfs.pdf')).toBe(false);
    } finally {
      Object.defineProperty(navigator, 'storage', { configurable: true, value: origStorage });
    }
  });

  it('computes deterministic SHA-256 hex digests and base64 round-trips', async () => {
    const bytes = new TextEncoder().encode('papyr-open-core');
    expect(Array.from(base64ToBytes(bytesToBase64(bytes)))).toEqual(Array.from(bytes));
    const hash = await sha256Hex(bytes);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(await sha256Hex(bytes));
  });
});
