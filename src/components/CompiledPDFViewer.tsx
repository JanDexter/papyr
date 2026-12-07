import {
  useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState,
} from 'react';
import type { Ref } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.mjs?url';
import 'pdfjs-dist/web/pdf_viewer.css';
import { useAppStore, PREVIEW_ZOOM_RANGE } from '../store/useAppStore';
import { PDFJS_SAFE_OPTIONS, closePdf } from '../lib/pdfjsOptions';
import {
  CSS_PX_PER_PT, PAGE_GAP, PREVIEW_PADDING,
  anchorForScroll, canvasOutputScale, fitWidthZoom, pageAtScroll, pageCssSize, pageTops, scrollForAnchor,
  type PageSize, type ScrollAnchor,
} from './latex/previewGeometry';
import {
  clientPointToPdfPoint, pdfRectToCssBox,
} from './latex/useSyncTex';
import { scanPdfCitationHotspots, type PdfCitationHotspot } from './latex/pdfCitationHotspots';
import {
  createRenderSurface, getLocalRenderProfile, presentRenderSurface,
} from '../lib/pdfRenderConfig';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

/**
 * How far outside the viewport a page still gets rendered, as an
 * IntersectionObserver root margin: two viewport heights above and below,
 * roughly two pages either side at fit-to-width. Everything further away
 * is a sized placeholder with no canvas.
 */
const RENDER_MARGIN = '200% 0px';

/**
 * How long the zoom has to hold still before the canvases are redrawn.
 * The page boxes resize immediately and the existing canvases stretch to
 * fill them, so Ctrl+wheel stays responsive; only the sharp re-render
 * waits.
 */
const ZOOM_RENDER_DEBOUNCE_MS = 120;

/** How long the pane's width has to hold still before a refit in fit mode. */
const PANE_RESIZE_DEBOUNCE_MS = 100;

/** Zoom step for Ctrl/Cmd + = and -, in percentage points. */
const KEY_ZOOM_STEP = 10;

/** Zoom factor for one notch of Ctrl + wheel. */
const WHEEL_ZOOM_FACTOR = 1.1;

const TOP_OF_DOCUMENT: ScrollAnchor = { page: 0, fraction: 0, lead: PREVIEW_PADDING };

