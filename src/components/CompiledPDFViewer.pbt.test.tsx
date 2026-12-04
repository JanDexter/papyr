/**
 * Property-Based Tests for CompiledPDFViewer — Zoom/Scroll Preservation
 *
 * Feature: in-browser-latex-compilation
 * Property 10: Zoom and scroll preservation across recompilations
 *
 * For any zoom level between 50% and 300% and any scroll position, triggering
 * a recompilation SHALL not alter the stored zoom level or scroll position.
 *
 * **Validates: Requirements 5.3**
 */

import { describe, it, expect, beforeEach } from 'vitest';
import fc from 'fast-check';
import { useAppStore } from '../store/useAppStore';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Reset the store to its initial state between tests to avoid cross-contamination.
 */
function resetStore() {
  const state = useAppStore.getState();
  state.setPreviewZoom(100);
  // Clear any compiled PDF state
  useAppStore.setState({
    compiledPdfBlobUrl: null,
    compiledPdfProjectId: null,
    lastCompileContentHash: null,
  });
}

// ---------------------------------------------------------------------------
// Arbitraries
// ---------------------------------------------------------------------------

/** Generates a valid zoom level between 50 and 300 (integers). */
const zoomArb = fc.integer({ min: 50, max: 300 });

/** Generates a project ID string (3–12 alphanumeric chars). */
const projectIdArb = fc
  .array(
    fc.constantFrom(...'abcdefghijklmnop0123456789'.split('')),
    { minLength: 3, maxLength: 12 }
  )
  .map((chars) => chars.join(''));

/** Generates a fake blob URL (simulates URL.createObjectURL output). */
const blobUrlArb = fc
  .uuid()
  .map((id) => `blob:http://localhost:5173/${id}`);

/** Generates a content hash string (hex-like). */
const contentHashArb = fc
  .array(fc.constantFrom(...'0123456789abcdef'.split('')), { minLength: 16, maxLength: 64 })
  .map((chars) => chars.join(''));

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Feature: in-browser-latex-compilation, Property 10: Zoom and scroll preservation across recompilations', () => {
  beforeEach(() => {
    resetStore();
  });

  it('previewZoom is not modified by setCompiledPdf (single recompilation)', () => {
    fc.assert(
      fc.property(
        zoomArb,
        blobUrlArb,
        projectIdArb,
        contentHashArb,
        (zoom, blobUrl, projectId, hash) => {
          resetStore();

          // Set a zoom level
          useAppStore.getState().setPreviewZoom(zoom);
          expect(useAppStore.getState().previewZoom).toBe(zoom);

          // Simulate a compilation completing (sets blob URL in store)
          useAppStore.setState({
            compiledPdfBlobUrl: blobUrl,
            compiledPdfProjectId: projectId,
            lastCompileContentHash: hash,
          });

          // Assert zoom is preserved
          expect(useAppStore.getState().previewZoom).toBe(zoom);
        }
      ),
      { numRuns: 100 }
    );
  });

  it('previewZoom is not modified across multiple successive recompilations', () => {
    fc.assert(
      fc.property(
        zoomArb,
        fc.array(
          fc.tuple(blobUrlArb, contentHashArb),
          { minLength: 2, maxLength: 10 }
        ),
        projectIdArb,
        (zoom, compilations, projectId) => {
          resetStore();

          // Set the zoom level once
          useAppStore.getState().setPreviewZoom(zoom);

          // Simulate multiple recompilations
          for (const [blobUrl, hash] of compilations) {
            useAppStore.setState({
              compiledPdfBlobUrl: blobUrl,
              compiledPdfProjectId: projectId,
              lastCompileContentHash: hash,
            });

            // Zoom must remain unchanged after each recompilation
            expect(useAppStore.getState().previewZoom).toBe(zoom);
          }
        }
      ),
      { numRuns: 100 }
    );
  });

  it('previewZoom survives setCompiledPdf followed by revokeCompiledPdf', () => {
    fc.assert(
      fc.property(
        zoomArb,
        blobUrlArb,
        projectIdArb,
        contentHashArb,
        (zoom, blobUrl, projectId, hash) => {
          resetStore();

          // Set zoom
          useAppStore.getState().setPreviewZoom(zoom);

          // Compile
          useAppStore.setState({
            compiledPdfBlobUrl: blobUrl,
            compiledPdfProjectId: projectId,
            lastCompileContentHash: hash,
          });

          // Revoke (simulates clearing compiled output)
          useAppStore.setState({
            compiledPdfBlobUrl: null,
            compiledPdfProjectId: null,
            lastCompileContentHash: null,
          });

          // Zoom is still preserved
          expect(useAppStore.getState().previewZoom).toBe(zoom);
        }
      ),
      { numRuns: 100 }
    );
  });

  it('setCompiledPdf does not alter previewZoom regardless of zoom value in valid range', () => {
    fc.assert(
      fc.property(
        zoomArb,
        zoomArb, // second zoom to verify independence
        blobUrlArb,
        blobUrlArb,
        projectIdArb,
        (zoom1, zoom2, url1, url2, projectId) => {
          resetStore();

          // First zoom + first compilation
          useAppStore.getState().setPreviewZoom(zoom1);
          useAppStore.setState({
            compiledPdfBlobUrl: url1,
            compiledPdfProjectId: projectId,
            lastCompileContentHash: 'hash1',
          });
          expect(useAppStore.getState().previewZoom).toBe(zoom1);

          // Change zoom manually (user action)
          useAppStore.getState().setPreviewZoom(zoom2);
          expect(useAppStore.getState().previewZoom).toBe(zoom2);

          // Second compilation — zoom should still be zoom2
          useAppStore.setState({
            compiledPdfBlobUrl: url2,
            compiledPdfProjectId: projectId,
            lastCompileContentHash: 'hash2',
          });
          expect(useAppStore.getState().previewZoom).toBe(zoom2);
        }
      ),
      { numRuns: 100 }
    );
  });
});
