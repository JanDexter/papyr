import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  CSS_PX_PER_PT, PAGE_GAP, PREVIEW_PADDING,
  pageCssSize, widestPage, fitWidthZoom, pageTops, contentHeight,
  anchorForScroll, scrollForAnchor, pageAtScroll, canvasOutputScale,
  type PageSize,
} from '../../components/latex/previewGeometry';
import { PREVIEW_ZOOM_RANGE } from '../../store/useAppStore';

/**
 * #84: the arithmetic behind preview sizing. Page sizes here are in PDF
 * points, as pdf.js reports them; nothing is derived from LaTeX source.
 */

const LETTER: PageSize = { width: 612, height: 792 };
const A4: PageSize = { width: 595.276, height: 841.89 };
const A4_LANDSCAPE: PageSize = { width: 841.89, height: 595.276 };

describe('what 100% means', () => {
  it('is physical size at 96 CSS px per inch: 4/3 px per point', () => {
    expect(CSS_PX_PER_PT).toBeCloseTo(4 / 3, 12);
  });

  it('makes letter paper 816 x 1056 px, as a browser PDF viewer does', () => {
    expect(pageCssSize(LETTER, 100)).toEqual({ width: 816, height: 1056 });
  });

  it('makes A4 794 x 1123 px', () => {
    expect(pageCssSize(A4, 100)).toEqual({ width: 794, height: 1123 });
  });

  it('scales linearly with zoom', () => {
    expect(pageCssSize(LETTER, 50)).toEqual({ width: 408, height: 528 });
    expect(pageCssSize(LETTER, 300)).toEqual({ width: 2448, height: 3168 });
  });
});

describe('fit to width', () => {
  const fitted = (pages: PageSize[], pane: number) => {
    const zoom = fitWidthZoom(pages, pane, PREVIEW_ZOOM_RANGE)!;
    return { zoom, width: pageCssSize({ width: widestPage(pages), height: 1 }, zoom).width };
  };

  it.each([
    ['letter', LETTER], ['A4', A4], ['landscape A4', A4_LANDSCAPE],
  ])('makes a %s page span the pane minus its padding, within a pixel', (_name, page) => {
    // Panes wide enough that the fitted zoom is above the 50% floor.
    for (const pane of [700, 811, 1024, 1367]) {
      const { width } = fitted([page], pane);
      const available = pane - 2 * PREVIEW_PADDING;
      expect(Math.abs(width - available)).toBeLessThanOrEqual(1);
      // Never wider: that would add a horizontal scrollbar to a "fitted" page.
      expect(width).toBeLessThanOrEqual(available);
    }
  });

  it('is not 1.5x too wide (the bug: drawn at 1.5 px/pt, fitted assuming 1)', () => {
    const { zoom } = fitted([LETTER], 880);
    // 816 px of pane for an 816 px-at-100% page.
    expect(zoom).toBeCloseTo(100, 1);
  });

  it('goes by the widest page of a mixed-size document', () => {
    const { zoom } = fitted([LETTER, { width: 792, height: 612 }], 800);
    expect(pageCssSize({ width: 792, height: 612 }, zoom).width).toBeLessThanOrEqual(800 - 2 * PREVIEW_PADDING);
    expect(pageCssSize(LETTER, zoom).width).toBeLessThan(pageCssSize({ width: 792, height: 612 }, zoom).width);
  });

  it('stays inside the zoom range', () => {
    expect(fitWidthZoom([LETTER], 5000, PREVIEW_ZOOM_RANGE)).toBe(PREVIEW_ZOOM_RANGE.max);
    expect(fitWidthZoom([LETTER], 200, PREVIEW_ZOOM_RANGE)).toBe(PREVIEW_ZOOM_RANGE.min);
  });

  it('declines when the pane is hidden or there are no pages', () => {
    expect(fitWidthZoom([LETTER], 0, PREVIEW_ZOOM_RANGE)).toBeNull();
    expect(fitWidthZoom([LETTER], 2 * PREVIEW_PADDING, PREVIEW_ZOOM_RANGE)).toBeNull();
    expect(fitWidthZoom([], 900, PREVIEW_ZOOM_RANGE)).toBeNull();
  });

  it('never overflows the pane for any page and pane width in range', () => {
    fc.assert(fc.property(
      fc.double({ min: 100, max: 2000, noNaN: true }),
      fc.integer({ min: 200, max: 4000 }),
      (widthPt, pane) => {
        const zoom = fitWidthZoom([{ width: widthPt, height: 500 }], pane, { min: 1, max: 100000 })!;
        const width = pageCssSize({ width: widthPt, height: 500 }, zoom).width;
        const available = pane - 2 * PREVIEW_PADDING;
        return width <= available && available - width <= 1;
      },
    ));
  });
});

