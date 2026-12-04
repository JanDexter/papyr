import { describe, it, expect } from 'vitest';
import {
  computeRenderConcurrency,
  computeMaxCanvasPixels,
  createRenderSurface,
  presentRenderSurface,
  getLocalRenderProfile,
} from '../../lib/pdfRenderConfig';

describe('pdfRenderConfig (local-resource web renderer, #3)', () => {
  it('scales render concurrency to local CPU cores within [2, 4]', () => {
    expect(computeRenderConcurrency(1)).toBe(2);
    expect(computeRenderConcurrency(2)).toBe(2);
    expect(computeRenderConcurrency(4)).toBe(2);
    expect(computeRenderConcurrency(6)).toBe(3);
    expect(computeRenderConcurrency(8)).toBe(4);
    expect(computeRenderConcurrency(32)).toBe(4);
    expect(computeRenderConcurrency(undefined)).toBe(2);
  });

  it('caps concurrency and canvas pixel budget on low-memory devices (<= 2 GiB)', () => {
    expect(computeRenderConcurrency(16, 2)).toBe(2);
    expect(computeRenderConcurrency(16, 1)).toBe(2);
    expect(computeRenderConcurrency(16, 8)).toBe(4);

    expect(computeMaxCanvasPixels(2)).toBe(8_388_608);
    expect(computeMaxCanvasPixels(4)).toBe(16_777_216);
    expect(computeMaxCanvasPixels(undefined)).toBe(16_777_216);
  });

  it('returns a valid hardware profile in the current environment', () => {
    const profile = getLocalRenderProfile();
    expect(profile.maxConcurrentRenders).toBeGreaterThanOrEqual(2);
    expect(profile.maxConcurrentRenders).toBeLessThanOrEqual(4);
    expect(profile.maxCanvasPixels).toBeGreaterThan(0);
  });

  it('creates a fallback HTMLCanvasElement surface when OffscreenCanvas is disabled or absent', () => {
    const mockCtx = { fillRect: () => {} };
    const orig = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = (() => mockCtx) as unknown as typeof orig;
    try {
      const surface = createRenderSurface(612, 792, false);
      expect(surface.isOffscreen).toBe(false);
      expect(surface.canvas.width).toBe(612);
      expect(surface.canvas.height).toBe(792);

      const presented = presentRenderSurface(surface);
      expect(presented).toBe(surface.canvas);
      expect(presented.style.width).toBe('100%');
      expect(presented.style.height).toBe('100%');
    } finally {
      HTMLCanvasElement.prototype.getContext = orig;
    }
  });
});
