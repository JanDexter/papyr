import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, cleanup, fireEvent } from '@testing-library/react';
import { createRef } from 'react';
import { getLocalRenderProfile } from '../lib/pdfRenderConfig';

/**
 * #84: preview sizing, zoom, scrolling and rendering cost.
 *
 * pdf.js is mocked: jsdom has no canvas to rasterise into. Page sizes come
 * from the mock's viewports, in points, which is the only place the viewer
 * is allowed to get them from. jsdom also has no layout, so the pane width
 * is supplied through `clientWidth` and scrolling is checked through the
 * element sizes and `scrollTop` the viewer sets, not through real overflow.
 */

interface FakeTask {
  page: number;
  scale: number;
  transform: number[] | undefined;
  canvas: HTMLCanvasElement;
  cancel: ReturnType<typeof vi.fn>;
  resolve: () => void;
  settled: boolean;
}

const pdf = vi.hoisted(() => ({
  /** Page sizes, in points, of the document the next getDocument returns. */
  pages: [] as { width: number; height: number }[],
  /** Every page.render call, in order. */
  tasks: [] as unknown[],
  /** When false, renders stay pending until a test resolves them. */
  autoResolve: true,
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
import { useAppStore, PREVIEW_ZOOM_RANGE } from '../store/useAppStore';
import {
  CSS_PX_PER_PT, PREVIEW_PADDING, pageCssSize, pageTops, scrollForAnchor,
} from './latex/previewGeometry';

const tasks = () => pdf.tasks as FakeTask[];

const LETTER = { width: 612, height: 792 };
const A4_LANDSCAPE = { width: 841.89, height: 595.276 };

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
      render: ({ canvas, viewport, transform }: {
        canvas: HTMLCanvasElement; viewport: { scale: number }; transform?: number[];
      }) => {
        let resolve!: () => void;
        let reject!: (e: unknown) => void;
        const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
        promise.catch(() => {});
        const task: FakeTask = {
          page: n,
          scale: viewport.scale,
          transform,
          canvas,
          settled: false,
          resolve: () => { task.settled = true; resolve(); },
          cancel: vi.fn(() => {
            task.settled = true;
            reject(Object.assign(new Error('Rendering cancelled, page ' + n), { name: 'RenderingCancelledException' }));
          }),
        };
        pdf.tasks.push(task);
        if (pdf.autoResolve) task.resolve();
        return { promise, cancel: task.cancel };
      },
    })),
  };
}

/** A controllable stand-in for IntersectionObserver. */
class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  observed = new Set<Element>();
  disconnected = false;
  constructor(
    public callback: IntersectionObserverCallback,
    public options?: IntersectionObserverInit,
  ) {
    FakeIntersectionObserver.instances.push(this);
  }
  observe(el: Element) { this.observed.add(el); }
  unobserve(el: Element) { this.observed.delete(el); }
  disconnect() { this.disconnected = true; this.observed.clear(); }
  takeRecords() { return []; }
}

function currentObserver(): FakeIntersectionObserver {
  const live = FakeIntersectionObserver.instances.filter(o => !o.disconnected);
  return live[live.length - 1];
}

function pageEl(n: number): HTMLElement {
  return document.querySelector(`[data-page-number="${n}"]`) as HTMLElement;
}

/** Reports pages as inside (or outside) the observer's render margin. */
async function setNearViewport(pageNumbers: number[], isIntersecting = true) {
  const observer = currentObserver();
  await act(async () => {
    observer.callback(
      pageNumbers.map(n => ({ target: pageEl(n), isIntersecting }) as unknown as IntersectionObserverEntry),
      observer as unknown as IntersectionObserver,
    );
  });
  await settle(0);
}

async function settle(ms = 20) {
  await act(async () => { await new Promise(r => setTimeout(r, ms)); });
}

/** Longer than the viewer's zoom re-render debounce. */
const AFTER_DEBOUNCE = 220;

let paneWidth = 880;
let urlCounter = 0;

async function showPdf(sizes: { width: number; height: number }[], projectId = 'proj-a') {
  pdf.pages = sizes;
  await act(async () => {
    useAppStore.getState().setCompiledPdf(`blob:papyr-test/${++urlCounter}`, projectId, `hash-${urlCounter}`);
  });
  await settle();
}

