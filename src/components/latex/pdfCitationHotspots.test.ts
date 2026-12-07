import type { PDFDocumentProxy } from 'pdfjs-dist';
import { describe, expect, it, vi } from 'vitest';
import { scanPdfCitationHotspots } from './pdfCitationHotspots';

function page(annotations: unknown[], items: unknown[] = []) {
  return {
    getAnnotations: vi.fn(async () => annotations),
    getTextContent: vi.fn(async () => ({ items })),
    getViewport: () => ({ width: 400, height: 800, convertToViewportPoint: (x: number, y: number) => [x, 800 - y] }),
  };
}

function text(str: string, x: number, y: number, width: number) {
  return { str, transform: [10, 0, 0, 10, x, y], width, height: 10 };
}

describe('compiled PDF citation hotspots', () => {
  it('places hotspots from exact annotations and from a bibliography row with styled text runs', async () => {
    const citePage = page([
      { subtype: 'Link', dest: 'cite.0@paper-a', rect: [220, 656, 229, 664] },
      { subtype: 'Link', dest: 'cite.paper-b', rect: [245, 656, 249, 664] },
      { subtype: 'Link', dest: 'chapter.1', rect: [30, 50, 60, 63] },
      { subtype: 'Link', url: 'https://example.com/', rect: [10, 10, 35, 20] },
      { subtype: 'Link', dest: 'cite.paper-a', rect: [220, 656, 220, 664] },
    ]);
    const referencePage = page([], [
      text('References', 133.768, 657.235, 76),
      text('[1] Other item.', 133.768, 635.414, 74),
      text('[2] Jane Smith. An exact passage.', 133.768, 603.534, 193.734),
      text('Journal', 331.92, 603.534, 33.11),
      text(', 2024.', 365.03, 603.534, 28.77),
      text('Footer', 303, 89, 27),
    ]);
    const pdf = {
      numPages: 2,
      getPage: vi.fn(async (n: number) => [citePage, referencePage][n - 1]),
      getPageIndex: vi.fn(async () => 1),
      getDestinations: async () => new Map([
        ['cite.paper-a', [{ num: 15, gen: 0 }, { name: 'XYZ' }, 133.768, 617.537, null]],
        ['cite.paper-b', [{ num: 15, gen: 0 }, { name: 'XYZ' }, 133.768, 651.355, null]],
      ]),
    } as unknown as PDFDocumentProxy;

    const onPage = vi.fn();
    await expect(scanPdfCitationHotspots(pdf, new Set(['paper-a']), onPage, () => true)).resolves.toBe(true);
    expect(onPage).toHaveBeenCalledTimes(2);
    expect(onPage).toHaveBeenNthCalledWith(1, 0, [{
      kind: 'citation', key: 'paper-a', left: 0.55, top: 0.17, width: 0.0225, height: 0.01,
    }]);
    expect(onPage).toHaveBeenNthCalledWith(2, 1, [expect.objectContaining({ kind: 'reference', key: 'paper-a' })]);
    const [reference] = onPage.mock.calls[1][1];
    expect(reference.left).toBeCloseTo(133.768 / 400);
    expect(reference.width).toBeCloseTo((393.8 - 133.768) / 400);
    expect(reference.top).toBeCloseTo((800 - 603.534 - 8.5) / 800);
    expect(citePage.getTextContent).not.toHaveBeenCalled();
  });

  it('does not attach an anchor to a neighboring row when its position is ambiguous', async () => {
    const referencePage = page([], [text('[1] One', 134, 640, 50), text('[2] Two', 134, 628, 50)]);
    const pdf = {
      numPages: 1,
      getPage: vi.fn(async () => referencePage),
      getDestinations: async () => new Map([['cite.key', [0, { name: 'XYZ' }, 134, 649, null]]]),
    } as unknown as PDFDocumentProxy;
    const onPage = vi.fn();
    await expect(scanPdfCitationHotspots(pdf, new Set(['key']), onPage, () => true)).resolves.toBe(true);
    expect(onPage).not.toHaveBeenCalled();
  });

  it('ignores recognized links on a page superseded by another build', async () => {
    let current = true;
    const pdf = {
      numPages: 3,
      getPage: vi.fn(async () => {
        current = false;
        return page([{ subtype: 'Link', dest: 'cite.test', rect: [25, 40, 33, 52] }]);
      }),
      getDestinations: async () => new Map(),
    } as unknown as PDFDocumentProxy;
    const onPage = vi.fn();
    await expect(scanPdfCitationHotspots(pdf, new Set(['test']), onPage, () => current)).resolves.toBe(false);
    expect(onPage).not.toHaveBeenCalled();
    expect(pdf.getPage).toHaveBeenCalledTimes(1);
  });
});
