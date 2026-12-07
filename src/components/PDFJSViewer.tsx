import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
// Vite ?url import: bundles the worker file and gives us a URL to it,
// rather than trying to inline it (pdf.js requires a real Worker script).
import workerUrl from 'pdfjs-dist/build/pdf.worker.mjs?url';
import 'pdfjs-dist/web/pdf_viewer.css';
import { api } from '../api';
import { PDFJS_SAFE_OPTIONS, closePdf } from '../lib/pdfjsOptions';
import { base64ToBytes } from '../lib/localBlobStore';
import {
  blitRenderSurface, createRenderSurface, getLocalRenderProfile,
} from '../lib/pdfRenderConfig';
import { canvasOutputScale } from './latex/previewGeometry';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

// Base CSS layout scale (1.5 px/pt ≈ 108 DPI). Zoom scales the outer wrapper
// immediately for zero-lag response, then re-renders the backing canvas at the
// crisp zoomed DPI after a short debounce while keeping layout & highlight
// percentages unchanged (#3).
const RENDER_SCALE = 1.5;
const ZOOM_REDRAW_DEBOUNCE_MS = 120;

export interface PdfSelectionInfo {
  text: string;
  page: number;
  /** Fractional 0..1 coordinates relative to the rendered page's own
   * bounding box — self-normalizing against both RENDER_SCALE and any
   * CSS zoom applied by the caller, so they stay valid at any zoom level. */
  xFrac: number;
  yFrac: number;
  wFrac: number;
  hFrac: number;
  /** Viewport-fixed coordinates, for positioning a floating toolbar only —
   * not stored anywhere. */
  clientX: number;
  clientY: number;
  /** 30 chars of text preceding the selection for anchoring context. */
  quotePrefix: string;
  /** 30 chars of text following the selection for anchoring context. */
  quoteSuffix: string;
}

interface Props {
  docId: string;
  page: number;
  /** 100 = actual size; applied as a CSS transform on the page box, not a
   * re-render, matching how LaTeXView's preview zoom already works. */
  zoom?: number;
  /** Limit the page's layout width while keeping its original aspect ratio. */
  maxPageWidth?: number;
  onNumPages: (n: number) => void;
  onSelection?: (info: PdfSelectionInfo | null) => void;
  onPageRendered?: (page: number) => void;
  /** Rendered as an absolutely-positioned overlay on top of the page,
   * sized to match it exactly — e.g. highlight rectangles positioned with
   * percentage coordinates, which then scale correctly under `zoom` for
   * free since percentages are relative to this same box. */
  children?: ReactNode;
}

type Status = 'loading' | 'ready' | 'error';

