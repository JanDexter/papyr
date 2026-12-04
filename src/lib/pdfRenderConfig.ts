/**
 * Local-machine PDF rendering configuration and GPU-friendly surface helpers (#3).
 *
 * Keeps all PDF rasterization strictly on the visitor's own device (CPU cores,
 * GPU compositing, local RAM) without requiring the desktop app or any remote
 * rendering server.
 */

export interface LocalRenderProfile {
  /** Number of PDF pages to rasterize concurrently based on local CPU/RAM. */
  maxConcurrentRenders: number;
  /** Upper bound on a single page canvas backing store (in pixels). */
  maxCanvasPixels: number;
  /** Whether OffscreenCanvas + ImageBitmap GPU presentation can be used. */
  supportsOffscreenBitmap: boolean;
}

const DEFAULT_MAX_CANVAS_PIXELS = 16_777_216; // 4096 × 4096 (matches pdf.js viewer)
const LOW_MEM_MAX_CANVAS_PIXELS = 8_388_608;  // ~2896 × 2896 for <= 2 GiB devices

/**
 * Scales concurrent page renders to the local machine's CPU cores and memory.
 *
 * - Devices reporting <= 2 GiB RAM stay at 2 concurrent renders to avoid OOM.
 * - Multi-core machines scale up to 4 concurrent renders (`floor(cores / 2)`),
 *   keeping scrolling snappy without starving editor typing.
 */
export function computeRenderConcurrency(
  hardwareConcurrency?: number,
  deviceMemoryGb?: number,
): number {
  if (typeof deviceMemoryGb === 'number' && Number.isFinite(deviceMemoryGb) && deviceMemoryGb <= 2) {
    return 2;
  }
  const cores = typeof hardwareConcurrency === 'number' && Number.isFinite(hardwareConcurrency)
    ? Math.floor(hardwareConcurrency)
    : 4;
  return Math.max(2, Math.min(4, Math.floor(cores / 2)));
}

/** Upper pixel budget for a single rendered PDF page canvas. */
export function computeMaxCanvasPixels(deviceMemoryGb?: number): number {
  if (typeof deviceMemoryGb === 'number' && Number.isFinite(deviceMemoryGb) && deviceMemoryGb <= 2) {
    return LOW_MEM_MAX_CANVAS_PIXELS;
  }
  return DEFAULT_MAX_CANVAS_PIXELS;
}

/** Probes browser capabilities once per call without throwing in jsdom/SSR. */
export function supportsOffscreenCanvasBitmap(): boolean {
  if (typeof OffscreenCanvas === 'undefined' || typeof document === 'undefined') return false;
  try {
    const off = new OffscreenCanvas(1, 1);
    if (typeof off.transferToImageBitmap !== 'function') return false;
    const ctx = off.getContext('2d');
    if (!ctx) return false;
    const probe = document.createElement('canvas');
    return typeof probe.getContext === 'function' && !!probe.getContext('bitmaprenderer');
  } catch {
    return false;
  }
}

/** Reads local hardware hints from `navigator` with safe defaults. */
export function getLocalRenderProfile(): LocalRenderProfile {
  const nav = typeof navigator !== 'undefined'
    ? (navigator as Navigator & { deviceMemory?: number })
    : undefined;
  return {
    maxConcurrentRenders: computeRenderConcurrency(nav?.hardwareConcurrency, nav?.deviceMemory),
    maxCanvasPixels: computeMaxCanvasPixels(nav?.deviceMemory),
    supportsOffscreenBitmap: supportsOffscreenCanvasBitmap(),
  };
}

export interface RenderSurface {
  /** OffscreenCanvas when supported, otherwise an off-DOM HTMLCanvasElement. */
  canvas: HTMLCanvasElement | OffscreenCanvas;
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
  isOffscreen: boolean;
}

/**
 * Allocates an off-DOM rendering surface for pdf.js.
 *
 * Uses `OffscreenCanvas` when the browser supports transferring the finished
 * frame as a GPU `ImageBitmap`; falls back cleanly to `HTMLCanvasElement`
 * otherwise (e.g. jsdom tests or older WebViews).
 */
export function createRenderSurface(
  width: number,
  height: number,
  useOffscreen: boolean,
): RenderSurface {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));

  if (useOffscreen && typeof OffscreenCanvas !== 'undefined') {
    try {
      const off = new OffscreenCanvas(w, h);
      const ctx = off.getContext('2d', { alpha: false });
      if (ctx) {
        return { canvas: off, ctx, isOffscreen: true };
      }
    } catch {
      // Fall through to standard HTMLCanvasElement.
    }
  }

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not get canvas 2D context');
  return { canvas, ctx, isOffscreen: false };
}

/**
 * Turns a completed RenderSurface into a display `<canvas>` ready for DOM
 * insertion. For an `OffscreenCanvas`, transfers the finished GPU `ImageBitmap`
 * zero-copy into a `bitmaprenderer` `<canvas>`.
 */
export function presentRenderSurface(
  surface: RenderSurface,
  cssWidth = '100%',
  cssHeight = '100%',
): HTMLCanvasElement {
  if (surface.isOffscreen && typeof OffscreenCanvas !== 'undefined' && surface.canvas instanceof OffscreenCanvas) {
    const display = document.createElement('canvas');
    display.width = surface.canvas.width;
    display.height = surface.canvas.height;
    display.style.display = 'block';
    display.style.width = cssWidth;
    display.style.height = cssHeight;

    const bitmap = surface.canvas.transferToImageBitmap();
    const renderer = display.getContext('bitmaprenderer');
    if (renderer) {
      renderer.transferFromImageBitmap(bitmap);
      return display;
    }
    // Fallback if bitmaprenderer is unexpectedly unavailable.
    const ctx2d = display.getContext('2d');
    if (ctx2d) {
      ctx2d.drawImage(bitmap, 0, 0);
    }
    bitmap.close();
    return display;
  }

  const canvas = surface.canvas as HTMLCanvasElement;
  canvas.style.display = 'block';
  canvas.style.width = cssWidth;
  canvas.style.height = cssHeight;
  return canvas;
}

/**
 * Paints a completed RenderSurface onto an existing `<canvas>` element in place
 * (used by single-page viewers like Library PDFJSViewer).
 */
export function blitRenderSurface(
  surface: RenderSurface,
  target: HTMLCanvasElement,
): void {
  target.width = surface.canvas.width;
  target.height = surface.canvas.height;
  const ctx = target.getContext('2d');
  if (!ctx) throw new Error('Could not get target canvas 2D context');

  if (surface.isOffscreen && typeof OffscreenCanvas !== 'undefined' && surface.canvas instanceof OffscreenCanvas) {
    const bitmap = surface.canvas.transferToImageBitmap();
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    return;
  }

  ctx.drawImage(surface.canvas as HTMLCanvasElement, 0, 0);
}
