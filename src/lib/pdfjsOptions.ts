/**
 * Shared pdf.js settings (#101).
 *
 * GHSA-hq66-cqwq-w95j: in pdfjs-dist before 6.2.108, opening a crafted PDF
 * could make pdf.js run script through its eval-based font path. The app
 * now ships a fixed 6.x, and the CSP has no unsafe-eval, but secure-link
 * keys live in this page, so `isEvalSupported: false` is still passed on
 * every getDocument call: should a future version bring an eval path back
 * behind that option, it stays off here rather than being left to pdf.js's
 * feature detection.
 */
import type { PDFDocumentProxy } from 'pdfjs-dist';

export const PDFJS_SAFE_OPTIONS = { isEvalSupported: false } as const;

/**
 * Releases a document and its worker. pdf.js 6 dropped
 * `PDFDocumentProxy.destroy()`; the loading task owns that now.
 */
export function closePdf(doc: PDFDocumentProxy | null | undefined): void {
  const task = doc?.loadingTask;
  if (task) void task.destroy().catch(() => {});
}