/** Target rectangle in PDF points for SyncTeX forward search (#2). */
export interface SyncTexLocation {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Lets the LaTeX view ask for a refit or forward-search jump. */
export interface CompiledPDFViewerHandle {
  /**
   * Sets the zoom so the widest page spans the pane. Returns false when
   * there is nothing to fit or the pane is hidden.
   */
  fitToWidth(): boolean;
  /**
   * Scrolls to a 1-based page and PDF-point location and briefly pulses a
   * highlight box there (#2). Returns false if no matching page is loaded.
   */
  scrollToLocation(location: SyncTexLocation): boolean;
}

export interface CompiledPDFViewerProps {
  /** Shown when there is no compiled PDF for the active project. */
  children: React.ReactNode;
  ref?: Ref<CompiledPDFViewerHandle>;
  /**
   * Set when the last compile failed and the PDF on screen is from an
   * earlier one, so the pane says so instead of passing an old build off
   * as current.
   */
  showingLastGoodBuild?: boolean;
  /**
   * Called on double-click or Ctrl/Cmd+click on a PDF page with the 1-based
   * page number and click position in PDF points (top-left origin) (#2).
   */
  onInverseSearch?: (page: number, xPt: number, yPt: number) => void;
  /** Unambiguous citation keys with a local source, mapped to its display label. */
  citationSources?: ReadonlyMap<string, string>;
  onCitationClick?: (key: string) => void;
  /** Reports whether the current PDF has link metadata for any supplied key. */
  onCitationLinksAvailable?: (available: boolean) => void;
}

/** The document on screen: its URL and every page's size in points. */
interface LoadedPdf {
  url: string;
  pages: PageSize[];
  /** Increments per load; names the document in render bookkeeping. */
  version: number;
}

/** Render state of one page. Absent from the map means "placeholder". */
interface PageRender {
  /** `renderKey` the canvas on screen was drawn for, if there is one. */
  drawnKey: string | null;
  /** `renderKey` of the render in flight, if there is one. */
  pendingKey: string | null;
  /** `renderKey` of the last render that failed, so it is not retried in a loop. */
  failedKey: string | null;
  task: RenderTask | null;
  /** Identity of the in-flight render; replaced to disown it. */
  token: object | null;
}

function clampZoom(zoom: number): number {
  return Math.max(PREVIEW_ZOOM_RANGE.min, Math.min(PREVIEW_ZOOM_RANGE.max, zoom));
}

function isCancellation(error: unknown): boolean {
  const text = `${(error as { name?: string } | null)?.name ?? ''} ${String(error)}`;
  return text.includes('Cancelled')
    || text.includes('cancelled')
    || text.includes('Worker was destroyed');
}

const renderKey = (version: number, zoom: number) => `${version}@${zoom}`;

/**
 * CompiledPDFViewer shows the compiled PDF for the active project, taken
 * from the blob URL in the store, and its children when there is none.
 *
 * Sizing (#84):
 * - Page sizes are read from the PDF, per page. Nothing is inferred from
 *   the LaTeX source.
 * - 100% is physical size: 4/3 CSS px per point (`CSS_PX_PER_PT`).
 * - Zoom changes the size each page is rendered at. There is no CSS
 *   transform on the page stack: every page box has its true scaled size,
 *   so the scrollbars describe the content and every edge is reachable.
 * - Pages near the viewport are rendered; the rest are sized placeholders.
 * - The reading position is kept as page + fraction across zoom changes
 *   and recompiles.
 */
export function CompiledPDFViewer({
  children, ref, showingLastGoodBuild = false, onInverseSearch,
  citationSources, onCitationClick, onCitationLinksAvailable,
}: CompiledPDFViewerProps) {
  const storedPdfBlobUrl = useAppStore(s => s.compiledPdfBlobUrl);
  const compiledPdfProjectId = useAppStore(s => s.compiledPdfProjectId);
  const activeProjectId = useAppStore(s => s.activeTexProject?.id ?? null);
  // The store holds a single compiled PDF, for whichever project was built
  // last. It is only this pane's to show while that project is the active
  // one; after a project switch the previous document's pages used to stay
  // on screen (#83).
  const compiledPdfBlobUrl = compiledPdfProjectId === activeProjectId ? storedPdfBlobUrl : null;
  const previewZoom = useAppStore(s => s.previewZoom);
  const isCompiling = useAppStore(s => s.isCompiling);

  const [loaded, setLoaded] = useState<LoadedPdf | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [syncFlash, setSyncFlash] = useState<(SyncTexLocation & { token: number }) | null>(null);
  const [citationHotspots, setCitationHotspots] = useState<{
    version: number;
    pages: ReadonlyMap<number, PdfCitationHotspot[]>;
  } | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flashSeqRef = useRef(0);
  /**
   * The zoom the canvases are drawn at. It trails `previewZoom`, which
   * sizes the page boxes, by the debounce above.
   */
  const [renderZoom, setRenderZoom] = useState(previewZoom);

  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pageElsRef = useRef(new Map<number, HTMLDivElement>());
  const canvasHostsRef = useRef(new Map<number, HTMLDivElement>());
  const pdfDocRef = useRef<PDFDocumentProxy | null>(null);
  /** Bumped whenever the PDF to show changes, so a load that finishes after
   * it was superseded (or after the project changed) does not put its pages
   * back (#83). */
  const loadSeqRef = useRef(0);
  const versionRef = useRef(0);

  const loadedRef = useRef<LoadedPdf | null>(null);
  const previewZoomRef = useRef(previewZoom);
  const renderZoomRef = useRef(renderZoom);
  previewZoomRef.current = previewZoom;
  renderZoomRef.current = renderZoom;

  /** Pages currently inside the render margin (0-based). */
  const nearRef = useRef(new Set<number>());
  const rendersRef = useRef(new Map<number, PageRender>());

  /** Where the reader is, in terms that survive a relayout. */
  const anchorRef = useRef<ScrollAnchor>(TOP_OF_DOCUMENT);
  /** Horizontal centre of the viewport as a fraction of the content width. */
  const centreXRef = useRef(0.5);
  /** The pages and zoom the DOM is currently laid out with. */
  const layoutRef = useRef<{ pages: PageSize[]; zoom: number }>({ pages: [], zoom: previewZoom });
  const hoverRef = useRef(false);
  /** Local machine CPU/RAM/OffscreenCanvas capabilities, computed once per mount (#3). */
  const renderProfileRef = useRef<ReturnType<typeof getLocalRenderProfile> | null>(null);
  if (!renderProfileRef.current) {
    renderProfileRef.current = getLocalRenderProfile();
  }

  // ── Rendering ────────────────────────────────────────────────────────

  /** Disowns and cancels a page's in-flight render, if it has one. */
  const abandonRender = useCallback((entry: PageRender) => {
    entry.token = null;
    entry.pendingKey = null;
    const task = entry.task;
    entry.task = null;
    if (task) {
      try { task.cancel(); } catch { /* already finished */ }
    }
  }, []);

  /** Drops everything rendered: tasks, canvases and bookkeeping. */
  const resetRenders = useCallback(() => {
    for (const entry of rendersRef.current.values()) abandonRender(entry);
    rendersRef.current.clear();
    for (const el of canvasHostsRef.current.values()) el.replaceChildren();
  }, [abandonRender]);

  /**
   * Starts renders for pages near the viewport that are not drawn at the
   * current zoom, up to the concurrency cap. Called whenever that set, the
   * zoom or the document changes, and again as each render finishes.
   */
  const pump = useCallback(() => {
    const doc = pdfDocRef.current;
    const current = loadedRef.current;
    if (!doc || !current) return;
    // Mid-zoom: the canvases wait for the zoom to settle (see the debounce).
    if (previewZoomRef.current !== renderZoomRef.current) return;

    const zoom = renderZoomRef.current;
    const key = renderKey(current.version, zoom);
    const renders = rendersRef.current;

    let running = 0;
    for (const entry of renders.values()) if (entry.pendingKey !== null) running++;

    const wanted = Array.from(nearRef.current)
      .filter(index => index < current.pages.length)
      .sort((a, b) => a - b);

    const profile = renderProfileRef.current!;

    for (const index of wanted) {
      if (running >= profile.maxConcurrentRenders) break;
      let entry = renders.get(index);
      if (entry && (entry.drawnKey === key || entry.pendingKey !== null || entry.failedKey === key)) continue;
      if (!entry) {
        entry = { drawnKey: null, pendingKey: null, failedKey: null, task: null, token: null };
        renders.set(index, entry);
      }

      const token = {};
      entry.token = token;
      entry.pendingKey = key;
      running++;
      const owned = entry;

      void (async () => {
        try {
          const page = await doc.getPage(index + 1);
          if (owned.token !== token) return;

          const viewport = page.getViewport({ scale: (zoom / 100) * CSS_PX_PER_PT });
          const css = pageCssSize(current.pages[index], zoom);
          const outputScale = canvasOutputScale(
            css.width, css.height, window.devicePixelRatio || 1, profile.maxCanvasPixels,
          );

          // Drawn off-screen (OffscreenCanvas + GPU ImageBitmap transfer when
          // supported, otherwise an off-DOM HTMLCanvasElement) and swapped in
          // once complete, so the previous canvas stays up during zoom (#3).
          const surface = createRenderSurface(
            viewport.width * outputScale,
            viewport.height * outputScale,
            profile.supportsOffscreenBitmap,
          );

          const task = page.render({
            canvas: surface.canvas as HTMLCanvasElement,
            canvasContext: surface.ctx as CanvasRenderingContext2D,
            viewport,
            transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : undefined,
          });
          owned.task = task;
          await task.promise;
          if (owned.token !== token) return;

          const host = canvasHostsRef.current.get(index);
          if (host && nearRef.current.has(index)) {
            const displayCanvas = presentRenderSurface(surface, '100%', '100%');
            host.replaceChildren(displayCanvas);
            owned.drawnKey = key;
          }
        } catch (e) {
          if (owned.token !== token) return;
          if (!isCancellation(e)) {
            console.error(`Failed to render page ${index + 1} of the compiled PDF:`, e);
            owned.failedKey = key;
            setRenderError(`Failed to render PDF: page ${index + 1}: ${String(e)}`);
          }
        } finally {
          if (owned.token === token) {
            owned.token = null;
            owned.task = null;
            owned.pendingKey = null;
          }
          pump();
        }
      })();
    }
  }, []);

  // ── Loading ──────────────────────────────────────────────────────────

  /** Opens the PDF and reads every page's size. Draws nothing. */
  const loadPdf = useCallback(async (blobUrl: string, seq: number) => {
    const superseded = () => seq !== loadSeqRef.current;
    setIsLoading(true);
    setRenderError(null);

    try {
      const doc = await pdfjsLib.getDocument({ url: blobUrl, ...PDFJS_SAFE_OPTIONS }).promise;
      if (superseded()) {
        closePdf(doc);
        return;
      }

      // Sizes come from the PDF itself, per page, in points. This is what
      // replaced guessing the paper from \documentclass options (#84).
      const pages: PageSize[] = [];
      for (let i = 1; i <= doc.numPages; i++) {
        const viewport = (await doc.getPage(i)).getViewport({ scale: 1 });
        if (superseded()) {
          closePdf(doc);
          return;
        }
        pages.push({ width: viewport.width, height: viewport.height });
      }

      // Only now let go of the previous document: until here its pages
      // stayed on screen under the loading note, rather than a blank pane.
      // Its canvases stay too, stretched into the new boxes, until each
      // page is redrawn from the new document.
      for (const entry of rendersRef.current.values()) abandonRender(entry);
      const previous = pdfDocRef.current;
      pdfDocRef.current = doc;
      closePdf(previous);

      const next: LoadedPdf = { url: blobUrl, pages, version: ++versionRef.current };
      loadedRef.current = next;
      setLoaded(next);
      setIsLoading(false);
    } catch (e) {
      if (superseded()) return;
      if (!isCancellation(e)) {
        console.error('Failed to render compiled PDF:', e);
        setRenderError(`Failed to render PDF: ${String(e)}`);
      }
      setIsLoading(false);
    }
  }, [abandonRender]);

  // Load the PDF when the URL changes; take everything down when there is
  // none for the active project.
  useEffect(() => {
    const seq = ++loadSeqRef.current;
    if (!compiledPdfBlobUrl) {
      // Nothing to show for the active project: take down whatever is on
      // screen so the placeholder comes back, rather than leaving the last
      // document's pages up (#83).
      resetRenders();
      nearRef.current.clear();
      closePdf(pdfDocRef.current);
      pdfDocRef.current = null;
      loadedRef.current = null;
      anchorRef.current = TOP_OF_DOCUMENT;
      centreXRef.current = 0.5;
      setLoaded(null);
      setCurrentPage(1);
      setRenderError(null);
      setIsLoading(false);
      return;
    }
    void loadPdf(compiledPdfBlobUrl, seq);
  }, [compiledPdfBlobUrl, loadPdf, resetRenders]);

  // Cleanup on unmount
  useEffect(() => {
    const renders = rendersRef.current;
    return () => {
      loadSeqRef.current++;
      if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current);
      for (const entry of renders.values()) {
        entry.token = null;
        try { entry.task?.cancel(); } catch { /* ignore */ }
      }
      renders.clear();
      closePdf(pdfDocRef.current);
      pdfDocRef.current = null;
    };
  }, []);

