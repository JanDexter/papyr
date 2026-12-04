import { describe, it, expect, vi } from 'vitest';

// The web build: the setup file simulates Tauri, so pin isTauri here.
vi.mock('../../api', () => ({ api: {}, isTauri: false }));

import { ensureMirrorOptions, mirrorOptions } from '../../p2p/useSecureSession';
import { MAX_WEB_MIRROR_BYTES } from '../../lib/storageBudget';

/** The web mirror caps come from the storage estimate once project files
 * are in IndexedDB (#109), not the fixed 4 MB sized for localStorage. */
describe('web mirror options (#109)', () => {
  it('are sized from navigator.storage.estimate before a session starts', async () => {
    const persist = vi.fn().mockResolvedValue(false);
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        persist,
        persisted: vi.fn().mockResolvedValue(false),
        estimate: vi.fn().mockResolvedValue({ quota: 50 * 1024 ** 3, usage: 0 }),
      },
    });
    expect(mirrorOptions.limits.maxBytes).toBe(4 * 1024 * 1024); // nothing asked yet
    expect(persist).not.toHaveBeenCalled(); // not on import

    const options = await ensureMirrorOptions();
    expect(options.limits).toEqual({ maxBytes: MAX_WEB_MIRROR_BYTES, maxFiles: 1000 });
    expect(mirrorOptions.limits).toEqual(options.limits);
    // A refusal (persist resolved false) changes nothing visible.
    expect(persist).toHaveBeenCalledTimes(1);
    await ensureMirrorOptions();
    expect(persist).toHaveBeenCalledTimes(1);
  });
});
