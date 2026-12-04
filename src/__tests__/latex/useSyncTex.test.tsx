import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import {
  clientPointToPdfPoint,
  matchProjectFile,
  pdfRectToCssBox,
  useSyncTex,
} from '../../components/latex/useSyncTex';
import { CSS_PX_PER_PT } from '../../components/latex/previewGeometry';
import { useAppStore } from '../../store/useAppStore';

const SP_PER_PDF_POINT = 65781.76;
const sp = (pt: number) => Math.round(pt * SP_PER_PDF_POINT);

const SAMPLE_SYNCTEX = [
  'SyncTeX Version:1',
  'Input:1:/tmp/project/main.tex',
  'Input:2:/tmp/project/chapters/intro.tex',
  'Output:pdf',
  'Magnification:1000',
  'Unit:1',
  'X Offset:0',
  'Y Offset:0',
  'Content:',
  '{1',
  `h1,12:${sp(72)},${sp(120)}:${sp(240)},${sp(12)},${sp(3)}`,
  `h2,5:${sp(72)},${sp(260)}:${sp(300)},${sp(12)},${sp(3)}`,
  '}1',
  '{2',
  `h1,48:${sp(72)},${sp(180)}:${sp(200)},${sp(12)},${sp(3)}`,
  '}2',
  'Postamble:',
].join('\n');

beforeEach(() => {
  useAppStore.setState({
    compiledSynctex: null,
    compiledSynctexProjectId: null,
  });
});

afterEach(() => {
  useAppStore.setState({
    compiledSynctex: null,
    compiledSynctexProjectId: null,
  });
});

describe('SyncTeX coordinate helpers', () => {
  it('converts client pointer offsets to PDF points at any zoom', () => {
    const rect = { left: 100, top: 50 };
    // At 100% zoom, 4/3 CSS px = 1 PDF point.
    const pt100 = clientPointToPdfPoint(100 + 72 * CSS_PX_PER_PT, 50 + 144 * CSS_PX_PER_PT, rect, 100);
    expect(pt100.x).toBeCloseTo(72, 4);
    expect(pt100.y).toBeCloseTo(144, 4);

    // At 150% zoom, 2 CSS px = 1 PDF point.
    const pt150 = clientPointToPdfPoint(100 + 144, 50 + 200, rect, 150);
    expect(pt150.x).toBeCloseTo(72, 4);
    expect(pt150.y).toBeCloseTo(100, 4);

    // Clamps points slightly outside top-left edge to 0.
    expect(clientPointToPdfPoint(90, 40, rect, 100)).toEqual({ x: 0, y: 0 });
  });

  it('converts PDF point rectangles to CSS boxes with minimum visible dimensions', () => {
    const box = pdfRectToCssBox({ x: 72, y: 108, width: 240, height: 15 }, 100);
    expect(box.left).toBeCloseTo(96, 4);
    expect(box.top).toBeCloseTo(144, 4);
    expect(box.width).toBeCloseTo(320, 4);
    expect(box.height).toBeCloseTo(20, 4);

    const tiny = pdfRectToCssBox({ x: 0, y: 0, width: 0, height: 0 }, 100);
    expect(tiny.width).toBeGreaterThanOrEqual(12);
    expect(tiny.height).toBeGreaterThanOrEqual(10);
  });

  it('matches SyncTeX input paths against project tabs across OS path styles', () => {
    const files = ['main.tex', 'chapters/intro.tex', 'references.bib'];
    expect(matchProjectFile('/tmp/project/main.tex', files)).toBe('main.tex');
    expect(matchProjectFile('./chapters/intro.tex', files)).toBe('chapters/intro.tex');
    expect(matchProjectFile('C:\\Users\\demo\\project\\chapters\\intro.tex', files)).toBe('chapters/intro.tex');
    expect(matchProjectFile('/other/path/intro.tex', files)).toBe('chapters/intro.tex');
    expect(matchProjectFile('/tmp/unknown.tex', files)).toBeNull();
  });
});

describe('useSyncTex hook (real papyr-core WASM)', () => {
  it('performs forward and inverse search for the active project and respects project isolation', () => {
    const { result, rerender, unmount } = renderHook(
      ({ projectId }) => useSyncTex(projectId),
      { initialProps: { projectId: 'proj-1' as string | null } },
    );

    expect(result.current.available).toBe(false);
    expect(result.current.forwardSearch('main.tex', 12)).toBeNull();

    act(() => {
      useAppStore.getState().setCompiledSynctex(SAMPLE_SYNCTEX, 'proj-1');
    });

    expect(result.current.available).toBe(true);

    const fwd = result.current.forwardSearch('main.tex', 12);
    expect(fwd).not.toBeNull();
    expect(fwd!.page).toBe(1);
    expect(fwd!.x).toBeCloseTo(72, 1);

    const fwdPage2 = result.current.forwardSearch('main.tex', 48);
    expect(fwdPage2?.page).toBe(2);

    const inv = result.current.inverseSearch(1, 100, 255);
    expect(inv).not.toBeNull();
    expect(inv!.file).toContain('intro.tex');
    expect(inv!.line).toBe(5);

    // Switching to another project hides proj-1's SyncTeX data.
    rerender({ projectId: 'proj-2' });
    expect(result.current.available).toBe(false);
    expect(result.current.forwardSearch('main.tex', 12)).toBeNull();

    // Unmount cleanly frees the WASM instance without throwing.
    unmount();
  });
});