  useEffect(() => {
    const doc = pdfDocRef.current;
    if (!doc || !loaded || !citationSources?.size || !onCitationClick) {
      setCitationHotspots(null);
      onCitationLinksAvailable?.(false);
      return;
    }
    const version = loaded.version;
    let cancelled = false;
    setCitationHotspots(null);
    void scanPdfCitationHotspots(doc, new Set(citationSources.keys()), (index, hotspots) => {
      setCitationHotspots(current => {
        const pages = new Map(current?.version === version ? current.pages : undefined);
        pages.set(index, hotspots);
        return { version, pages };
      });
    }, () => !cancelled && pdfDocRef.current === doc).then(available => {
      if (!cancelled && pdfDocRef.current === doc) onCitationLinksAvailable?.(available);
    }).catch(() => {
      if (!cancelled && pdfDocRef.current === doc) onCitationLinksAvailable?.(false);
    });
    return () => { cancelled = true; };
  }, [loaded, citationSources, onCitationClick, onCitationLinksAvailable]);

  // ── Fit to width ─────────────────────────────────────────────────────

  const fitToWidth = useCallback((): boolean => {
    const el = scrollRef.current;
    const current = loadedRef.current;
    if (!el || !current) return false;
    // clientWidth is the pane's real content width: it excludes the
    // vertical scrollbar, which the old fixed "64px of padding" did not.
    const zoom = fitWidthZoom(current.pages, el.clientWidth, PREVIEW_ZOOM_RANGE);
    if (zoom === null) return false;
    const store = useAppStore.getState();
    if (store.previewZoom !== zoom) store.setPreviewZoom(zoom);
    return true;
  }, []);

