// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  PREVIEW_PADDING, fitWidthZoom, pageCssSize, widestPage, type PageSize,
} from '../../components/latex/previewGeometry';

/**
 * #84: fit-to-width against real PDFs.
 *
 * The fixtures in test-fixtures/latex-preview were typeset by pdflatex
 * (see build.mjs there for the sources). This reads their page sizes the
 * way the viewer does, `page.getViewport({ scale: 1 })`, and renders
 * nothing. What each fixture is for is where its page size comes from:
 * the old preview guessed it from the documentclass options alone.
 */

const ZOOM_RANGE = { min: 50, max: 300 };

// Vite inlines each fixture as a base64 data URL. That keeps this file free
// of node: imports, which the app's tsconfig has no types for.
const FIXTURES = import.meta.glob<string>('../../../test-fixtures/latex-preview/*.pdf', {
  query: '?inline', import: 'default', eager: true,
});

async function pageSizes(name: string): Promise<PageSize[]> {
  const dataUrl = FIXTURES[`../../../test-fixtures/latex-preview/${name}.pdf`];
  if (!dataUrl) throw new Error(`No fixture named ${name}.pdf`);
  const binary = atob(dataUrl.slice(dataUrl.indexOf(',') + 1));
  const data = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
  const doc = await getDocument({ data, useSystemFonts: false, verbosity: 0 }).promise;
  try {
    const sizes: PageSize[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const viewport = (await doc.getPage(i)).getViewport({ scale: 1 });
      sizes.push({ width: viewport.width, height: viewport.height });
    }
    return sizes;
  } finally {
    await doc.loadingTask.destroy();
  }
}

function expectFits(pages: PageSize[]) {
  // Wide enough that the fitted zoom stays above the 50% floor for every
  // fixture; below that the zoom is clamped and the page is meant to scroll.
  for (const pane of [700, 743, 900, 1280]) {
    const zoom = fitWidthZoom(pages, pane, ZOOM_RANGE)!;
    const rendered = pageCssSize({ width: widestPage(pages), height: 1 }, zoom).width;
    const available = pane - 2 * PREVIEW_PADDING;
    expect(Math.abs(rendered - available), `pane ${pane}px`).toBeLessThanOrEqual(1);
    expect(rendered, `pane ${pane}px`).toBeLessThanOrEqual(available);
  }
}

describe('page sizes read from real PDFs (#84)', () => {
  it('the source says letterpaper but the PDF is A4: the PDF is what gets fitted', async () => {
    // \documentclass[letterpaper]{article} with nothing setting the PDF page
    // size. pdflatex fell back to the installation's default paper, so the
    // source-regex guess (612 pt) was wrong about a document that names its
    // paper size in the one place that guess looked.
    const pages = await pageSizes('letterpaper-option-only');
    expect(pages).toHaveLength(1);
    expect(pages[0].width).toBeCloseTo(595.28, 0);
    expect(pages[0].height).toBeCloseTo(841.89, 0);
    expectFits(pages);
  });

  it('letter: 612 x 792 pt on both pages, and it fits', async () => {
    const pages = await pageSizes('letter-two-pages');
    expect(pages).toHaveLength(2);
    for (const p of pages) {
      expect(p.width).toBeCloseTo(612, 0);
      expect(p.height).toBeCloseTo(792, 0);
    }
    expectFits(pages);
  });

  it('A4: 595 x 842 pt, and it fits', async () => {
    const pages = await pageSizes('a4');
    expect(pages).toHaveLength(1);
    expect(pages[0].width).toBeCloseTo(595.28, 0);
    expect(pages[0].height).toBeCloseTo(841.89, 0);
    expectFits(pages);
  });

  it('landscape A4 set by geometry, with no class option: 842 x 595 pt, and it fits', async () => {
    // The source-regex guess saw \documentclass{article} and assumed
    // portrait letter, 612 pt wide: fit-to-width was off by 38%.
    const pages = await pageSizes('geometry-a4-landscape');
    expect(pages).toHaveLength(1);
    expect(pages[0].width).toBeCloseTo(841.89, 0);
    expect(pages[0].height).toBeCloseTo(595.28, 0);
    expectFits(pages);
  });

  it('a custom geometry paper size no option table lists: 360 x 504 pt, and it fits', async () => {
    const pages = await pageSizes('geometry-custom');
    expect(pages[0].width).toBeCloseTo(360, 0);
    expect(pages[0].height).toBeCloseTo(504, 0);
    expectFits(pages);
  });

  it('mixed page sizes: each page keeps its own, and fit goes by the widest', async () => {
    const pages = await pageSizes('mixed-sizes');
    expect(pages).toHaveLength(2);
    expect(pages[0].width).toBeCloseTo(612, 0);
    expect(pages[1].width).toBeCloseTo(792, 0);
    expect(pages[1].height).toBeCloseTo(612, 0);
    expect(widestPage(pages)).toBeCloseTo(792, 0);
    expectFits(pages);

    const zoom = fitWidthZoom(pages, 900, ZOOM_RANGE)!;
    expect(pageCssSize(pages[0], zoom).width).toBeLessThan(pageCssSize(pages[1], zoom).width);
  });
});
