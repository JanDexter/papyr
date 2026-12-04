/**
 * Sizing arithmetic for the compiled-PDF preview (#84).
 *
 * Everything here works from page sizes read out of the PDF, in points.
 * The preview used to size itself from a regex over the LaTeX source,
 * which missed `geometry`, landscape, beamer and mixed page sizes, and
 * read whichever file happened to be open rather than the one compiled.
 *
 * Pure and import-free on purpose: `scripts/check-paper-sizes.mjs`
 * transpiles this file and runs the same functions in CI.
 */

/**
 * CSS pixels per PDF point at 100% zoom.
 *
 * 100% means physical size: a point is 1/72 in and CSS defines 96 px to
 * the inch, so a point is 4/3 px. Letter paper is 816 px wide at 100%,
 * the same as in a browser's own PDF viewer. The old viewer drew at 1.5
 * px/pt while fit-to-width assumed 1, so a "fitted" page was 150% of the
 * pane.
 */
export const CSS_PX_PER_PT = 96 / 72;

/** Vertical gap between pages, in CSS px. Not scaled by zoom. */
export const PAGE_GAP = 16;

/** Space around the page stack on every side, in CSS px. Not scaled. */
export const PREVIEW_PADDING = 32;

/** A page's size in PDF points, as `page.getViewport({ scale: 1 })` gives it. */
export interface PageSize {
  width: number;
  height: number;
}

export interface ZoomRange {
  min: number;
  max: number;
}

/**
 * A reading position that survives the layout changing under it: which
 * page is at the top of the pane, how far down that page, and any unscaled
 * gap above it. A raw `scrollTop` means a different place after a zoom or
 * a recompile.
 */
export interface ScrollAnchor {
  /** Index of the page at, or first below, the top of the viewport. */
  page: number;
  /** How far down that page the viewport's top edge is, 0..1. */
  fraction: number;
  /** CSS px of padding or gap between the viewport's top and the page's. */
  lead: number;
}

/** The on-screen box of a page at a zoom level, in whole CSS px. */
export function pageCssSize(size: PageSize, zoomPercent: number): PageSize {
  const scale = (zoomPercent / 100) * CSS_PX_PER_PT;
  return {
    width: Math.max(1, Math.round(size.width * scale)),
    height: Math.max(1, Math.round(size.height * scale)),
  };
}

/** Width of the widest page, in points. 0 for an empty document. */
export function widestPage(pages: readonly PageSize[]): number {
  return pages.reduce((widest, p) => Math.max(widest, p.width), 0);
}

/**
 * The zoom at which the widest page exactly spans the pane.
 *
 * `scrollportWidth` is the scroll container's `clientWidth`, which already
 * excludes its scrollbar. The result is not rounded to a whole percent:
 * doing so left the page up to 1% of its width short of the pane. It is
 * floored at a hundredth of a percent so the page can never come out a
 * pixel wider than the pane and summon a horizontal scrollbar.
 *
 * Returns null when there is nothing to fit or the pane has no width
 * (it is `display: none` in code-only mode).
 */
export function fitWidthZoom(
  pages: readonly PageSize[],
  scrollportWidth: number,
  range: ZoomRange,
): number | null {
  const widest = widestPage(pages);
  const available = scrollportWidth - 2 * PREVIEW_PADDING;
  if (widest <= 0 || available <= 0) return null;
  const exact = (available / (widest * CSS_PX_PER_PT)) * 100;
  const zoom = Math.floor(exact * 100) / 100;
  return Math.max(range.min, Math.min(range.max, zoom));
}

/** Top edge of each page within the scroll content, in CSS px. */
export function pageTops(pages: readonly PageSize[], zoomPercent: number): number[] {
  const tops: number[] = [];
  let y = PREVIEW_PADDING;
  for (const page of pages) {
    tops.push(y);
    y += pageCssSize(page, zoomPercent).height + PAGE_GAP;
  }
  return tops;
}

/** Full scroll height of the page stack: pages, gaps and both paddings. */
export function contentHeight(pages: readonly PageSize[], zoomPercent: number): number {
  if (pages.length === 0) return 0;
  const tops = pageTops(pages, zoomPercent);
  const last = pages.length - 1;
  return tops[last] + pageCssSize(pages[last], zoomPercent).height + PREVIEW_PADDING;
}

/** Where `scrollTop` is, expressed against the pages rather than in px. */
export function anchorForScroll(
  scrollTop: number,
  pages: readonly PageSize[],
  zoomPercent: number,
): ScrollAnchor {
  if (pages.length === 0) return { page: 0, fraction: 0, lead: 0 };
  const tops = pageTops(pages, zoomPercent);
  for (let i = 0; i < pages.length; i++) {
    const height = pageCssSize(pages[i], zoomPercent).height;
    if (scrollTop < tops[i]) {
      // In the padding above the first page or the gap above this one.
      return { page: i, fraction: 0, lead: tops[i] - scrollTop };
    }
    if (scrollTop < tops[i] + height) {
      return { page: i, fraction: (scrollTop - tops[i]) / height, lead: 0 };
    }
  }
  // Below the last page: pin to its bottom edge.
  return { page: pages.length - 1, fraction: 1, lead: 0 };
}

/**
 * The `scrollTop` that puts an anchor back at the top of the viewport in a
 * layout with different page sizes, zoom or page count.
 */
export function scrollForAnchor(
  anchor: ScrollAnchor,
  pages: readonly PageSize[],
  zoomPercent: number,
): number {
  if (pages.length === 0) return 0;
  // A recompile can shorten the document; stay on the last page then.
  const page = Math.min(Math.max(anchor.page, 0), pages.length - 1);
  const tops = pageTops(pages, zoomPercent);
  const height = pageCssSize(pages[page], zoomPercent).height;
  const fraction = Math.min(Math.max(anchor.fraction, 0), 1);
  return Math.max(0, Math.round(tops[page] + fraction * height - anchor.lead));
}

/**
 * The page the indicator names: the first one whose lower half is still
 * below the top of the viewport.
 */
export function pageAtScroll(
  scrollTop: number,
  pages: readonly PageSize[],
  zoomPercent: number,
): number {
  if (pages.length === 0) return 0;
  const tops = pageTops(pages, zoomPercent);
  for (let i = 0; i < pages.length; i++) {
    const height = pageCssSize(pages[i], zoomPercent).height;
    if (scrollTop < tops[i] + height / 2) return i + 1;
  }
  return pages.length;
}

/**
 * Backing-store scale for a page canvas.
 *
 * Normally `devicePixelRatio`, so text is sharp on high-density screens.
 * A large page at 300% on a 2x display would otherwise ask for a canvas
 * of tens of megapixels per page, so the scale is reduced to keep each
 * canvas within `maxPixels`. A slightly soft page beats an allocation the
 * webview refuses.
 */
export function canvasOutputScale(
  cssWidth: number,
  cssHeight: number,
  devicePixelRatio: number,
  maxPixels: number,
): number {
  const dpr = devicePixelRatio > 0 ? devicePixelRatio : 1;
  const wanted = cssWidth * cssHeight * dpr * dpr;
  if (wanted <= maxPixels || wanted <= 0) return dpr;
  return Math.sqrt(maxPixels / (cssWidth * cssHeight));
}
