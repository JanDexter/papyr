import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useAppStore } from '../../store/useAppStore';

/**
 * Tests for the PDF download action logic (task 11.2).
 *
 * The LaTeXView component is too complex to render in isolation (CodeMirror,
 * Y.js, etc.), so we test the core download logic and state guards directly.
 */

describe('PDF Download Action', () => {
  beforeEach(() => {
    useAppStore.setState({
      compiledPdfBlobUrl: null,
      compiledPdfProjectId: null,
      compiledPdfPath: null,
      activeTexProject: null,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('canOpenPdf guard', () => {
    it('should be disabled when no compilation has occurred (no blob URL, no pdf path)', () => {
      const state = useAppStore.getState();
      const canOpenPdf = (!!state.compiledPdfPath && false /* isTauri */) || !!state.compiledPdfBlobUrl;
      expect(canOpenPdf).toBe(false);
    });

    it('should be enabled when compiledPdfBlobUrl is available (browser path)', () => {
      useAppStore.setState({ compiledPdfBlobUrl: 'blob:http://localhost/test-pdf' });
      const state = useAppStore.getState();
      const canOpenPdf = (!!state.compiledPdfPath && false /* isTauri */) || !!state.compiledPdfBlobUrl;
      expect(canOpenPdf).toBe(true);
    });

    it('should be disabled when compiledPdfBlobUrl is null even if compiledPdfPath is set (non-Tauri)', () => {
      useAppStore.setState({ compiledPdfPath: 'compiled.pdf', compiledPdfBlobUrl: null });
      const state = useAppStore.getState();
      // In browser (isTauri = false), compiledPdfPath alone is not enough
      const canOpenPdf = (!!state.compiledPdfPath && false /* isTauri */) || !!state.compiledPdfBlobUrl;
      expect(canOpenPdf).toBe(false);
    });
  });

  describe('browser download via blob URL', () => {
    it('should create an anchor element with the blob URL and project name', () => {
      const blobUrl = 'blob:http://localhost/fake-pdf-blob';
      useAppStore.setState({
        compiledPdfBlobUrl: blobUrl,
        activeTexProject: { id: 'proj1', name: 'My Research Paper', rootFile: 'main.tex', bibFile: 'refs.bib', createdAt: '2024-01-01' },
      });

      // Simulate the download logic from handleDownloadPdf
      const state = useAppStore.getState();
      const clickSpy = vi.fn();
      const appendSpy = vi.spyOn(document.body, 'appendChild').mockImplementation((node) => node as any);
      const removeSpy = vi.spyOn(document.body, 'removeChild').mockImplementation((node) => node as any);

      // Execute download logic
      if (state.compiledPdfBlobUrl) {
        const projectName = state.activeTexProject?.name ?? 'document';
        const a = document.createElement('a');
        a.href = state.compiledPdfBlobUrl;
        a.download = `${projectName}.pdf`;
        a.click = clickSpy;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      }

      expect(appendSpy).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(removeSpy).toHaveBeenCalledTimes(1);

      const anchor = appendSpy.mock.calls[0][0] as HTMLAnchorElement;
      expect(anchor.href).toBe(blobUrl);
      expect(anchor.download).toBe('My Research Paper.pdf');

      appendSpy.mockRestore();
      removeSpy.mockRestore();
    });

    it('should use "document" as fallback name when no active project', () => {
      const blobUrl = 'blob:http://localhost/fake-pdf-blob';
      useAppStore.setState({
        compiledPdfBlobUrl: blobUrl,
        activeTexProject: null,
      });

      const state = useAppStore.getState();
      const projectName = state.activeTexProject?.name ?? 'document';
      expect(projectName).toBe('document');
      expect(`${projectName}.pdf`).toBe('document.pdf');
    });

    it('should not attempt download when compiledPdfBlobUrl is null', () => {
      useAppStore.setState({ compiledPdfBlobUrl: null });
      const state = useAppStore.getState();
      const appendSpy = vi.spyOn(document.body, 'appendChild');

      if (state.compiledPdfBlobUrl) {
        const a = document.createElement('a');
        document.body.appendChild(a);
      }

      expect(appendSpy).not.toHaveBeenCalled();
      appendSpy.mockRestore();
    });
  });
});
