import { useCallback, useEffect, useRef, useState } from 'react';
import {
  SyncTex, syncTexBasename, type ForwardResult, type InverseResult,
} from '../../core';
import { useAppStore } from '../../store/useAppStore';
import { CSS_PX_PER_PT } from './previewGeometry';

export interface PdfPoint {
  x: number;
  y: number;
}

export interface CssBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Converts a pointer click inside a rendered `.compiled-pdf-page` box back
 * into PDF points (origin top-left, matching `papyr_core::synctex`).
 */
export function clientPointToPdfPoint(
  clientX: number,
  clientY: number,
  pageRect: Pick<DOMRectReadOnly, 'left' | 'top'>,
  zoomPercent: number,
): PdfPoint {
  const scale = (zoomPercent / 100) * CSS_PX_PER_PT;
  if (scale <= 0) return { x: 0, y: 0 };
  return {
    x: Math.max(0, (clientX - pageRect.left) / scale),
    y: Math.max(0, (clientY - pageRect.top) / scale),
  };
}

/**
 * Converts a SyncTeX rectangle in PDF points into CSS pixel box coordinates
 * inside a `.compiled-pdf-page` rendered at `zoomPercent`.
 */
export function pdfRectToCssBox(
  rect: Pick<ForwardResult, 'x' | 'y' | 'width' | 'height'>,
  zoomPercent: number,
): CssBox {
  const scale = (zoomPercent / 100) * CSS_PX_PER_PT;
  return {
    left: Math.max(0, rect.x * scale),
    top: Math.max(0, rect.y * scale),
    width: Math.max(12, rect.width * scale),
    height: Math.max(10, rect.height * scale),
  };
}

/**
 * Matches a SyncTeX `Input:` path (which may be absolute, Windows-slashed, or
 * prefixed with `./`) against the active project's relative file tabs.
 */
export function matchProjectFile(
  syncTexPath: string,
  projectFiles: readonly string[],
  basenameFn: (p: string) => string = syncTexBasename,
): string | null {
  if (projectFiles.length === 0) return null;
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  const target = norm(syncTexPath);

  // 1. Exact or relative-suffix match (handles subdirectories like chapters/one.tex)
  for (const file of projectFiles) {
    const nf = norm(file);
    if (target === nf || target.endsWith(`/${nf}`)) return file;
  }

  // 2. Basename fallback via papyr-core's syncTexBasename
  const base = basenameFn(syncTexPath).toLowerCase();
  if (!base) return null;
  for (const file of projectFiles) {
    if (basenameFn(file).toLowerCase() === base) return file;
  }
  return null;
}

export interface SyncTexController {
  /** True when parsed SyncTeX records are loaded for the active project. */
  available: boolean;
  /** Map a source `(file, 1-based line)` to a PDF location. */
  forwardSearch(file: string, line: number): ForwardResult | null;
  /** Map a PDF `(1-based page, xPt, yPt)` to a source file & line. */
  inverseSearch(page: number, xPt: number, yPt: number): InverseResult | null;
}

/**
 * Owns the parsed `papyr-core` WebAssembly `SyncTex` instance for the active
 * project and frees its WASM memory whenever the build or project changes (#2).
 */
export function useSyncTex(projectId: string | null): SyncTexController {
  const raw = useAppStore(s => s.compiledSynctex);
  const synctexProjectId = useAppStore(s => s.compiledSynctexProjectId);
  const activeRaw = projectId && synctexProjectId === projectId ? raw : null;

  const instanceRef = useRef<SyncTex | null>(null);
  const [available, setAvailable] = useState(false);

  useEffect(() => {
    if (instanceRef.current) {
      instanceRef.current.free();
      instanceRef.current = null;
    }
    if (!activeRaw) {
      setAvailable(false);
      return;
    }
    try {
      const parsed = new SyncTex(activeRaw);
      if (parsed.recordCount > 0) {
        instanceRef.current = parsed;
        setAvailable(true);
      } else {
        parsed.free();
        setAvailable(false);
      }
    } catch (e) {
      console.warn('Could not parse SyncTeX data:', e);
      setAvailable(false);
    }

    return () => {
      if (instanceRef.current) {
        instanceRef.current.free();
        instanceRef.current = null;
      }
    };
  }, [activeRaw]);

  const forwardSearch = useCallback((file: string, line: number): ForwardResult | null => {
    const inst = instanceRef.current;
    if (!inst || line <= 0) return null;
    try {
      return inst.forwardSearch(file, line);
    } catch {
      return null;
    }
  }, []);

  const inverseSearch = useCallback((page: number, xPt: number, yPt: number): InverseResult | null => {
    const inst = instanceRef.current;
    if (!inst || page <= 0) return null;
    try {
      return inst.inverseSearch(page, xPt, yPt);
    } catch {
      return null;
    }
  }, []);

  return { available, forwardSearch, inverseSearch };
}