function scroller(): HTMLElement {
  return screen.getByTestId('pdf-scroll');
}

async function scrollTo(top: number) {
  const el = scroller();
  await act(async () => {
    el.scrollTop = top;
    fireEvent.scroll(el);
  });
}

const PROJECT_A = { id: 'proj-a', name: 'A', rootFile: 'main.tex', bibFile: 'refs.bib', createdAt: '2024-01-01' };

function mount(props: { showingLastGoodBuild?: boolean } = {}) {
  const ref = createRef<CompiledPDFViewerHandle>();
  const utils = render(
    <CompiledPDFViewer ref={ref} {...props}>
      <div data-testid="placeholder">placeholder</div>
    </CompiledPDFViewer>,
  );
  return { ref, ...utils };
}

beforeEach(() => {
  pdf.pages = [];
  pdf.tasks = [];
  pdf.autoResolve = true;
  pdf.getDocument = vi.fn(() => ({ promise: Promise.resolve(makeDoc(pdf.pages)) }));
  FakeIntersectionObserver.instances = [];
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({})) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  URL.revokeObjectURL = vi.fn() as unknown as typeof URL.revokeObjectURL;
  paneWidth = 880;
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => paneWidth);
  Object.defineProperty(window, 'devicePixelRatio', { value: 1, configurable: true, writable: true });
  useAppStore.setState({
    activeTexProject: PROJECT_A,
    compiledPdfBlobUrl: null,
    compiledPdfProjectId: null,
    lastCompileContentHash: null,
    isCompiling: false,
    previewZoom: 100,
    zoomMode: 'manual',
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('page sizes come from the PDF', () => {
  it('sizes each page from its own viewport, at 4/3 CSS px per point', async () => {
    mount();
    await showPdf([LETTER, LETTER]);

    for (const n of [1, 2]) {
      expect(pageEl(n).style.width).toBe('816px');
      expect(pageEl(n).style.height).toBe('1056px');
    }
  });

  it('gives each page of a mixed-size document its own box', async () => {
    mount();
    await showPdf([LETTER, { width: 792, height: 612 }]);

    expect(pageEl(1).style.width).toBe('816px');
    expect(pageEl(2).style.width).toBe('1056px');
    expect(pageEl(2).style.height).toBe('816px');
  });

  it('asks pdf.js for the unscaled viewport rather than reading any source text', async () => {
    mount();
    useAppStore.setState({ compiledContentText: '\\documentclass[a5paper]{article}' });
    await showPdf([A4_LANDSCAPE]);

    // An a5paper class option in the source changes nothing: the page is
    // what the PDF says it is.
    expect(pageEl(1).style.width).toBe(`${pageCssSize(A4_LANDSCAPE, 100).width}px`);
    expect(pageEl(1).style.height).toBe(`${pageCssSize(A4_LANDSCAPE, 100).height}px`);
  });
});

describe('zoom re-renders instead of transforming', () => {
  it('resizes every page box with the zoom, with no CSS transform anywhere', async () => {
    const { container } = mount();
    await showPdf([LETTER, LETTER, LETTER]);

    await act(async () => { useAppStore.getState().setPreviewZoom(250); });

    for (const n of [1, 2, 3]) {
      expect(pageEl(n).style.width).toBe('2040px');
      expect(pageEl(n).style.height).toBe('2640px');
    }
    expect(scroller().style.transform).toBe('');
    expect(screen.getByTestId('pdf-pages').style.transform).toBe('');
    expect(container.querySelector('[style*="scale("]')).toBeNull();
  });

  it('shrinks the scroll content at 50%, leaving no blank tail', async () => {
    mount();
    await showPdf([LETTER, LETTER]);
    await act(async () => { useAppStore.getState().setPreviewZoom(50); });

    expect(pageEl(1).style.height).toBe('528px');
    expect(pageEl(2).style.height).toBe('528px');
    // The last page carries no bottom margin; only the stack's padding
    // follows it.
    expect(pageEl(2).style.marginBottom).toBe('0px');
    expect(screen.getByTestId('pdf-pages').style.padding).toBe(`${PREVIEW_PADDING}px`);
  });

  it('lays the stack out so a page wider than the pane scrolls to its left edge', async () => {
    mount();
    await showPdf([LETTER]);
    await act(async () => { useAppStore.getState().setPreviewZoom(300); });

    // The bug was a centred flex container with a transform: the overflow
    // went off to the left, where scrollLeft cannot reach. Auto margins on
    // a block collapse to zero when the content is wider than the pane, so
    // the page starts at the scroll origin.
    const scroll = scroller();
    const stack = screen.getByTestId('pdf-pages');
    expect(scroll.style.display).toBe('block');
    expect(scroll.style.justifyContent).toBe('');
    expect(scroll.style.overflow).toBe('auto');
    expect(stack.style.width).toBe('max-content');
    expect(stack.style.margin).toBe('0px auto');
    expect(pageEl(1).style.width).toBe('2448px');
  });

  it('renders at zoom x 4/3 with the backing store scaled by devicePixelRatio', async () => {
    window.devicePixelRatio = 2;
    useAppStore.setState({ previewZoom: 150 });
    mount();
    await showPdf([LETTER]);
    await setNearViewport([1]);

    const task = tasks()[0];
    expect(task.scale).toBeCloseTo(1.5 * CSS_PX_PER_PT, 10);
    expect(task.transform).toEqual([2, 0, 0, 2, 0, 0]);
    expect(task.canvas.width).toBe(1224 * 2);
    expect(task.canvas.height).toBe(1584 * 2);

    const canvas = pageEl(1).querySelector('canvas')!;
    expect(canvas).toBe(task.canvas);
    // The canvas fills its page box; the box carries the CSS size.
    expect(canvas.style.width).toBe('100%');
    expect(canvas.style.height).toBe('100%');
  });

  it('passes no transform at devicePixelRatio 1', async () => {
    mount();
    await showPdf([LETTER]);
    await setNearViewport([1]);
    expect(tasks()[0].transform).toBeUndefined();
    expect(tasks()[0].canvas.width).toBe(816);
  });

  it('re-renders a visible page at the new scale after a zoom change', async () => {
    mount();
    await showPdf([LETTER]);
    await setNearViewport([1]);
    expect(tasks()).toHaveLength(1);

    await act(async () => { useAppStore.getState().setPreviewZoom(200); });
    await settle(AFTER_DEBOUNCE);

    expect(tasks()).toHaveLength(2);
    expect(tasks()[1].scale).toBeCloseTo(2 * CSS_PX_PER_PT, 10);
    expect(pageEl(1).querySelector('canvas')).toBe(tasks()[1].canvas);
  });

  it('debounces re-rendering during rapid zoom: one render at the final scale', async () => {
    mount();
    await showPdf([LETTER]);
    await setNearViewport([1]);

    for (const zoom of [110, 120, 130, 140, 150]) {
      await act(async () => { useAppStore.getState().setPreviewZoom(zoom); });
      await settle(10);
    }
    // The boxes follow at once; the canvases wait.
    expect(pageEl(1).style.width).toBe('1224px');
    expect(tasks()).toHaveLength(1);

    await settle(AFTER_DEBOUNCE);
    expect(tasks()).toHaveLength(2);
    expect(tasks()[1].scale).toBeCloseTo(1.5 * CSS_PX_PER_PT, 10);
  });

  it('cancels an in-flight render the moment the zoom makes it stale', async () => {
    pdf.autoResolve = false;
    mount();
    await showPdf([LETTER]);
    await setNearViewport([1]);
    expect(tasks()).toHaveLength(1);
    expect(tasks()[0].cancel).not.toHaveBeenCalled();

    await act(async () => { useAppStore.getState().setPreviewZoom(180); });
    expect(tasks()[0].cancel).toHaveBeenCalledTimes(1);

    await settle(AFTER_DEBOUNCE);
    expect(tasks()).toHaveLength(2);
    expect(tasks()[1].scale).toBeCloseTo(1.8 * CSS_PX_PER_PT, 10);
    // A cancelled render is routine, not something to show the user.
    expect(screen.queryByText(/Failed to render PDF/)).toBeNull();
  });
});

describe('lazy rendering', () => {
  const HUNDRED = Array.from({ length: 100 }, () => LETTER);

  it('renders nothing until a page is near the viewport, but sizes every placeholder', async () => {
    mount();
    await showPdf(HUNDRED);

    expect(tasks()).toHaveLength(0);
    expect(document.querySelectorAll('[data-page-number]')).toHaveLength(100);
    expect(document.querySelectorAll('canvas')).toHaveLength(0);
    // Placeholders hold the real size, so the scrollbar is honest from the start.
    expect(pageEl(100).style.height).toBe('1056px');
    expect(screen.getByText('1 / 100')).toBeInTheDocument();
  });

  it('watches the pages against the scroll container with about two viewports of margin', async () => {
    mount();
    await showPdf(HUNDRED);

    const observer = currentObserver();
    expect(observer.options?.root).toBe(scroller());
    expect(observer.options?.rootMargin).toBe('200% 0px');
    expect(observer.observed.size).toBe(100);
  });

  it('renders only the pages reported near the viewport', async () => {
    mount();
    await showPdf(HUNDRED);
    await setNearViewport([1, 2, 3]);

    expect(tasks().map(t => t.page).sort()).toEqual([1, 2, 3]);
    expect(document.querySelectorAll('canvas')).toHaveLength(3);
    expect(pageEl(50).querySelector('canvas')).toBeNull();
  });

  it('caps concurrent renders to the local hardware profile', async () => {
    const cap = getLocalRenderProfile().maxConcurrentRenders;
    expect(cap).toBeGreaterThanOrEqual(2);
    expect(cap).toBeLessThanOrEqual(4);

    pdf.autoResolve = false;
    mount();
    await showPdf(HUNDRED);
    await setNearViewport([1, 2, 3, 4, 5, 6]);

    const running = () => tasks().filter(t => !t.settled).length;
    expect(tasks()).toHaveLength(cap);
    expect(running()).toBe(cap);

    await act(async () => { tasks()[0].resolve(); });
    await settle(0);
    expect(tasks()).toHaveLength(cap + 1);
    expect(running()).toBe(cap);

    // Drain the rest: every page gets rendered without exceeding the cap.
    for (let i = 1; i < 6; i++) {
      await act(async () => { tasks()[i].resolve(); });
      await settle(0);
      expect(running()).toBeLessThanOrEqual(cap);
    }
    expect(tasks().map(t => t.page).sort()).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('drops the canvas and cancels the render of a page that scrolls far away', async () => {
    pdf.autoResolve = false;
    mount();
    await showPdf(HUNDRED);
    await setNearViewport([1, 2]);
    await act(async () => { tasks()[0].resolve(); });
    await settle(0);
    expect(pageEl(1).querySelector('canvas')).not.toBeNull();

    await setNearViewport([1, 2], false);

    expect(pageEl(1).querySelector('canvas')).toBeNull();
    expect(tasks()[1].cancel).toHaveBeenCalled();
    // Still a correctly sized placeholder.
    expect(pageEl(1).style.height).toBe('1056px');
  });

  it('renders a page again when it comes back', async () => {
    mount();
    await showPdf(HUNDRED);
    await setNearViewport([7]);
    await setNearViewport([7], false);
    await setNearViewport([7]);

    expect(tasks().filter(t => t.page === 7)).toHaveLength(2);
    expect(pageEl(7).querySelector('canvas')).not.toBeNull();
  });

  it('renders every page when the platform has no IntersectionObserver', async () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    mount();
    await showPdf([LETTER, LETTER, LETTER]);
    await settle();

    expect(tasks().map(t => t.page).sort()).toEqual([1, 2, 3]);
  });
});

describe('fit to width', () => {
  it('fits a letter page to the pane minus its padding, within a pixel', async () => {
    paneWidth = 743;
    const { ref } = mount();
    await showPdf([LETTER]);

    let fitted = false;
    await act(async () => { fitted = ref.current!.fitToWidth(); });

    expect(fitted).toBe(true);
    const width = parseInt(pageEl(1).style.width, 10);
    expect(Math.abs(width - (743 - 2 * PREVIEW_PADDING))).toBeLessThanOrEqual(1);
    expect(width).toBeLessThanOrEqual(743 - 2 * PREVIEW_PADDING);
  });

  it('is not 1.5x too wide: 816 px of room for a letter page is 100%', async () => {
    paneWidth = 816 + 2 * PREVIEW_PADDING;
    const { ref } = mount();
    await showPdf([LETTER]);
    await act(async () => { ref.current!.fitToWidth(); });

    expect(useAppStore.getState().previewZoom).toBeCloseTo(100, 1);
    expect(pageEl(1).style.width).toBe('816px');
  });

  it('fits a landscape A4 page whose size the source never mentions', async () => {
    paneWidth = 1000;
    const { ref } = mount();
    await showPdf([A4_LANDSCAPE]);
    await act(async () => { ref.current!.fitToWidth(); });

    const width = parseInt(pageEl(1).style.width, 10);
    expect(Math.abs(width - (1000 - 2 * PREVIEW_PADDING))).toBeLessThanOrEqual(1);
  });

  it('goes by the widest page', async () => {
    paneWidth = 900;
    const { ref } = mount();
    await showPdf([LETTER, { width: 792, height: 612 }]);
    await act(async () => { ref.current!.fitToWidth(); });

    expect(Math.abs(parseInt(pageEl(2).style.width, 10) - (900 - 2 * PREVIEW_PADDING))).toBeLessThanOrEqual(1);
    expect(parseInt(pageEl(1).style.width, 10)).toBeLessThan(parseInt(pageEl(2).style.width, 10));
  });

  it('fits as soon as the document loads when the zoom mode is fit', async () => {
    paneWidth = 700;
    useAppStore.setState({ zoomMode: 'fit', previewZoom: 100 });
    mount();
    await showPdf([LETTER]);

    expect(Math.abs(parseInt(pageEl(1).style.width, 10) - (700 - 2 * PREVIEW_PADDING))).toBeLessThanOrEqual(1);
    expect(useAppStore.getState().zoomMode).toBe('fit');
  });

  it('refits when a recompile changes the page size', async () => {
    paneWidth = 1000;
    useAppStore.setState({ zoomMode: 'fit' });
    mount();
    await showPdf([LETTER]);
    const before = useAppStore.getState().previewZoom;

    await showPdf([A4_LANDSCAPE]);

    expect(useAppStore.getState().previewZoom).toBeLessThan(before);
    expect(Math.abs(parseInt(pageEl(1).style.width, 10) - (1000 - 2 * PREVIEW_PADDING))).toBeLessThanOrEqual(1);
  });

  it('leaves a manual zoom alone when the document loads', async () => {
    paneWidth = 700;
    useAppStore.setState({ zoomMode: 'manual', previewZoom: 135 });
    mount();
    await showPdf([LETTER]);

    expect(useAppStore.getState().previewZoom).toBe(135);
  });

  it('does not delay the first render behind the zoom debounce after fitting', async () => {
    paneWidth = 700;
    useAppStore.setState({ zoomMode: 'fit', previewZoom: 100 });
    mount();
    await showPdf([LETTER]);
    await setNearViewport([1]);

    expect(tasks()).toHaveLength(1);
    expect(tasks()[0].scale).toBeCloseTo((useAppStore.getState().previewZoom / 100) * CSS_PX_PER_PT, 10);
  });

  it('declines while the pane is hidden or there is no document', async () => {
    const { ref } = mount();
    expect(ref.current!.fitToWidth()).toBe(false);

    await showPdf([LETTER]);
    paneWidth = 0; // display: none in code-only mode
    useAppStore.setState({ previewZoom: 120 });
    let fitted = true;
    await act(async () => { fitted = ref.current!.fitToWidth(); });
    expect(fitted).toBe(false);
    expect(useAppStore.getState().previewZoom).toBe(120);
  });
});

describe('refitting when the pane changes width', () => {
  // The pane's width changes without a window resize when a sidebar is
  // toggled or a layout transition runs, so the viewer watches its own box.
  class FakeResizeObserver {
    static instances: FakeResizeObserver[] = [];
    constructor(public callback: ResizeObserverCallback) { FakeResizeObserver.instances.push(this); }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  const AFTER_RESIZE_DEBOUNCE = 200;

  async function paneBecomes(width: number) {
    paneWidth = width;
    await act(async () => {
      for (const o of FakeResizeObserver.instances) o.callback([], o as unknown as ResizeObserver);
    });
  }

  beforeEach(() => {
    FakeResizeObserver.instances = [];
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  });
  afterEach(() => { document.body.classList.remove('is-resizing'); });

  it('refits in fit mode once the width has settled', async () => {
    useAppStore.setState({ zoomMode: 'fit' });
    mount();
    await showPdf([LETTER]);
    expect(pageEl(1).style.width).toBe('816px');

    await paneBecomes(700);
    // Not on the spot: a transition reports many widths on the way.
    expect(pageEl(1).style.width).toBe('816px');
    await settle(AFTER_RESIZE_DEBOUNCE);
    expect(Math.abs(parseInt(pageEl(1).style.width, 10) - (700 - 2 * PREVIEW_PADDING))).toBeLessThanOrEqual(1);
  });

  it('leaves a manual zoom alone', async () => {
    useAppStore.setState({ zoomMode: 'manual', previewZoom: 140 });
    mount();
    await showPdf([LETTER]);
    await paneBecomes(700);
    await settle(AFTER_RESIZE_DEBOUNCE);
    expect(useAppStore.getState().previewZoom).toBe(140);
  });

  it('does not refit while a divider is being dragged', async () => {
    // The Resizer marks the body during a drag and refits once on release,
    // through its onCommit; recomputing on every move made dragging stutter.
    useAppStore.setState({ zoomMode: 'fit' });
    mount();
    await showPdf([LETTER]);
    const before = useAppStore.getState().previewZoom;

    document.body.classList.add('is-resizing');
    await paneBecomes(700);
    await settle(AFTER_RESIZE_DEBOUNCE);
    expect(useAppStore.getState().previewZoom).toBe(before);
  });

  it('ignores a notification that did not change the width', async () => {
    useAppStore.setState({ zoomMode: 'fit' });
    mount();
    await showPdf([LETTER]);
    const setZoom = vi.spyOn(useAppStore.getState(), 'setPreviewZoom');
    await paneBecomes(880);
    await settle(AFTER_RESIZE_DEBOUNCE);
    expect(setZoom).not.toHaveBeenCalled();
  });

  it('reserves the scrollbar gutter so fitting cannot flip the scrollbar and loop', async () => {
    mount();
    await showPdf([LETTER]);
    expect(scroller().style.scrollbarGutter).toBe('stable');
  });
});

describe('reading position', () => {
  const TEN = Array.from({ length: 10 }, () => LETTER);

  it('keeps the same page and offset across a zoom change', async () => {
    mount();
    await showPdf(TEN);
    const start = pageTops(TEN, 100)[3] + 0.25 * 1056;
    await scrollTo(start);
    expect(screen.getByText('4 / 10')).toBeInTheDocument();

    await act(async () => { useAppStore.getState().setPreviewZoom(200); });

    const expected = scrollForAnchor({ page: 3, fraction: 0.25, lead: 0 }, TEN, 200);
    expect(scroller().scrollTop).toBe(expected);
    expect(expected).not.toBe(start);
    expect(screen.getByText('4 / 10')).toBeInTheDocument();
  });

  it('keeps the same page in view across a recompile', async () => {
    mount();
    await showPdf(TEN);
    await scrollTo(pageTops(TEN, 100)[5] + 0.5 * 1056);
    expect(screen.getByText('7 / 10')).toBeInTheDocument();

    // The rebuilt document switched to landscape A4: every offset moved.
    const rebuilt = Array.from({ length: 10 }, () => A4_LANDSCAPE);
    await showPdf(rebuilt);

    const expected = scrollForAnchor({ page: 5, fraction: 0.5, lead: 0 }, rebuilt, 100);
    expect(scroller().scrollTop).toBe(expected);
    expect(screen.getByText('7 / 10')).toBeInTheDocument();
  });

  it('stays at the top of a document that was at the top', async () => {
    mount();
    await showPdf(TEN);
    await act(async () => { useAppStore.getState().setPreviewZoom(300); });
    expect(scroller().scrollTop).toBe(0);
  });

  it('starts another project at the top', async () => {
    mount();
    await showPdf(TEN);
    await scrollTo(pageTops(TEN, 100)[5]);

    await act(async () => { useAppStore.setState({ activeTexProject: { ...PROJECT_A, id: 'proj-b' } }); });
    await showPdf(TEN, 'proj-b');

    expect(scroller().scrollTop).toBe(0);
    expect(screen.getByText('1 / 10')).toBeInTheDocument();
  });

  it('updates the page indicator from the scroll position at any zoom', async () => {
    mount();
    await showPdf(TEN);
    await act(async () => { useAppStore.getState().setPreviewZoom(50); });
    await scrollTo(pageTops(TEN, 50)[8] + 10);
    expect(screen.getByText('9 / 10')).toBeInTheDocument();
  });
});

describe('zooming from the keyboard and the wheel', () => {
  async function ready() {
    const utils = mount();
    await showPdf([LETTER]);
    return utils;
  }

  function key(k: string, init: KeyboardEventInit = { ctrlKey: true }) {
    const event = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
    act(() => { window.dispatchEvent(event); });
    return event;
  }

  it('zooms with Ctrl + = / - / 0 while the pointer is over the preview', async () => {
    await ready();
    fireEvent.mouseEnter(screen.getByTestId('pdf-viewer'));

    expect(key('=').defaultPrevented).toBe(true);
    expect(useAppStore.getState().previewZoom).toBe(110);
    expect(useAppStore.getState().zoomMode).toBe('manual');

    key('-'); key('-');
    expect(useAppStore.getState().previewZoom).toBe(90);

    key('0');
    expect(useAppStore.getState().previewZoom).toBe(100);
  });

  it('accepts Cmd as well as Ctrl, and + as well as =', async () => {
    await ready();
    fireEvent.mouseEnter(screen.getByTestId('pdf-viewer'));
    key('+', { metaKey: true });
    expect(useAppStore.getState().previewZoom).toBe(110);
  });

  it('zooms while the preview has keyboard focus', async () => {
    await ready();
    act(() => { scroller().focus(); });
    expect(document.activeElement).toBe(scroller());
    key('=');
    expect(useAppStore.getState().previewZoom).toBe(110);
  });

  it('does nothing when the pointer and focus are elsewhere', async () => {
    await ready();
    const event = key('=');
    expect(useAppStore.getState().previewZoom).toBe(100);
    // Left for the editor, or the webview, to handle.
    expect(event.defaultPrevented).toBe(false);

    fireEvent.mouseEnter(screen.getByTestId('pdf-viewer'));
    fireEvent.mouseLeave(screen.getByTestId('pdf-viewer'));
    key('=');
    expect(useAppStore.getState().previewZoom).toBe(100);
  });

  it('ignores the keys without Ctrl or Cmd, and with Alt', async () => {
    await ready();
    fireEvent.mouseEnter(screen.getByTestId('pdf-viewer'));
    key('=', {});
    key('=', { ctrlKey: true, altKey: true });
    expect(useAppStore.getState().previewZoom).toBe(100);
  });

  it('leaves a shortcut the editor already handled alone', async () => {
    await ready();
    fireEvent.mouseEnter(screen.getByTestId('pdf-viewer'));
    const event = new KeyboardEvent('keydown', { key: '=', ctrlKey: true, bubbles: true, cancelable: true });
    event.preventDefault();
    act(() => { window.dispatchEvent(event); });
    expect(useAppStore.getState().previewZoom).toBe(100);
  });

  it('takes a fitted zoom to manual and steps from its rounded value', async () => {
    useAppStore.setState({ zoomMode: 'fit' });
    paneWidth = 743;
    await ready();
    const fittedZoom = useAppStore.getState().previewZoom;
    fireEvent.mouseEnter(screen.getByTestId('pdf-viewer'));
    key('=');
    expect(useAppStore.getState().zoomMode).toBe('manual');
    expect(useAppStore.getState().previewZoom).toBe(Math.round(fittedZoom + 10));
  });

  it('zooms with Ctrl + wheel over the pane and keeps the page from zooming', async () => {
    await ready();
    const up = new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true });
    act(() => { scroller().dispatchEvent(up); });
    expect(up.defaultPrevented).toBe(true);
    expect(useAppStore.getState().previewZoom).toBe(110);
    expect(useAppStore.getState().zoomMode).toBe('manual');

    const down = new WheelEvent('wheel', { deltaY: 100, ctrlKey: true, bubbles: true, cancelable: true });
    act(() => { scroller().dispatchEvent(down); });
    expect(useAppStore.getState().previewZoom).toBe(100);
  });

  it('leaves a plain wheel to scroll', async () => {
    await ready();
    const event = new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true });
    act(() => { scroller().dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(false);
    expect(useAppStore.getState().previewZoom).toBe(100);
  });

  it('stays within 50-300%', async () => {
    await ready();
    fireEvent.mouseEnter(screen.getByTestId('pdf-viewer'));
    useAppStore.setState({ previewZoom: 295 });
    key('='); key('=');
    expect(useAppStore.getState().previewZoom).toBe(PREVIEW_ZOOM_RANGE.max);

    useAppStore.setState({ previewZoom: 55 });
    key('-'); key('-');
    expect(useAppStore.getState().previewZoom).toBe(PREVIEW_ZOOM_RANGE.min);
  });

  it('listens for nothing while there is no PDF on screen', async () => {
    mount();
    key('=');
    expect(useAppStore.getState().previewZoom).toBe(100);
  });
});

describe('what the pane says about the build', () => {
  it('keeps the previous pages up, under a loading note, while a rebuilt PDF loads', async () => {
    mount();
    await showPdf([LETTER, LETTER]);
    await setNearViewport([1]);
    const oldCanvas = pageEl(1).querySelector('canvas');
    expect(oldCanvas).not.toBeNull();

    // The next document takes a while to open.
    let open!: (doc: unknown) => void;
    pdf.getDocument = vi.fn(() => ({ promise: new Promise(res => { open = res; }) }));
    await act(async () => {
      useAppStore.getState().setCompiledPdf('blob:papyr-test/slow', 'proj-a', 'hash-slow');
    });
    await settle();

    expect(screen.getByText('Rendering PDF…')).toBeInTheDocument();
    expect(pageEl(1).querySelector('canvas')).toBe(oldCanvas);
    expect(screen.queryByTestId('placeholder')).toBeNull();

    await act(async () => { open(makeDoc([LETTER, LETTER, LETTER])); });
    await settle();
    expect(screen.queryByText('Rendering PDF…')).toBeNull();
    expect(screen.getByText('1 / 3')).toBeInTheDocument();
  });

  it('says a compile is running, over the PDF that is still showing', async () => {
    mount();
    await showPdf([LETTER]);
    await act(async () => { useAppStore.setState({ isCompiling: true }); });

    expect(screen.getByText('Compiling…')).toBeInTheDocument();
    expect(pageEl(1)).not.toBeNull();
    expect(screen.queryByTestId('placeholder')).toBeNull();

    await act(async () => { useAppStore.setState({ isCompiling: false }); });
    expect(screen.queryByText('Compiling…')).toBeNull();
  });

  it('notes that an older build is showing after a compile failed', async () => {
    const { rerender } = mount({ showingLastGoodBuild: false });
    await showPdf([LETTER]);
    expect(screen.queryByText(/last successful build/i)).toBeNull();

    rerender(
      <CompiledPDFViewer showingLastGoodBuild>
        <div data-testid="placeholder">placeholder</div>
      </CompiledPDFViewer>,
    );
    expect(screen.getByText(/Showing the last successful build/)).toBeInTheDocument();
    expect(pageEl(1)).not.toBeNull();
  });

  it('does not show the note while the failed build is being retried', async () => {
    mount({ showingLastGoodBuild: true });
    await showPdf([LETTER]);
    await act(async () => { useAppStore.setState({ isCompiling: true }); });
    expect(screen.queryByText(/last successful build/i)).toBeNull();
  });

  it('has no note to show when there is no PDF at all', () => {
    mount({ showingLastGoodBuild: true });
    expect(screen.queryByText(/last successful build/i)).toBeNull();
    expect(screen.getByTestId('placeholder')).toBeInTheDocument();
  });

  it('keeps the page indicator out of the way while loading', async () => {
    mount();
    await showPdf([LETTER, LETTER]);
    expect(screen.getByText('1 / 2')).toBeInTheDocument();

    pdf.getDocument = vi.fn(() => ({ promise: new Promise(() => {}) }));
    await act(async () => {
      useAppStore.getState().setCompiledPdf('blob:papyr-test/never', 'proj-a', 'hash-never');
    });
    await settle();
    expect(screen.queryByText('1 / 2')).toBeNull();
  });

  it('reports a page that fails to render, and keeps the rest', async () => {
    mount();
    await showPdf([LETTER, LETTER]);
    const doc = await pdf.getDocument.mock.results[0].value.promise;
    doc.getPage.mockImplementationOnce(async () => { throw new Error('bad page object'); });
    await setNearViewport([1, 2]);
    await settle();

    expect(screen.getByText(/Failed to render PDF/)).toBeInTheDocument();
    expect(document.querySelectorAll('canvas')).toHaveLength(1);
  });
});
