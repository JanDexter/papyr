import { describe, it, expect } from 'vitest';
import { buf } from '../../p2p/bytes';

describe('buf (#94)', () => {
  it('hands WebCrypto a view, which every runtime accepts across realms', async () => {
    const out = buf(new Uint8Array(32));
    // Node 20 refuses a bare ArrayBuffer from jsdom's realm; a view passes.
    expect(ArrayBuffer.isView(out)).toBe(true);
    await expect(crypto.subtle.importKey('raw', out, 'AES-GCM', false, ['encrypt'])).resolves.toBeTruthy();
  });

  it('copies exactly the viewed bytes, not the buffer around a subarray', () => {
    const backing = new Uint8Array([9, 9, 1, 2, 3, 9, 9]);
    const out = buf(backing.subarray(2, 5));
    expect(Array.from(out)).toEqual([1, 2, 3]);
    expect(out.byteOffset).toBe(0);
    expect(out.buffer.byteLength).toBe(3);
    backing[2] = 7;
    expect(out[0]).toBe(1);
  });
});