export function PDFJSViewer({ docId, page, zoom = 100, maxPageWidth, onNumPages, onSelection, onPageRendered, children }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const pdfDocRef = useRef<PDFDocumentProxy | null>(null);
  const renderTaskRef = useRef<RenderTask | null>(null);
  const [status, setStatus] = useState<Status>('loading');
  const [error, setError] = useState<string | null>(null);
  const [pageRendering, setPageRendering] = useState(false);
  const [renderZoom, setRenderZoom] = useState(zoom);
  const renderProfileRef = useRef<ReturnType<typeof getLocalRenderProfile> | null>(null);
  if (!renderProfileRef.current) {
    renderProfileRef.current = getLocalRenderProfile();
  }

  // Debounce high-DPI backing-store redraws while the user is actively zooming.
  useEffect(() => {
    if (zoom === renderZoom) return;
    const timer = window.setTimeout(() => setRenderZoom(zoom), ZOOM_REDRAW_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [zoom, renderZoom]);

  // Load the document whenever docId changes.
  useEffect(() => {
    let cancelled = false;
    setStatus('loading');
    setError(null);
    closePdf(pdfDocRef.current);
    pdfDocRef.current = null;

    (async () => {
      try {
        // Prefer direct binary bytes (OPFS / binary IndexedDB on web) to avoid
        // base64 RAM bloat and main-thread atob() decoding (#3).
        let bytes: Uint8Array;
        if (api.readPdfBinary) {
          bytes = await api.readPdfBinary(docId);
        } else {
          const b64 = await api.readPdfBytes(docId);
          bytes = base64ToBytes(b64);
        }

        const doc = await pdfjsLib.getDocument({ data: bytes, ...PDFJS_SAFE_OPTIONS }).promise;
        if (cancelled) {
          closePdf(doc);
          return;
        }
        pdfDocRef.current = doc;
        onNumPages(doc.numPages);
        setStatus('ready');
      } catch (e) {
        if (!cancelled) {
          console.error('Failed to load PDF:', e);
          setError(String(e));
          setStatus('error');
        }
      }
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docId]);

  // Render the current page (canvas + text layer) whenever the loaded
  // document, page, or settled zoom level changes.
  useEffect(() => {
    if (status !== 'ready' || !pdfDocRef.current) return;
    let cancelled = false;
    let textLayer: pdfjsLib.TextLayer | undefined;
    if (textLayerRef.current) delete textLayerRef.current.dataset.renderedPage;
    setPageRendering(true);

    (async () => {
      try {
        const pdfPage = await pdfDocRef.current!.getPage(page);
        if (cancelled) return;

        const baseViewport = pdfPage.getViewport({ scale: RENDER_SCALE });
        const layoutScale = maxPageWidth === undefined || baseViewport.width <= maxPageWidth
          ? RENDER_SCALE : RENDER_SCALE * maxPageWidth / baseViewport.width;
        const viewport = layoutScale === RENDER_SCALE ? baseViewport : pdfPage.getViewport({ scale: layoutScale });
        const canvas = canvasRef.current;
        const textLayerDiv = textLayerRef.current;
        if (!canvas || !textLayerDiv) return;

        const profile = renderProfileRef.current!;
        const targetScale = (window.devicePixelRatio || 1) * Math.max(1, renderZoom / 100);
        const outputScale = canvasOutputScale(
          viewport.width,
          viewport.height,
          targetScale,
          profile.maxCanvasPixels,
        );
        const pixelW = Math.max(1, Math.floor(viewport.width * outputScale));
        const pixelH = Math.max(1, Math.floor(viewport.height * outputScale));
        const transform = outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : undefined;

        renderTaskRef.current?.cancel();

        // Draw off-screen (OffscreenCanvas when supported) and blit atomically
        // so the previous frame stays visible while zooming or turning pages.
        const surface = createRenderSurface(pixelW, pixelH, profile.supportsOffscreenBitmap);
        const task = pdfPage.render({
          canvas: surface.canvas as HTMLCanvasElement,
          canvasContext: surface.ctx as CanvasRenderingContext2D,
          viewport,
          transform,
        });
        renderTaskRef.current = task;
        await task.promise;
        if (cancelled) return;

        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;
        blitRenderSurface(surface, canvas);

        textLayerDiv.replaceChildren();
        textLayerDiv.style.setProperty('--total-scale-factor', String(layoutScale));
        textLayerDiv.style.width = `${Math.floor(viewport.width)}px`;
        textLayerDiv.style.height = `${Math.floor(viewport.height)}px`;

        textLayer = new pdfjsLib.TextLayer({
          textContentSource: pdfPage.streamTextContent(),
          container: textLayerDiv,
          viewport,
        });
        await textLayer.render();
        if (!cancelled) {
          textLayerDiv.dataset.renderedPage = String(page);
          onPageRendered?.(page);
        }
      } catch (e) {
        // Rendering tasks throw a RenderingCancelledException when
        // superseded by a newer page/zoom request — expected, not a
        // real error.
        if (!cancelled && String(e).indexOf('Cancelled') === -1) {
          console.error('Failed to render PDF page:', e);
          setError(String(e));
          setStatus('error');
        }
      } finally {
        if (!cancelled) setPageRendering(false);
      }
    })();

    return () => {
      cancelled = true;
      renderTaskRef.current?.cancel();
      textLayer?.cancel();
    };
  }, [status, page, renderZoom, maxPageWidth, onPageRendered]);

  useEffect(() => () => { closePdf(pdfDocRef.current); }, []);

  const computeSelection = (): boolean => {
    if (!onSelection) return false;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.toString().trim()) {
      onSelection(null);
      return false;
    }
    const range = sel.getRangeAt(0);
    const textLayerDiv = textLayerRef.current;
    if (textLayerDiv?.dataset.renderedPage !== String(page)
      || !textLayerDiv.contains(range.startContainer)
      || !textLayerDiv.contains(range.endContainer)) {
      onSelection(null);
      return false;
    }
    const rect = range.getBoundingClientRect();
    const canvasEl = canvasRef.current;
    if (!canvasEl) return false;
    const pageRect = canvasEl.getBoundingClientRect();
    if (pageRect.width === 0 || pageRect.height === 0) return false;
    if (rect.width === 0 && rect.height === 0) return false;

    // Capture surrounding text context (30 chars before and after selection)
    let quotePrefix = '';
    let quoteSuffix = '';
    const fullText = textLayerDiv.textContent || '';
    const selectedText = sel.toString().trim();
    const idx = fullText.indexOf(selectedText);
    if (idx >= 0) {
      quotePrefix = fullText.slice(Math.max(0, idx - 30), idx);
      quoteSuffix = fullText.slice(idx + selectedText.length, idx + selectedText.length + 30);
    }

    onSelection({
      text: sel.toString().trim(),
      page,
      xFrac: (rect.left - pageRect.left) / pageRect.width,
      yFrac: (rect.top - pageRect.top) / pageRect.height,
      wFrac: rect.width / pageRect.width,
      hFrac: rect.height / pageRect.height,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top - 8,
      quotePrefix,
      quoteSuffix,
    });
    return true;
  };

  const handleMouseUp = () => {
    computeSelection();
  };

  // mouseup alone misses keyboard-driven selection (Shift+Arrow, double/
  // triple-click via accessibility tools, etc.) — selectionchange fires for
  // any of those. Scoped to selections that land inside this page's own
  // text layer, so selecting text elsewhere in the app (a note textarea,
  // say) doesn't spuriously pop this page's annotation toolbar.
  useEffect(() => {
    if (!onSelection) return;
    const onSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return;
      const container = textLayerRef.current;
      if (!container) return;
      const anchor = sel.anchorNode;
      if (!anchor || !container.contains(anchor)) return;
      computeSelection();
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => document.removeEventListener('selectionchange', onSelectionChange);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page]);

  if (status === 'error') {
    return (
      <div className="empty-state" style={{ maxWidth: 360 }}>
        <span className="material-symbols-outlined" style={{ fontSize: 40, marginBottom: 12 }}>picture_as_pdf</span>
        <div className="empty-state-title">Couldn't render this PDF</div>
        <div className="empty-state-desc" style={{ wordBreak: 'break-word' }}>{error}</div>
      </div>
    );
  }

  return (
    <div
      className="pdfjs-page"
      onMouseUp={handleMouseUp}
      style={{ transform: `scale(${zoom / 100})`, transformOrigin: 'top center', transition: 'transform 0.1s' }}
    >
      <canvas ref={canvasRef} />
      <div ref={textLayerRef} className="textLayer" style={{ position: 'absolute', top: 0, left: 0 }} />
      {children}
      {(status === 'loading' || pageRendering) && (
        <div className="pdfjs-loading-overlay">Loading…</div>
      )}
    </div>
  );
}
