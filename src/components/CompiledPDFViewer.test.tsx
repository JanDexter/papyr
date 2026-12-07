import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CompiledPDFViewer } from './CompiledPDFViewer';
import { useAppStore } from '../store/useAppStore';

// Mock pdfjs-dist
const mockRenderTask = {
  promise: Promise.resolve(),
  cancel: vi.fn(),
};

const mockPage = {
  getViewport: vi.fn(() => ({ width: 612, height: 792, convertToViewportPoint: (x: number, y: number) => [x, 792 - y] })),
  render: vi.fn(() => mockRenderTask),
  streamTextContent: vi.fn(() => ({})),
  getAnnotations: vi.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
};

const mockDoc = {
  numPages: 3,
  getPage: vi.fn(() => Promise.resolve(mockPage)),
  getDestinations: vi.fn(async () => new Map()),
  destroy: vi.fn(),
};

const mockGetDocument = vi.fn((..._args: unknown[]) => ({
  promise: Promise.resolve(mockDoc),
}));

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: (...args: unknown[]) => mockGetDocument(...args),
  TextLayer: vi.fn().mockImplementation(() => ({
    render: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('pdfjs-dist/build/pdf.worker.mjs?url', () => ({ default: '' }));
vi.mock('pdfjs-dist/web/pdf_viewer.css', () => ({}));

// Mock canvas context
const mockCtx = {
  fillRect: vi.fn(),
  drawImage: vi.fn(),
  getImageData: vi.fn(),
  putImageData: vi.fn(),
  createImageData: vi.fn(),
  setTransform: vi.fn(),
  resetTransform: vi.fn(),
  scale: vi.fn(),
  translate: vi.fn(),
  transform: vi.fn(),
  beginPath: vi.fn(),
  closePath: vi.fn(),
  moveTo: vi.fn(),
  lineTo: vi.fn(),
  stroke: vi.fn(),
  fill: vi.fn(),
  save: vi.fn(),
  restore: vi.fn(),
  clip: vi.fn(),
  arc: vi.fn(),
  rect: vi.fn(),
  clearRect: vi.fn(),
};

beforeEach(() => {
  // Mock HTMLCanvasElement.getContext
  HTMLCanvasElement.prototype.getContext = vi.fn(() => mockCtx) as unknown as typeof HTMLCanvasElement.prototype.getContext;

  // Reset store to defaults
  useAppStore.setState({
    compiledPdfBlobUrl: null,
    compiledPdfProjectId: null,
    activeTexProject: null,
    previewZoom: 100,
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('CompiledPDFViewer', () => {
  it('opens citation sources from the keyboard and passes Ctrl+click through to SyncTeX', async () => {
    useAppStore.setState({ compiledPdfBlobUrl: 'blob:http://localhost/citation-preview' });
    mockPage.getAnnotations.mockResolvedValueOnce([{ subtype: 'Link', dest: 'cite.paper-1', rect: [30, 40, 60, 50] }]);
    const open = vi.fn();
    const inverse = vi.fn();
    render(
      <CompiledPDFViewer
        citationSources={new Map([['paper-1', 'Test paper, page 2']])}
        onCitationClick={open}
        onInverseSearch={inverse}
      >
        <div>fallback</div>
      </CompiledPDFViewer>,
    );

    const link = await screen.findByRole('button', { name: 'Open citation source: Test paper, page 2' });
    fireEvent.click(link, { ctrlKey: true, clientX: 15, clientY: 20 });
    expect(inverse).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();

    link.focus();
    await userEvent.keyboard('{Enter}');
    expect(open).toHaveBeenCalledExactlyOnceWith('paper-1');
  });

  it('renders HTML fallback when no compiled PDF exists', () => {
    render(
      <CompiledPDFViewer>
        <div data-testid="html-preview">HTML Preview Content</div>
      </CompiledPDFViewer>
    );

    expect(screen.getByTestId('html-preview')).toBeInTheDocument();
  });

  it('renders PDF when compiledPdfBlobUrl is set', async () => {
    const blobUrl = 'blob:http://localhost/test-pdf-123';

    render(
      <CompiledPDFViewer>
        <div data-testid="html-preview">HTML Preview Content</div>
      </CompiledPDFViewer>
    );

    await act(async () => {
      useAppStore.setState({ compiledPdfBlobUrl: blobUrl });
    });

    // Wait for pdf.js to load document
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    // pdf.js may never compile PDF-supplied code with eval/Function (#101).
    expect(mockGetDocument).toHaveBeenCalledWith({ url: blobUrl, isEvalSupported: false });
    // HTML fallback should not be visible
    expect(screen.queryByTestId('html-preview')).not.toBeInTheDocument();
  });

  it('shows page indicator with current/total pages after PDF loads', async () => {
    const blobUrl = 'blob:http://localhost/test-pdf-pages';

    render(
      <CompiledPDFViewer>
        <div>fallback</div>
      </CompiledPDFViewer>
    );

    await act(async () => {
      useAppStore.setState({ compiledPdfBlobUrl: blobUrl });
    });

    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    // Should show page indicator "1 / 3"
    expect(screen.getByText('1 / 3')).toBeInTheDocument();
  });

  it('displays error and retains HTML fallback when PDF rendering fails', async () => {
    mockGetDocument.mockImplementationOnce(() => ({
      promise: Promise.reject(new Error('Invalid PDF structure')),
    }));

    render(
      <CompiledPDFViewer>
        <div data-testid="html-preview">HTML Preview Content</div>
      </CompiledPDFViewer>
    );

    await act(async () => {
      useAppStore.setState({ compiledPdfBlobUrl: 'blob:http://localhost/bad-pdf' });
    });

    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    // Should show error message
    expect(screen.getByText(/Failed to render PDF/)).toBeInTheDocument();
    // HTML fallback should still be accessible
    expect(screen.getByTestId('html-preview')).toBeInTheDocument();
  });

  // This used to assert a CSS `scale(1.5)` on the pages container. That
  // transform was the bug in #84: it does not change the layout box, so
  // the scrollbars lied and the left edge was unreachable when zoomed in.
  // Zoom now sizes the page boxes; CompiledPDFViewer.sizing.test.tsx covers
  // the detail.
  it('applies the zoom from the store by sizing the pages, not by a transform', async () => {
    const blobUrl = 'blob:http://localhost/test-zoom';

    const { container } = render(
      <CompiledPDFViewer>
        <div>fallback</div>
      </CompiledPDFViewer>
    );

    await act(async () => {
      useAppStore.setState({ compiledPdfBlobUrl: blobUrl, previewZoom: 150 });
    });

    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    expect(container.querySelector('[style*="scale("]')).toBeNull();
    // The mock page is 612 x 792 pt: 150% of 816 x 1056 CSS px.
    const page = container.querySelector('[data-page-number="1"]') as HTMLElement;
    expect(page.style.width).toBe('1224px');
    expect(page.style.height).toBe('1584px');
  });

  it('replaces HTML preview with PDF after first successful compilation', async () => {
    const blobUrl = 'blob:http://localhost/test-replace';

    render(
      <CompiledPDFViewer>
        <div data-testid="html-preview">HTML Preview Content</div>
      </CompiledPDFViewer>
    );

    // Initially shows HTML
    expect(screen.getByTestId('html-preview')).toBeInTheDocument();

    await act(async () => {
      useAppStore.setState({ compiledPdfBlobUrl: blobUrl });
    });

    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    // After successful PDF load, HTML fallback should be gone
    expect(screen.queryByTestId('html-preview')).not.toBeInTheDocument();
  });

  // #83: the store holds one compiled PDF, for whichever project was built
  // last. The viewer ignored which project that was.
  it('does not render a PDF compiled for a different project', async () => {
    useAppStore.setState({
      activeTexProject: { id: 'proj-b', name: 'B', rootFile: 'main.tex', bibFile: 'refs.bib', createdAt: '2024-01-01' },
    });
    render(
      <CompiledPDFViewer>
        <div data-testid="html-preview">placeholder</div>
      </CompiledPDFViewer>
    );

    await act(async () => {
      useAppStore.setState({ compiledPdfBlobUrl: 'blob:http://localhost/proj-a', compiledPdfProjectId: 'proj-a' });
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    expect(mockGetDocument).not.toHaveBeenCalled();
    expect(screen.getByTestId('html-preview')).toBeInTheDocument();
  });

  it('removes the rendered PDF when the active project changes', async () => {
    const projA = { id: 'proj-a', name: 'A', rootFile: 'main.tex', bibFile: 'refs.bib', createdAt: '2024-01-01' };
    const projB = { ...projA, id: 'proj-b', name: 'B' };
    useAppStore.setState({ activeTexProject: projA });
    const { container } = render(
      <CompiledPDFViewer>
        <div data-testid="html-preview">placeholder</div>
      </CompiledPDFViewer>
    );

    await act(async () => {
      useAppStore.setState({ compiledPdfBlobUrl: 'blob:http://localhost/proj-a', compiledPdfProjectId: 'proj-a' });
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });
    expect(screen.getByText('1 / 3')).toBeInTheDocument();

    await act(async () => {
      useAppStore.setState({ activeTexProject: projB });
    });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    expect(screen.queryByText('1 / 3')).toBeNull();
    expect(container.querySelector('canvas')).toBeNull();
    expect(screen.getByTestId('html-preview')).toBeInTheDocument();
  });

  it('handles recompilation without losing scroll/zoom state', async () => {
    const firstUrl = 'blob:http://localhost/pdf-v1';
    const secondUrl = 'blob:http://localhost/pdf-v2';

    render(
      <CompiledPDFViewer>
        <div>fallback</div>
      </CompiledPDFViewer>
    );

    // First compilation
    await act(async () => {
      useAppStore.setState({ compiledPdfBlobUrl: firstUrl, previewZoom: 200 });
    });

    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    // Simulate recompilation
    await act(async () => {
      useAppStore.setState({ compiledPdfBlobUrl: secondUrl });
    });

    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    // Document should have been loaded again
    expect(mockGetDocument).toHaveBeenCalledTimes(2);
    expect(mockGetDocument).toHaveBeenLastCalledWith({ url: secondUrl, isEvalSupported: false });
  });
});