  const scrollToLocation = useCallback((location: SyncTexLocation): boolean => {
    const el = scrollRef.current;
    const current = loadedRef.current;
    if (!el || !current) return false;
    const pageIndex = location.page - 1;
    if (pageIndex < 0 || pageIndex >= current.pages.length) return false;

    const zoom = previewZoomRef.current;
    const scale = (zoom / 100) * CSS_PX_PER_PT;
    const tops = pageTops(current.pages, zoom);
    const targetTop = tops[pageIndex] + Math.max(0, location.y) * scale;
    const nextScrollTop = Math.max(0, Math.round(targetTop - (el.clientHeight || 0) / 3));

    el.scrollTop = nextScrollTop;
    anchorRef.current = anchorForScroll(nextScrollTop, current.pages, zoom);
    setCurrentPage(location.page);

    if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current);
    const token = ++flashSeqRef.current;
    setSyncFlash({ ...location, token });
    flashTimerRef.current = setTimeout(() => {
      setSyncFlash(prev => (prev?.token === token ? null : prev));
      flashTimerRef.current = null;
    }, 1600);
    return true;
  }, []);

  useImperativeHandle(ref, () => ({ fitToWidth, scrollToLocation }), [fitToWidth, scrollToLocation]);

  // Refit when the pane itself changes width. The LaTeX view already asks
  // for a refit on window resize, layout-mode changes and the end of a
  // divider drag, but the pane also moves when a sidebar is toggled or a
  // layout transition runs, with no event of its own. Debounced, because a
  // transition reports a width per frame, and skipped during a divider
  // drag: the Resizer refits once on release (its onCommit), since
  // recomputing on every pointermove made dragging stutter.
  const hasLoadedPdf = loaded !== null;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !hasLoadedPdf || typeof ResizeObserver === 'undefined') return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastWidth = el.clientWidth;
    const observer = new ResizeObserver(() => {
      const width = el.clientWidth;
      if (width === lastWidth) return;
      lastWidth = width;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (document.body.classList.contains('is-resizing')) return;
        if (useAppStore.getState().zoomMode === 'fit') fitToWidth();
      }, PANE_RESIZE_DEBOUNCE_MS);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      clearTimeout(timer);
    };
  }, [hasLoadedPdf, fitToWidth]);

  // ── Layout: sizes, scroll position ───────────────────────────────────

  // A new document. In fit mode the zoom follows its page size, which is
  // only known now; this replaces refitting on a paper format guessed from
  // the source. Runs before paint, so the pages never appear at the old
  // zoom first.
  useLayoutEffect(() => {
    if (!loaded) return;
    if (useAppStore.getState().zoomMode === 'fit') fitToWidth();
    // Draw the first canvases at whatever zoom that left, without waiting
    // out the zoom debounce.
    setRenderZoom(useAppStore.getState().previewZoom);
  }, [loaded, fitToWidth]);

  // Put the reader back where they were whenever the layout changes under
  // them: a zoom step, or a rebuilt document with different pages.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !loaded) return;
    const top = scrollForAnchor(anchorRef.current, loaded.pages, previewZoom);
    if (el.scrollTop !== top) el.scrollTop = top;
    if (el.scrollWidth > el.clientWidth) {
      el.scrollLeft = Math.max(0, centreXRef.current * el.scrollWidth - el.clientWidth / 2);
    }
    layoutRef.current = { pages: loaded.pages, zoom: previewZoom };
    anchorRef.current = anchorForScroll(top, loaded.pages, previewZoom);
    setCurrentPage(pageAtScroll(top, loaded.pages, previewZoom));
  }, [loaded, previewZoom]);

  // Track the reading position and the page indicator as the user scrolls.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !loaded) return;
    const handleScroll = () => {
      const { pages, zoom } = layoutRef.current;
      anchorRef.current = anchorForScroll(el.scrollTop, pages, zoom);
      if (el.scrollWidth > el.clientWidth) {
        centreXRef.current = (el.scrollLeft + el.clientWidth / 2) / el.scrollWidth;
      }
      setCurrentPage(pageAtScroll(el.scrollTop, pages, zoom));
    };
    el.addEventListener('scroll', handleScroll, { passive: true });
    return () => el.removeEventListener('scroll', handleScroll);
  }, [loaded]);

  // ── Zoom → canvases ──────────────────────────────────────────────────

  // The moment the zoom moves, renders in flight are for a scale nobody
  // will see: stop them now. The redraw itself waits for the zoom to
  // settle, so a Ctrl+wheel sweep costs one render pass, not one per step.
  useEffect(() => {
    if (previewZoom === renderZoom) return;
    for (const entry of rendersRef.current.values()) {
      if (entry.pendingKey !== null) abandonRender(entry);
    }
    const timer = setTimeout(() => setRenderZoom(previewZoom), ZOOM_RENDER_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [previewZoom, renderZoom, abandonRender]);

  // The zoom has settled, or there is a new document: draw what is near.
  useEffect(() => {
    if (!loaded) return;
    pump();
  }, [loaded, renderZoom, pump]);

  // ── Which pages are near the viewport ────────────────────────────────

  const pageCount = loaded?.pages.length ?? 0;
  const loadedVersion = loaded?.version ?? 0;
  useEffect(() => {
    const root = scrollRef.current;
    if (!root || pageCount === 0) return;
    const near = nearRef.current;
    // A rebuilt document may be shorter.
    for (const index of Array.from(near)) if (index >= pageCount) near.delete(index);

    if (typeof IntersectionObserver === 'undefined') {
      // No way to tell what is near: render everything, as before #84.
      for (let i = 0; i < pageCount; i++) near.add(i);
      pump();
      return;
    }

    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const index = Number((entry.target as HTMLElement).dataset.pageNumber) - 1;
        if (Number.isNaN(index)) continue;
        if (entry.isIntersecting) {
          near.add(index);
        } else if (near.delete(index)) {
          // Scrolled well away: give the memory back. The box keeps its
          // size, so nothing moves.
          const render = rendersRef.current.get(index);
          if (render) abandonRender(render);
          rendersRef.current.delete(index);
          canvasHostsRef.current.get(index)?.replaceChildren();
        }
      }
      pump();
    }, { root, rootMargin: RENDER_MARGIN });

    for (const el of pageElsRef.current.values()) observer.observe(el);
    return () => observer.disconnect();
  }, [pageCount, loadedVersion, pump, abandonRender]);

  // ── Keyboard and wheel zoom ──────────────────────────────────────────

  const hasPdf = loaded !== null;
  useEffect(() => {
    if (!hasPdf) return;

    const zoomTo = (zoom: number) => {
      const store = useAppStore.getState();
      // Any manual zoom leaves fit mode, as the toolbar buttons do. They
      // and the % readout read the same store fields, so they stay in step.
      store.setZoomMode('manual');
      store.setPreviewZoom(clampZoom(Math.round(zoom)));
    };

    // Ctrl/Cmd + = / - / 0, only while the preview has focus or the
    // pointer is over it. Listening on window in the bubble phase lets
    // CodeMirror see the event first; anything it handled is left alone.
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || !(e.ctrlKey || e.metaKey)) return;
      const root = rootRef.current;
      const focused = !!root && root.contains(document.activeElement);
      if (!hoverRef.current && !focused) return;

      const zoom = useAppStore.getState().previewZoom;
      if (e.key === '=' || e.key === '+') zoomTo(zoom + KEY_ZOOM_STEP);
      else if (e.key === '-' || e.key === '_') zoomTo(zoom - KEY_ZOOM_STEP);
      else if (e.key === '0') zoomTo(100);
      else return;
      e.preventDefault();
    };

    // Ctrl + wheel over the pane. Registered by hand because React's
    // onWheel is passive and cannot stop the webview zooming the whole app.
    const handleWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.deltaY === 0) return;
      e.preventDefault();
      const zoom = useAppStore.getState().previewZoom;
      zoomTo(e.deltaY < 0 ? zoom * WHEEL_ZOOM_FACTOR : zoom / WHEEL_ZOOM_FACTOR);
    };

    const root = rootRef.current;
    window.addEventListener('keydown', handleKeyDown);
    root?.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      root?.removeEventListener('wheel', handleWheel);
    };
  }, [hasPdf]);

  // ── Render ───────────────────────────────────────────────────────────

  const errorBanner = (compact: boolean) => renderError && (
    <div className="compiled-pdf-error" style={{
      padding: compact ? '8px 16px' : '12px 16px',
      background: 'var(--error-container, #fdecea)',
      color: 'var(--on-error-container, #611a15)',
      fontSize: compact ? 12 : 13,
      display: 'flex',
      alignItems: 'center',
      gap: 8,
      flexShrink: 0,
    }}>
      <span className="material-symbols-outlined" style={{ fontSize: compact ? 16 : 18 }}>error</span>
      {renderError}
    </div>
  );

  // No PDF on screen. While the first one is loading the frame below is
  // shown with its loading note; otherwise this is the placeholder, under
  // an error if the PDF could not be opened.
  if (!loaded && !isLoading) {
    if (!renderError) return <>{children}</>;
    return (
      <div style={{ display: 'flex', flexDirection: 'column', height: '100%', width: '100%' }}>
        {errorBanner(false)}
        {children}
      </div>
    );
  }

  const pages = loaded?.pages ?? [];
  const busyLabel = isLoading ? 'Rendering PDF…' : isCompiling ? 'Compiling…' : null;

  return (
    <div
      ref={rootRef}
      data-testid="pdf-viewer"
      className="compiled-pdf-viewer"
      onMouseEnter={() => { hoverRef.current = true; }}
      onMouseLeave={() => { hoverRef.current = false; }}
      style={{ display: 'flex', flexDirection: 'column', height: '100%', width: '100%', position: 'relative' }}
    >
      {/* Render error banner (retain previous PDF content below) */}
      {errorBanner(true)}

      {/* Scrollable pages. A plain block, not a centring flexbox: centred
          overflow spills to the left of the scroll origin, where it cannot
          be scrolled to. The stack centres itself with auto margins, which
          collapse to zero once it is wider than the pane. */}
      <div
        ref={scrollRef}
        data-testid="pdf-scroll"
        className="compiled-pdf-scroll"
        tabIndex={0}
        aria-label="Compiled PDF preview"
        // The gutter is reserved so the width fit-to-width measures does
        // not change when fitting makes the vertical scrollbar come or go;
        // otherwise the two can chase each other.
        style={{ flex: 1, minHeight: 0, display: 'block', overflow: 'auto', scrollbarGutter: 'stable' }}
      >
        <div
          data-testid="pdf-pages"
          className="compiled-pdf-pages"
          style={{ width: 'max-content', margin: '0 auto', padding: PREVIEW_PADDING, boxSizing: 'content-box' }}
        >
          {pages.map((size, index) => {
            const css = pageCssSize(size, previewZoom);
            const links = citationHotspots?.version === loaded?.version ? citationHotspots?.pages.get(index) : undefined;
            const flashBox = syncFlash && syncFlash.page === index + 1
              ? pdfRectToCssBox(syncFlash, previewZoom)
              : null;
            const handlePageSyncClick = (e: React.MouseEvent<HTMLDivElement>) => {
              if (!onInverseSearch) return;
              const pt = clientPointToPdfPoint(
                e.clientX, e.clientY, e.currentTarget.getBoundingClientRect(), previewZoomRef.current,
              );
              onInverseSearch(index + 1, pt.x, pt.y);
            };
            return (
              <div
                key={index}
                ref={el => {
                  if (el) pageElsRef.current.set(index, el);
                  else pageElsRef.current.delete(index);
                }}
                className="compiled-pdf-page"
                data-page-number={index + 1}
                onDoubleClick={onInverseSearch ? handlePageSyncClick : undefined}
                onClick={onInverseSearch ? (e) => {
                  if (e.ctrlKey || e.metaKey) {
                    e.preventDefault();
                    handlePageSyncClick(e);
                  }
                } : undefined}
                title={onInverseSearch ? 'Double-click or Ctrl+click to jump to LaTeX source' : undefined}
                style={{
                  position: 'relative',
                  width: css.width,
                  height: css.height,
                  marginTop: 0,
                  marginRight: 'auto',
                  marginBottom: index === pages.length - 1 ? 0 : PAGE_GAP,
                  marginLeft: 'auto',
                  overflow: 'hidden',
                }}
              >
                <div
                  ref={el => {
                    if (el) canvasHostsRef.current.set(index, el);
                    else canvasHostsRef.current.delete(index);
                  }}
                  className="compiled-pdf-page-canvas"
                  style={{ width: '100%', height: '100%' }}
                />
                {onCitationClick && links?.map((link, linkIndex) => {
                  const label = citationSources?.get(link.key);
                  if (label === undefined) return null;
                  const action = `Open ${link.kind} source: ${label}`;
                  return (
                    <button
                      key={`${link.key}-${linkIndex}`}
                      type="button"
                      className="compiled-pdf-citation-link"
                      title={action}
                      aria-label={action}
                      onClick={e => {
                        // Preserve the pane's Ctrl/Cmd+click to inverse SyncTeX.
                        if (onInverseSearch && (e.ctrlKey || e.metaKey)) return;
                        e.stopPropagation();
                        onCitationClick(link.key);
                      }}
                      style={{
                        position: 'absolute', left: `${100 * link.left}%`, top: `${100 * link.top}%`,
                        width: `${100 * link.width}%`, height: `${100 * link.height}%`, padding: 0,
                        borderRadius: 2, boxShadow: 'inset 0 -1px var(--accent-strong, #2563eb)',
                      }}
                    />
                  );
                })}
                {flashBox && (
                  <div
                    key={syncFlash!.token}
                    data-testid="synctex-highlight"
                    className="compiled-pdf-synctex-highlight"
                    style={{
                      position: 'absolute',
                      left: flashBox.left,
                      top: flashBox.top,
                      width: flashBox.width,
                      height: flashBox.height,
                      pointerEvents: 'none',
                    }}
                  />
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Loading / compiling note. It sits over the previous build's pages
          rather than replacing them with a blank pane. */}
      {busyLabel && (
        <div className="compiled-pdf-note compiled-pdf-note--busy" role="status">
          <span className="material-symbols-outlined" style={{ fontSize: 18, animation: 'spin 1s linear infinite' }}>progress_activity</span>
          {busyLabel}
        </div>
      )}

      {/* The last compile failed, so these pages are from an earlier one. */}
      {showingLastGoodBuild && loaded && !busyLabel && (
        <div className="compiled-pdf-note compiled-pdf-note--stale" role="status">
          <span className="material-symbols-outlined" style={{ fontSize: 16 }}>history</span>
          Showing the last successful build
        </div>
      )}

      {/* Page indicator */}
      {pages.length > 0 && !isLoading && (
        <div style={{
          position: 'absolute',
          bottom: 12,
          left: '50%',
          transform: 'translateX(-50%)',
          background: 'rgba(0,0,0,0.7)',
          color: 'white',
          borderRadius: 16,
          padding: '4px 12px',
          fontSize: 12,
          fontFamily: 'var(--font-label, sans-serif)',
          pointerEvents: 'none',
          userSelect: 'none',
          zIndex: 10,
        }}>
          {currentPage} / {pages.length}
        </div>
      )}
    </div>
  );
}
