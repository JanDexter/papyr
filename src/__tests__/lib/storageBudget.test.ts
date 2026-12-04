import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  mirrorLimitsFromEstimate, webMirrorLimits, resetStorageBudgetForTests,
  MIN_WEB_MIRROR_BYTES, MAX_WEB_MIRROR_BYTES, WEB_MIRROR_MAX_FILES,
} from '../../lib/storageBudget';

/**
 * With project files in IndexedDB (#109), the web mirror caps come from the
 * origin's real quota instead of a fixed 4 MB sized for localStorage.
 */
const MB = 1024 * 1024;
const GB = 1024 * MB;

function stubStorage(storage: Partial<StorageManager> | undefined) {
  Object.defineProperty(navigator, 'storage', { value: storage, configurable: true });
}

afterEach(() => {
  resetStorageBudgetForTests();
  stubStorage(undefined);
  vi.restoreAllMocks();
});

describe('mirrorLimitsFromEstimate (#109)', () => {
  it('takes a generous share of a large free quota, capped', () => {
    const l = mirrorLimitsFromEstimate({ quota: 100 * GB, usage: 0 });
    expect(l.maxBytes).toBe(MAX_WEB_MIRROR_BYTES);
    expect(l.maxFiles).toBe(WEB_MIRROR_MAX_FILES);
    expect(WEB_MIRROR_MAX_FILES).toBe(1000);
  });

  it('scales with what is free in between', () => {
    const l = mirrorLimitsFromEstimate({ quota: 1 * GB, usage: 200 * MB });
    expect(l.maxBytes).toBeGreaterThan(MIN_WEB_MIRROR_BYTES);
    expect(l.maxBytes).toBeLessThan(MAX_WEB_MIRROR_BYTES);
    // Never more than what is actually free.
    expect(l.maxBytes).toBeLessThan(800 * MB);
  });

  it('gives at least 50 MB when that much is free', () => {
    expect(MIN_WEB_MIRROR_BYTES).toBe(50 * MB);
    expect(mirrorLimitsFromEstimate({ quota: 120 * MB, usage: 10 * MB }).maxBytes).toBe(MIN_WEB_MIRROR_BYTES);
  });

  it('stays below what is free on a nearly full origin', () => {
    const l = mirrorLimitsFromEstimate({ quota: 30 * MB, usage: 10 * MB });
    expect(l.maxBytes).toBeGreaterThan(0);
    expect(l.maxBytes).toBeLessThan(20 * MB);
  });

  it('falls back to the minimum when the browser gives no numbers', () => {
    expect(mirrorLimitsFromEstimate({}).maxBytes).toBe(MIN_WEB_MIRROR_BYTES);
    expect(mirrorLimitsFromEstimate(null).maxBytes).toBe(MIN_WEB_MIRROR_BYTES);
  });
});

describe('webMirrorLimits (#109)', () => {
  it('asks for persistent storage once, then sizes the caps from the estimate', async () => {
    const persist = vi.fn().mockResolvedValue(true);
    const persisted = vi.fn().mockResolvedValue(false);
    const estimate = vi.fn().mockResolvedValue({ quota: 100 * GB, usage: 0 });
    stubStorage({ persist, persisted, estimate });

    const a = await webMirrorLimits();
    const b = await webMirrorLimits();
    expect(a).toEqual({ maxBytes: MAX_WEB_MIRROR_BYTES, maxFiles: 1000 });
    expect(b).toEqual(a);
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('does not ask again when storage is already persistent', async () => {
    const persist = vi.fn().mockResolvedValue(true);
    stubStorage({ persist, persisted: vi.fn().mockResolvedValue(true), estimate: vi.fn().mockResolvedValue({}) });
    await webMirrorLimits();
    expect(persist).not.toHaveBeenCalled();
  });

  it('a refused or failing request is not an error', async () => {
    stubStorage({
      persist: vi.fn().mockRejectedValue(new Error('denied')),
      persisted: vi.fn().mockResolvedValue(false),
      estimate: vi.fn().mockRejectedValue(new Error('no')),
    });
    await expect(webMirrorLimits()).resolves.toEqual({ maxBytes: MIN_WEB_MIRROR_BYTES, maxFiles: 1000 });
  });

  it('works without the StorageManager API at all', async () => {
    stubStorage(undefined);
    await expect(webMirrorLimits()).resolves.toEqual({ maxBytes: MIN_WEB_MIRROR_BYTES, maxFiles: 1000 });
  });
});
