import { describe, it, expect, vi } from 'vitest';
import { render, act } from '@testing-library/react';

/**
 * GHSA-hq66-cqwq-w95j: a crafted PDF could get pdf.js to run script through
 * its eval-based font path. The CSP (no unsafe-eval) blunts it, but secure
 * link keys live in this page, so the library viewer also turns that path
 * off explicitly (#101).
 */

const getDocument = vi.hoisted(() => vi.fn((..._args: unknown[]) => ({ promise: new Promise(() => {}) })));
vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: (...args: unknown[]) => getDocument(...args),
  TextLayer: vi.fn(),
}));
vi.mock('pdfjs-dist/build/pdf.worker.mjs?url', () => ({ default: '' }));
vi.mock('pdfjs-dist/web/pdf_viewer.css', () => ({}));
vi.mock('../../api', () => ({ api: { readPdfBytes: vi.fn(async () => btoa('%PDF-1.4')) }, isTauri: false }));

import { PDFJSViewer } from '../../components/PDFJSViewer';

describe('PDFJSViewer hardening (#101)', () => {
  it('opens documents with isEvalSupported: false', async () => {
    render(<PDFJSViewer docId="d1" page={1} onNumPages={() => {}} onSelection={() => {}} />);
    await act(async () => { await new Promise(r => setTimeout(r, 10)); });
    expect(getDocument).toHaveBeenCalledTimes(1);
    expect(getDocument.mock.calls[0][0]).toMatchObject({ isEvalSupported: false });
  });
});
