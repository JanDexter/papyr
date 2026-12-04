import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, cleanup, fireEvent } from '@testing-library/react';
import { createRef } from 'react';

const pdf = vi.hoisted(() => ({
  pages: [] as { width: number; height: number }[],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getDocument: null as unknown as import('vitest').Mock<(...args: unknown[]) => { promise: Promise<any> }>,
}));

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: (...args: unknown[]) => pdf.getDocument(...args),
}));
vi.mock('pdfjs-dist/build/pdf.worker.mjs?url', () => ({ default: '' }));
vi.mock('pdfjs-dist/web/pdf_viewer.css', () => ({}));

import { CompiledPDFViewer, type CompiledPDFViewerHandle } from './CompiledPDFViewer';
import { useAppStore } from '../store/useAppStore';
import { CSS_PX_PER_PT, pageTops } from './latex/previewGeometry';

const LETTER = { width: 612, height: 792 };
const PROJECT = { id: 'proj-sync', name: 'Sync', rootFile: 'main.tex', bibFile: 'refs.bib', createdAt: '2024-01-01' };

function makeDoc(sizes: { width: number; height: number }[]) {
  return {
    numPages: sizes.length,
    destroy: vi.fn(),
    getPage: vi.fn(async (n: number) => ({
      getViewport: ({ scale }: { scale: number }) => ({
        width: sizes[n - 1].width * scale,
        height: sizes[n - 1].height * scale,
        scale,
      }),
      render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
    })),
  };
}

beforeEach(() => {
  pdf.pages = [LETTER, LETTER];
  pdf.getDocument = vi.fn(() => ({ promise: Promise.resolve(makeDoc(pdf.pages)) }));
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({})) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  URL.revokeObjectURL = vi.fn() as unknown as typeof URL.revokeObjectURL;
  useAppStore.setState({
    activeTexProject: PROJECT,
    compiledPdfBlobUrl: 'blob:papyr-synctex/1',
    compiledPdfProjectId: PROJECT.id,
    lastCompileContentHash: 'h1',
    isCompiling: false,
    previewZoom: 100,
    zoomMode: 'manual',
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function settle(ms = 30) {
  await act(async () => { await new Promise(r => setTimeout(r, ms)); });
}

describe('CompiledPDFViewer SyncTeX integration (#2)', () => {
  it('fires onInverseSearch with 1-based page and PDF points on double-click and Ctrl+click', async () => {
    const onInverseSearch = vi.fn();
    render(
      <CompiledPDFViewer onInverseSearch={onInverseSearch}>
        <div>placeholder</div>
      </CompiledPDFViewer>,
    );
    await settle();

    const page2 = document.querySelector('[data-page-number="2"]') as HTMLElement;
    expect(page2).not.toBeNull();
    vi.spyOn(page2, 'getBoundingClientRect').mockReturnValue({
      left: 50, top: 100, right: 866, bottom: 1156, width: 816, height: 1056, x: 50, y: 100, toJSON: () => ({}),
    });

    // Plain single click does NOT trigger inverse search.
    fireEvent.click(page2, { clientX: 146, clientY: 260 });
    expect(onInverseSearch).not.toHaveBeenCalled();

    // Double-click converts (96 CSS px, 160 CSS px) at 100% zoom -> (72 pt, 120 pt).
    fireEvent.doubleClick(page2, { clientX: 50 + 72 * CSS_PX_PER_PT, clientY: 100 + 120 * CSS_PX_PER_PT });
    expect(onInverseSearch).toHaveBeenCalledTimes(1);
    const [page, xPt, yPt] = onInverseSearch.mock.calls[0];
    expect(page).toBe(2);
    expect(xPt).toBeCloseTo(72, 3);
    expect(yPt).toBeCloseTo(120, 3);

    // Ctrl+click also triggers inverse search.
    fireEvent.click(page2, { clientX: 50 + 100 * CSS_PX_PER_PT, clientY: 100 + 200 * CSS_PX_PER_PT, ctrlKey: true });
    expect(onInverseSearch).toHaveBeenCalledTimes(2);
    expect(onInverseSearch.mock.calls[1][0]).toBe(2);
    expect(onInverseSearch.mock.calls[1][1]).toBeCloseTo(100, 3);
    expect(onInverseSearch.mock.calls[1][2]).toBeCloseTo(200, 3);
  });

  it('scrolls to target location and shows a temporary highlight box on scrollToLocation', async () => {
    const ref = createRef<CompiledPDFViewerHandle>();
    render(
      <CompiledPDFViewer ref={ref}>
        <div>placeholder</div>
      </CompiledPDFViewer>,
    );
    await settle();

    const scroller = screen.getByTestId('pdf-scroll');
    Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true });

    let ok = false;
    act(() => {
      ok = ref.current!.scrollToLocation({ page: 2, x: 72, y: 150, width: 240, height: 14 });
    });

    expect(ok).toBe(true);
    const expectedTargetTop = pageTops(pdf.pages, 100)[1] + 150 * CSS_PX_PER_PT;
    expect(scroller.scrollTop).toBe(Math.round(expectedTargetTop - 600 / 3));
    expect(screen.getByText('2 / 2')).toBeInTheDocument();

    const highlight = screen.getByTestId('synctex-highlight');
    expect(highlight.style.left).toBe(`${72 * CSS_PX_PER_PT}px`);
    expect(highlight.style.top).toBe(`${150 * CSS_PX_PER_PT}px`);

    // Out-of-range page returns false cleanly.
    expect(ref.current!.scrollToLocation({ page: 9, x: 0, y: 0, width: 10, height: 10 })).toBe(false);
  });
});
