import type { PDFDocumentProxy, PDFPageProxy, PageViewport } from 'pdfjs-dist';

export interface PdfCitationHotspot {
  key: string;
  kind: 'citation' | 'reference';
  /** Fractions of the page in viewport coordinates, independent of zoom. */
  left: number;
  top: number;
  width: number;
  height: number;
}

interface BibliographyAnchor {
  key: string;
  x: number;
  y: number;
}

function linkTarget(dest: unknown, keys: ReadonlySet<string>) {
  // Match the complete named destination. Citation numbers and author names
  // are presentation and can refer to different sources in the same PDF.
  if (typeof dest !== 'string' || !dest.startsWith('cite.')) return null;
  const key = dest.slice('cite.'.length);
  if (keys.has(key)) return key;
  // BibLaTeX prefixes cite keys with the numeric reference section.
  const unscoped = key.match(/^\d+@(.+)$/)?.[1];
  return unscoped && keys.has(unscoped) ? unscoped : null;
}

function toHotspot(
  viewport: PageViewport, rectangle: unknown, key: string, kind: PdfCitationHotspot['kind'],
): PdfCitationHotspot | null {
  if (!Array.isArray(rectangle) || rectangle.length !== 4 || !rectangle.every(Number.isFinite)) return null;
  const [x0, y0, x1, y1] = rectangle;
  const [a, b] = viewport.convertToViewportPoint(x0, y0);
  const [c, d] = viewport.convertToViewportPoint(x1, y1);
  const left = Math.max(0, Math.min(a, c));
  const right = Math.min(viewport.width, Math.max(a, c));
  const top = Math.max(0, Math.min(b, d));
  const bottom = Math.min(viewport.height, Math.max(b, d));
  if (!(right > left && bottom > top)) return null;
  return {
    key, kind, left: left / viewport.width, top: top / viewport.height,
    width: (right - left) / viewport.width, height: (bottom - top) / viewport.height,
  };
}

async function bibliographyAnchors(pdf: PDFDocumentProxy, keys: ReadonlySet<string>) {
  const byPage = new Map<number, BibliographyAnchor[]>();
  const destinations = await pdf.getDestinations();
  for (const [name, dest] of destinations) {
    const key = linkTarget(name, keys);
    if (!key || dest[1]?.name !== 'XYZ' || !Number.isFinite(dest[2]) || !Number.isFinite(dest[3])) continue;
    const [pageRef, , x, y] = dest;
    const index = typeof pageRef === 'number' ? pageRef : await pdf.getPageIndex(pageRef).catch(() => -1);
    if (index < 0 || index >= pdf.numPages) continue;
    const anchors = byPage.get(index) ?? [];
    anchors.push({ key, x, y });
    byPage.set(index, anchors);
  }
  return byPage;
}

async function bibliographyHotspots(
  page: PDFPageProxy, viewport: PageViewport, anchors: readonly BibliographyAnchor[],
): Promise<PdfCitationHotspot[]> {
  if (!anchors.length) return [];
  const items = (await page.getTextContent()).items.flatMap(item => {
    if (!('str' in item) || !item.str.trim() || !(item.width > 0 && item.height > 0)) return [];
    // BibTeX writes horizontal rows. Avoid attaching the target to any
    // nearby rotated or vertical text whose geometry cannot match that row.
    const [a, b, , , x, y] = item.transform;
    if (!(a > 0 && Math.abs(b) < 0.1 && Number.isFinite(x) && Number.isFinite(y))) return [];
    return [{ x, y, width: item.width, height: item.height }];
  });

  const starts = new Map<number, string[]>();
  for (const { key, x, y } of anchors) {
    // Hyperref places this anchor at the start of the entry and raises it
    // by the baseline skip. Require a unique first row at that exact X.
    const candidates = items.flatMap((item, index) => {
      const offset = (y - item.y) / item.height;
      return Math.abs(item.x - x) <= 1.25 && offset >= 0.75 && offset <= 2.2 ? [index] : [];
    });
    if (candidates.length !== 1) continue;
    const index = candidates[0];
    const matches = starts.get(index) ?? [];
    matches.push(key);
    starts.set(index, matches);
  }

  const hotspots: PdfCitationHotspot[] = [];
  for (const [index, matches] of starts) {
    if (matches.length !== 1) continue;
    const start = items[index];
    let right = start.x + start.width;
    let height = start.height;
    // A single row can contain several PDF.js runs (italics, URLs, etc.).
    // Do not consume a different column or an unbounded continuation.
    for (let i = index + 1; i < items.length; i++) {
      const item = items[i];
      if (starts.has(i) || Math.abs(item.y - start.y) > 1.2 || item.x < start.x || item.x - right > 2 * height) break;
      right = Math.max(right, item.x + item.width);
      height = Math.max(height, item.height);
    }
    const hotspot = toHotspot(viewport, [start.x, start.y - 0.2 * height, right, start.y + 0.85 * height], matches[0], 'reference');
    if (hotspot) hotspots.push(hotspot);
  }
  return hotspots;
}

/** Streams hotspots page by page so a long PDF does not postpone all links. */
export async function scanPdfCitationHotspots(
  pdf: PDFDocumentProxy, keys: ReadonlySet<string>,
  onPage: (index: number, hotspots: PdfCitationHotspot[]) => void,
  isCurrent: () => boolean,
): Promise<boolean> {
  const anchors = await bibliographyAnchors(pdf, keys).catch(() => new Map<number, BibliographyAnchor[]>());
  let available = anchors.size > 0;
  for (let index = 0; index < pdf.numPages && isCurrent(); index++) {
    const page = await pdf.getPage(index + 1).catch(() => null);
    if (!page || !isCurrent()) continue;
    const viewport = page.getViewport({ scale: 1 });
    const annotations = await page.getAnnotations({ intent: 'display' }).catch(() => []);
    const hotspots: PdfCitationHotspot[] = [];
    for (const annotation of annotations) {
      if (annotation.subtype !== 'Link') continue;
      const key = linkTarget(annotation.dest, keys);
      if (!key) continue;
      const hotspot = toHotspot(viewport, annotation.rect, key, 'citation');
      if (hotspot) hotspots.push(hotspot);
    }
    hotspots.push(...await bibliographyHotspots(page, viewport, anchors.get(index) ?? []).catch(() => []));
    if (hotspots.length && isCurrent()) {
      available = true;
      onPage(index, hotspots.sort((a, b) => a.top - b.top || a.left - b.left));
    }
  }
  return available;
}