describe('scroll geometry', () => {
  const pages = [LETTER, LETTER, LETTER];

  it('stacks pages with an unscaled gap and padding', () => {
    expect(pageTops(pages, 100)).toEqual([
      PREVIEW_PADDING,
      PREVIEW_PADDING + 1056 + PAGE_GAP,
      PREVIEW_PADDING + 2 * (1056 + PAGE_GAP),
    ]);
  });

  it('has no blank tail: the content ends one padding below the last page', () => {
    // The bug: a CSS transform left the scroll height at the unscaled size,
    // so at 50% there was a page-and-a-half of nothing under the last page.
    for (const zoom of [50, 100, 300]) {
      const h = pageCssSize(LETTER, zoom).height;
      expect(contentHeight(pages, zoom)).toBe(2 * PREVIEW_PADDING + 3 * h + 2 * PAGE_GAP);
    }
    expect(contentHeight(pages, 50)).toBeLessThan(contentHeight(pages, 100) / 1.9);
    expect(contentHeight([], 100)).toBe(0);
  });

  it('names the page whose lower half is still in view', () => {
    expect(pageAtScroll(0, pages, 100)).toBe(1);
    expect(pageAtScroll(PREVIEW_PADDING + 527, pages, 100)).toBe(1);
    expect(pageAtScroll(PREVIEW_PADDING + 529, pages, 100)).toBe(2);
    expect(pageAtScroll(999999, pages, 100)).toBe(3);
    expect(pageAtScroll(0, [], 100)).toBe(0);
  });

  it('follows the zoom without a correction factor', () => {
    const top2 = pageTops(pages, 50)[1];
    expect(pageAtScroll(top2, pages, 50)).toBe(2);
  });
});

describe('reading position as page + fraction', () => {
  const pages = [LETTER, LETTER, LETTER, LETTER];

  it('keeps the same spot on the same page across a zoom change', () => {
    const tops100 = pageTops(pages, 100);
    const anchor = anchorForScroll(tops100[2] + 0.25 * 1056, pages, 100);
    expect(anchor).toEqual({ page: 2, fraction: 0.25, lead: 0 });

    const at200 = scrollForAnchor(anchor, pages, 200);
    expect(at200).toBe(pageTops(pages, 200)[2] + 0.25 * 2112);
    // Raw scrollTop would have put the viewport on a different page.
    expect(pageAtScroll(tops100[2] + 0.25 * 1056, pages, 200)).not.toBe(3);
    expect(pageAtScroll(at200, pages, 200)).toBe(3);
  });

  it('keeps the top of the document at the top', () => {
    const anchor = anchorForScroll(0, pages, 100);
    expect(anchor).toEqual({ page: 0, fraction: 0, lead: PREVIEW_PADDING });
    expect(scrollForAnchor(anchor, pages, 300)).toBe(0);
    expect(scrollForAnchor(anchor, pages, 50)).toBe(0);
  });

  it('keeps a position in the gap between pages', () => {
    const tops = pageTops(pages, 100);
    const anchor = anchorForScroll(tops[1] - 6, pages, 100);
    expect(anchor).toEqual({ page: 1, fraction: 0, lead: 6 });
    expect(scrollForAnchor(anchor, pages, 150)).toBe(pageTops(pages, 150)[1] - 6);
  });

  it('survives a recompile that changes the page size', () => {
    const anchor = anchorForScroll(pageTops(pages, 100)[1] + 0.5 * 1056, pages, 100);
    const a4Pages = [A4, A4, A4, A4];
    const restored = scrollForAnchor(anchor, a4Pages, 100);
    expect(pageAtScroll(restored - 1, a4Pages, 100)).toBe(2);
    expect(anchorForScroll(restored, a4Pages, 100).page).toBe(1);
    expect(anchorForScroll(restored, a4Pages, 100).fraction).toBeCloseTo(0.5, 2);
  });

  it('stays on the last page when a recompile shortens the document', () => {
    const anchor = anchorForScroll(pageTops(pages, 100)[3] + 100, pages, 100);
    const shorter = [LETTER, LETTER];
    const restored = scrollForAnchor(anchor, shorter, 100);
    expect(anchorForScroll(restored, shorter, 100).page).toBe(1);
    expect(scrollForAnchor(anchor, [], 100)).toBe(0);
  });

  it('round-trips any scroll position within a pixel at the same zoom', () => {
    fc.assert(fc.property(
      fc.integer({ min: 50, max: 300 }),
      fc.integer({ min: 0, max: 20000 }),
      (zoom, scrollTop) => {
        const max = contentHeight(pages, zoom);
        const top = Math.min(scrollTop, max);
        const back = scrollForAnchor(anchorForScroll(top, pages, zoom), pages, zoom);
        // Positions inside the bottom padding pin to the last page's foot.
        const lastBottom = max - PREVIEW_PADDING;
        return top > lastBottom ? back === lastBottom : Math.abs(back - top) <= 1;
      },
    ));
  });
});

describe('canvas backing store', () => {
  it('uses devicePixelRatio when the canvas is affordable', () => {
    expect(canvasOutputScale(816, 1056, 2, 16_777_216)).toBe(2);
    expect(canvasOutputScale(816, 1056, 1, 16_777_216)).toBe(1);
  });

  it('falls back to 1 for a missing or nonsense devicePixelRatio', () => {
    expect(canvasOutputScale(816, 1056, 0, 16_777_216)).toBe(1);
  });

  it('caps the pixel count for a large page at high zoom and density', () => {
    const scale = canvasOutputScale(2448, 3168, 2, 16_777_216);
    expect(scale).toBeLessThan(2);
    expect(2448 * scale * 3168 * scale).toBeLessThanOrEqual(16_777_216 + 1);
  });
});
