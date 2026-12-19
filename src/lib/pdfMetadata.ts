import type { ParsedMetadata } from '../api/types';
import { PDFJS_SAFE_OPTIONS, closePdf } from './pdfjsOptions';

function isAsciiDigit(b: number): boolean {
  return b >= 0x30 && b <= 0x39;
}

function endsDoi(byte: number): boolean {
  if (byte >= 0x80 || byte <= 0x20 || byte === 0x7f) return true;
  // ()<>'"}\}[]
  return (
    byte === 0x29 || // ')'
    byte === 0x3c || // '<'
    byte === 0x3e || // '>'
    byte === 0x22 || // '"'
    byte === 0x27 || // '\''
    byte === 0x7d || // '}'
    byte === 0x5d    // ']'
  );
}

function doiAt(bytes: Uint8Array, start: number): string | null {
  let pos = start + 3;
  let registrant = 0;
  while (pos < bytes.length && isAsciiDigit(bytes[pos])) {
    registrant++;
    pos++;
    if (registrant > 9) return null;
  }
  if (registrant < 4 || registrant > 9) return null;
  if (pos >= bytes.length || bytes[pos] !== 0x2f /* '/' */) return null;

  const suffixStart = pos + 1;
  let end = suffixStart;
  while (end < bytes.length && !endsDoi(bytes[end])) {
    end++;
  }
  while (
    end > suffixStart
    && (bytes[end - 1] === 0x2e /* '.' */
      || bytes[end - 1] === 0x2c /* ',' */
      || bytes[end - 1] === 0x3b /* ';' */
      || bytes[end - 1] === 0x3a /* ':' */)
  ) {
    end--;
  }
  if (end === suffixStart) return null;
  return new TextDecoder('ascii').decode(bytes.subarray(start, end));
}

/**
 * Finds the first DOI in raw PDF bytes or text, matching `papyr_core::find_doi`:
 * `10.` + 4–9 digit registrant + `/` + suffix, stripping trailing `.,;:`.
 */
export function findDoi(input: Uint8Array | string): string | null {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  for (let i = 0; i + 3 <= bytes.length; i++) {
    if (bytes[i] === 0x31 && bytes[i + 1] === 0x30 && bytes[i + 2] === 0x2e) {
      const precededByDigit = i > 0 && isAsciiDigit(bytes[i - 1]);
      if (!precededByDigit) {
        const doi = doiAt(bytes, i);
        if (doi) return doi;
      }
    }
  }
  return null;
}

/** Parses a PDF Info dictionary date (`D:20240519...`) or ISO date into a plausible year. */
export function parsePdfCreationYear(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  // Some PDF producers omit the D: prefix or supply only the year.
  const match = value.match(/^(?:D:)?(\d{4})(?:\d{2}){0,5}(?:Z|[+-]\d{2}'?\d{2}'?)?$/)
    ?? value.match(/^(\d{4})-\d{2}(?:-\d{2}(?:$|T|\s)|$)/);
  if (!match) return null;
  const yr = Number(match[1]);
  const maxYear = new Date().getFullYear() + 1;
  return yr >= 1900 && yr <= maxYear ? yr : null;
}

function cleanMetaString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/\s+/g, ' ').trim();
  if (!trimmed || /^untitled$/i.test(trimmed)) return null;
  return trimmed;
}

/**
 * Extracts title, author, year, and DOI locally from PDF bytes without making
 * any external network requests. Safe to call in environments without a PDF
 * worker (falls back cleanly to raw byte DOI scanning).
 */
export async function extractLocalPdfMetadata(bytes: Uint8Array): Promise<ParsedMetadata> {
  let title: string | null = null;
  let author: string | null = null;
  let year: number | null = null;
  let doi: string | null = findDoi(bytes);

  try {
    const pdfjsLib = await import('pdfjs-dist');
    if (typeof window !== 'undefined' && !pdfjsLib.GlobalWorkerOptions.workerSrc) {
      const workerMod = await import('pdfjs-dist/build/pdf.worker.mjs?url');
      pdfjsLib.GlobalWorkerOptions.workerSrc = workerMod.default;
    }

    const task = pdfjsLib.getDocument({
      data: bytes.slice(),
      ...PDFJS_SAFE_OPTIONS,
    });
    const pdf = await task.promise;
    try {
      const meta = await pdf.getMetadata().catch(() => null);
      const info = (meta?.info ?? {}) as Record<string, unknown>;
      const xmp = meta?.metadata;

      title = cleanMetaString(info.Title)
        ?? cleanMetaString(xmp?.get?.('dc:title'));
      author = cleanMetaString(info.Author)
        ?? cleanMetaString(xmp?.get?.('dc:creator'));
      year = parsePdfCreationYear(info.CreationDate)
        ?? parsePdfCreationYear(info.ModDate)
        ?? parsePdfCreationYear(xmp?.get?.('xmp:createdate'));

      if (!doi) {
        const xmpDoi = xmp?.get?.('prism:doi') ?? xmp?.get?.('pdfx:doi');
        if (typeof xmpDoi === 'string') doi = findDoi(xmpDoi);
      }

      if (pdf.numPages > 0 && (!doi || !year || !title)) {
        const page = await pdf.getPage(1);
        const content = await page.getTextContent();
        const pageText = content.items
          .map((item) => ('str' in item ? item.str : ''))
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim();

        if (!doi && pageText) {
          doi = findDoi(pageText);
        }
        if (!year && pageText) {
          const yearMatch = pageText.match(/\b(19[6-9]\d|20[0-3]\d)\b/);
          if (yearMatch) {
            year = Number(yearMatch[1]);
          }
        }
      }
    } finally {
      closePdf(pdf);
    }
  } catch {
    // Environments without a PDF worker (e.g., jsdom tests or malformed PDFs)
    // still get the raw-byte DOI scan cleanly.
  }

  return { title, author, year, doi };
}
