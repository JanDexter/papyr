import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, cleanup, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { invoke, __setMockResponse, __clearMockResponses } from '../../__mocks__/@tauri-apps/api/core';

/**
 * #83: a successful desktop compile never reached the preview. compile_latex
 * returns a file path, the viewer only renders a blob URL, and nothing
 * connected the two, so the pane said "Not compiled yet" beside a "Compiled"
 * toast.
 *
 * `isTauri` is true here (the test setup defines __TAURI_INTERNALS__).
 */

const { cleanCompile, getDocument } = vi.hoisted(() => ({
  cleanCompile: vi.fn(() => Promise.resolve()),
  getDocument: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => import('../../__mocks__/@tauri-apps/api/core'));
vi.mock('../../compiler/CompilationService', () => ({
  getCompilationService: () => ({
    initialize: vi.fn(() => Promise.resolve()), cleanCompile, state: 'unloaded',
  }),
}));
vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: (...args: unknown[]) => getDocument(...args),
}));
vi.mock('pdfjs-dist/build/pdf.worker.mjs?url', () => ({ default: '' }));
vi.mock('pdfjs-dist/web/pdf_viewer.css', () => ({}));

import { LaTeXView } from '../../components/views/LaTeXView';
import { useAppStore } from '../../store/useAppStore';

// jsdom has no layout, and CodeMirror measures text through Range rects.
Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect();

const PROJECT_A = {
  id: 'proj-a', name: 'Thesis', rootFile: 'main.tex', bibFile: 'references.bib',
  createdAt: '2024-01-01T00:00:00Z',
};
const PROJECT_B = {
  id: 'proj-b', name: 'Paper', rootFile: 'main.tex', bibFile: 'references.bib',
  createdAt: '2024-01-02T00:00:00Z',
};

const PDF_TEXT = '%PDF-1.5 two pages';
const PDF_BASE64 = btoa(PDF_TEXT);

/** A two-page pdf.js document that "renders" instantly. */
function fakeDoc() {
  const page = {
    getViewport: ({ scale }: { scale: number }) => ({ width: 612 * scale, height: 792 * scale }),
    render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
    cleanup: vi.fn(),
  };
  return { numPages: 2, getPage: vi.fn(() => Promise.resolve(page)), destroy: vi.fn() };
}

const createdBlobs: Blob[] = [];
let createObjectURL: ReturnType<typeof vi.fn>;
let revokeObjectURL: ReturnType<typeof vi.fn>;

async function settle(ms = 30) {
  await act(async () => { await new Promise(r => setTimeout(r, ms)); });
}

async function mountView() {
  render(<LaTeXView />);
  await settle(0);
}

function commandsInvoked(): string[] {
  return invoke.mock.calls.map(c => c[0] as string);
}

beforeEach(() => {
  __clearMockResponses();
  __setMockResponse('native_pdflatex_available', true);
  invoke.mockClear();
  __setMockResponse('list_tex_files', ['main.tex', 'references.bib']);
  __setMockResponse('read_tex_file', '\\documentclass{article}\\begin{document}x\\end{document}');
  __setMockResponse('compile_latex', { errors: [], pdfPath: 'C:/data/tex/proj-a/main.pdf' });
  __setMockResponse('read_compiled_pdf', PDF_BASE64);
  __setMockResponse('clean_tex_aux', ['main.aux', 'main.log']);
  cleanCompile.mockClear();
  getDocument.mockReset();
  getDocument.mockImplementation(() => ({ promise: Promise.resolve(fakeDoc()) }));

  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({})) as unknown as typeof HTMLCanvasElement.prototype.getContext;

  createdBlobs.length = 0;
  let n = 0;
  createObjectURL = vi.fn((blob: Blob) => { createdBlobs.push(blob); return `blob:papyr-test/${++n}`; });
  revokeObjectURL = vi.fn();
  URL.createObjectURL = createObjectURL as unknown as typeof URL.createObjectURL;
  URL.revokeObjectURL = revokeObjectURL as unknown as typeof URL.revokeObjectURL;

  useAppStore.setState({
    isLoading: false,
    texProjects: [PROJECT_A, PROJECT_B],
    activeTexProject: PROJECT_A,
    useNativePdflatex: true,
    nativePdflatexAvailable: null,
    isCompiling: false,
    compileErrors: [],
    rawCompileLog: '',
    compiledPdfPath: null,
    compiledPdfBlobUrl: null,
    compiledPdfProjectId: null,
    lastCompileContentHash: null,
    centerMode: 'split',
    zoomMode: 'manual',
    previewZoom: 100,
    engineState: 'unloaded',
    engineError: null,
  });
});

afterEach(() => {
  cleanup();
});

describe('desktop compile reaches the preview (#83)', () => {
  it('publishes the compiled PDF to the store as a blob URL for that project', async () => {
    await mountView();
    await userEvent.click(screen.getByRole('button', { name: /Recompile/ }));
    await waitFor(() => expect(useAppStore.getState().compiledPdfBlobUrl).toBe('blob:papyr-test/1'));

    const s = useAppStore.getState();
    expect(s.compiledPdfProjectId).toBe('proj-a');
    expect(s.lastCompileContentHash).toBeTruthy();
    // The path is kept for "open in the system viewer".
    expect(s.compiledPdfPath).toBe('C:/data/tex/proj-a/main.pdf');
  });

  it('asks the backend for the bytes by project id, never by path', async () => {
    await mountView();
    await userEvent.click(screen.getByRole('button', { name: /Recompile/ }));
    await waitFor(() => expect(commandsInvoked()).toContain('read_compiled_pdf'));

    const call = invoke.mock.calls.find(c => c[0] === 'read_compiled_pdf')!;
    expect(call[1]).toEqual({ projectId: 'proj-a' });
  });

  it('hands pdf.js the exact bytes the backend returned, typed as a PDF', async () => {
    await mountView();
    await userEvent.click(screen.getByRole('button', { name: /Recompile/ }));
    await waitFor(() => expect(createdBlobs).toHaveLength(1));

    expect(createdBlobs[0].type).toBe('application/pdf');
    expect(await createdBlobs[0].text()).toBe(PDF_TEXT);
  });

  it('renders the pages in place of the placeholder', async () => {
    await mountView();
    expect(screen.getByText('Not compiled yet')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /Recompile/ }));
    await waitFor(() => expect(getDocument).toHaveBeenCalledWith({ url: 'blob:papyr-test/1', isEvalSupported: false }));
    await settle();

    expect(screen.queryByText('Not compiled yet')).toBeNull();
    expect(screen.queryByText('No PDF produced')).toBeNull();
    expect(screen.getByText('1 / 2')).toBeInTheDocument();
  });

  it('does not fetch a PDF when the compile reported errors', async () => {
    __setMockResponse('compile_latex', {
      errors: [{ line: 4, message: 'Undefined control sequence.', type: 'error' }],
      pdfPath: null,
    });
    await mountView();
    await userEvent.click(screen.getByRole('button', { name: /Recompile/ }));
    await waitFor(() => expect(useAppStore.getState().compileErrors).toHaveLength(1));
    await settle();

    expect(commandsInvoked()).not.toContain('read_compiled_pdf');
    expect(useAppStore.getState().compiledPdfBlobUrl).toBeNull();
    expect(screen.getByText('No PDF produced')).toBeInTheDocument();
  });

  it('reports it, and claims no success, when the compiled PDF cannot be loaded', async () => {
    __setMockResponse('read_compiled_pdf', () => Promise.reject('No compiled PDF for this project yet. Compile it first.'));
    await mountView();
    await userEvent.click(screen.getByRole('button', { name: /Recompile/ }));
    await waitFor(() => expect(useAppStore.getState().compileErrors).toHaveLength(1));
    await settle();

    expect(useAppStore.getState().compileErrors[0].message).toMatch(/could not be loaded into the preview/);
    expect(useAppStore.getState().compiledPdfBlobUrl).toBeNull();
    expect(document.querySelector('.compile-toast.success')).toBeNull();
  });
});

describe('a failed compile shows why (#83)', () => {
  // Found running the desktop app: the toolbar said "1 error" and the toast
  // showed the first message, but the log panel stayed shut, so the line
  // numbers and the rest of the errors were a click away from a user who
  // had no reason to know where to click.
  const logPanel = () => screen.queryByRole('list', { name: 'Compilation issues' });

  it('opens the log panel when the compile reports an error', async () => {
    __setMockResponse('compile_latex', {
      errors: [{ line: 4, message: 'Undefined control sequence.', type: 'error' }],
      pdfPath: null,
    });
    await mountView();
    expect(logPanel()).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /Recompile/ }));
    await waitFor(() => expect(logPanel()).not.toBeNull());
  });

  it('leaves the log panel shut after a clean compile', async () => {
    await mountView();
    await userEvent.click(screen.getByRole('button', { name: /Recompile/ }));
    await waitFor(() => expect(useAppStore.getState().compiledPdfBlobUrl).not.toBeNull());
    await settle();
    expect(logPanel()).toBeNull();
  });

  it('leaves the log panel shut when there are only warnings', async () => {
    __setMockResponse('compile_latex', {
      errors: [{ line: 0, message: 'There were undefined references', type: 'warning' }],
      pdfPath: 'C:/data/tex/proj-a/main.pdf',
    });
    await mountView();
    await userEvent.click(screen.getByRole('button', { name: /Recompile/ }));
    await waitFor(() => expect(useAppStore.getState().compileErrors).toHaveLength(1));
    await settle();
    expect(logPanel()).toBeNull();
  });

  it('counts as compiling from the click, before the open file has been saved', async () => {
    // The buffer is saved first; until that resolved the button stayed
    // enabled and a second click started a second pdflatex.
    let finishSave!: () => void;
    __setMockResponse('save_tex_file', () => new Promise<void>(res => { finishSave = res; }));
    await mountView();
    await userEvent.click(screen.getByRole('button', { name: /Recompile/ }));
    expect(useAppStore.getState().isCompiling).toBe(true);
    expect(screen.getByRole('button', { name: /Compiling/ })).toBeDisabled();
    expect(commandsInvoked()).not.toContain('compile_latex');
    await act(async () => { finishSave(); });
    await waitFor(() => expect(useAppStore.getState().isCompiling).toBe(false));
  });
});

describe('warnings are not a failed compile (#83)', () => {
  // The backend reports warnings in the same list as errors. The app's own
  // default template leaves one after a clean build of a document that uses
  // \ref, and treating any entry as failure kept its PDF out of the preview.
  const WARNINGS = [
    { line: 4, message: "Reference `sec:intro' on page 1 undefined", type: 'warning' },
    { line: 0, message: 'There were undefined references', type: 'warning' },
  ];

  beforeEach(() => {
    __setMockResponse('compile_latex', { errors: WARNINGS, pdfPath: 'C:/data/tex/proj-a/main.pdf' });
  });

  it('still loads the PDF into the preview', async () => {
    await mountView();
    await userEvent.click(screen.getByRole('button', { name: /Recompile/ }));
    await waitFor(() => expect(useAppStore.getState().compiledPdfBlobUrl).toBe('blob:papyr-test/1'));
    await settle();
    expect(screen.getByText('1 / 2')).toBeInTheDocument();
    expect(useAppStore.getState().compiledPdfPath).toBe('C:/data/tex/proj-a/main.pdf');
  });

  it('reports the compile as done, not as failed', async () => {
    await mountView();
    await userEvent.click(screen.getByRole('button', { name: /Recompile/ }));
    await waitFor(() => expect(document.querySelector('.compile-toast.success')).not.toBeNull());
    expect(document.querySelector('.compile-toast.error')).toBeNull();
    const label = document.querySelector('.latex-toolbar-label')!;
    expect(label.textContent).toMatch(/Ready/);
    expect(label.textContent).not.toMatch(/error/);
  });

  it('keeps the warnings for the log panel', async () => {
    await mountView();
    await userEvent.click(screen.getByRole('button', { name: /Recompile/ }));
    await waitFor(() => expect(useAppStore.getState().compileErrors).toHaveLength(2));
  });

  it('counts only real errors in the toolbar', async () => {
    __setMockResponse('compile_latex', {
      errors: [{ line: 7, message: 'Undefined control sequence.', type: 'error' }, ...WARNINGS],
      pdfPath: null,
    });
    await mountView();
    await userEvent.click(screen.getByRole('button', { name: /Recompile/ }));
    const label = document.querySelector('.latex-toolbar-label')!;
    await waitFor(() => expect(label.textContent).toMatch(/1 error(?!s)/));
    expect(commandsInvoked()).not.toContain('read_compiled_pdf');
  });
});

describe('the preview belongs to one project (#83)', () => {
  async function compileProjectA() {
    await mountView();
    await userEvent.click(screen.getByRole('button', { name: /Recompile/ }));
    await waitFor(() => expect(getDocument).toHaveBeenCalled());
    await settle();
    expect(screen.getByText('1 / 2')).toBeInTheDocument();
  }

  it("hides the other project's PDF after switching project", async () => {
    await compileProjectA();

    await act(async () => { useAppStore.getState().setActiveTexProject(PROJECT_B); });
    await settle();

    expect(screen.queryByText('1 / 2')).toBeNull();
    expect(document.querySelector('canvas')).toBeNull();
    // The other project has not been compiled; it must not inherit the
    // first one's "compiled" state or its failure state either.
    expect(screen.getByText('Not compiled yet')).toBeInTheDocument();
    expect(document.querySelector('.compile-toast')).toBeNull();
  });

  it("does not offer the other project's PDF for download", async () => {
    await compileProjectA();
    expect(screen.getByRole('button', { name: /PDF/ })).toBeEnabled();

    await act(async () => { useAppStore.getState().setActiveTexProject(PROJECT_B); });
    await settle();

    expect(screen.getByRole('button', { name: /PDF/ })).toBeDisabled();
  });

  it("drops the other project's errors after switching project", async () => {
    __setMockResponse('compile_latex', {
      errors: [{ line: 4, message: 'Undefined control sequence.', type: 'error' }],
      pdfPath: null,
    });
    await mountView();
    await userEvent.click(screen.getByRole('button', { name: /Recompile/ }));
    await waitFor(() => expect(useAppStore.getState().compileErrors).toHaveLength(1));

    await act(async () => { useAppStore.getState().setActiveTexProject(PROJECT_B); });
    await settle();

    expect(useAppStore.getState().compileErrors).toEqual([]);
    expect(document.querySelector('.latex-toolbar-label')!.textContent).toBe('');
  });

  it('shows the PDF again on returning to the project it was compiled for', async () => {
    await compileProjectA();
    await act(async () => { useAppStore.getState().setActiveTexProject(PROJECT_B); });
    await settle();
    await act(async () => { useAppStore.getState().setActiveTexProject(PROJECT_A); });
    await settle();

    expect(screen.getByText('1 / 2')).toBeInTheDocument();
  });
});

describe('Clean on desktop (#83)', () => {
  it('removes the aux files on disk before recompiling', async () => {
    await mountView();
    await userEvent.click(screen.getByRole('button', { name: /Clean/ }));
    await waitFor(() => expect(commandsInvoked()).toContain('compile_latex'));

    const order = commandsInvoked().filter(c => c === 'clean_tex_aux' || c === 'compile_latex');
    expect(order).toEqual(['clean_tex_aux', 'compile_latex']);
    const call = invoke.mock.calls.find(c => c[0] === 'clean_tex_aux')!;
    expect(call[1]).toEqual({ projectId: 'proj-a' });
    // The in-browser cache is not the thing being cleaned here.
    expect(cleanCompile).not.toHaveBeenCalled();
  });

  it('loads the rebuilt PDF into the preview', async () => {
    await mountView();
    await userEvent.click(screen.getByRole('button', { name: /Clean/ }));
    await waitFor(() => expect(useAppStore.getState().compiledPdfBlobUrl).toBe('blob:papyr-test/1'));
  });

  it('does not compile, and says why, when the aux files cannot be removed', async () => {
    __setMockResponse('clean_tex_aux', () => Promise.reject('Could not remove main.aux: Access is denied.'));
    await mountView();
    await userEvent.click(screen.getByRole('button', { name: /Clean/ }));
    await waitFor(() => expect(useAppStore.getState().compileErrors).toHaveLength(1));

    expect(useAppStore.getState().compileErrors[0].message).toMatch(/Could not remove main\.aux/);
    expect(commandsInvoked()).not.toContain('compile_latex');
  });
});

describe('preview sizing in the LaTeX view (#84)', () => {
  // jsdom has no layout; the pane's width is supplied here. The fake
  // document's pages are letter, 612 pt wide: 816 CSS px at 100%.
  let paneWidth = 880;
  beforeEach(() => {
    paneWidth = 880;
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => paneWidth);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  const readout = () => document.querySelector('.latex-toolbar-right')!.textContent ?? '';
  const pageWidth = () => parseInt((document.querySelector('[data-page-number="1"]') as HTMLElement).style.width, 10);

  async function compile() {
    await mountView();
    await userEvent.click(screen.getByRole('button', { name: /Recompile/ }));
    await waitFor(() => expect(getDocument).toHaveBeenCalled());
    await settle();
  }

  it('fits the compiled page to the pane from the PDF, not from the source', async () => {
    useAppStore.setState({ zoomMode: 'fit', previewZoom: 100 });
    paneWidth = 743;
    await compile();
    // 64 px of padding either side of a page that fills the rest.
    expect(Math.abs(pageWidth() - (743 - 64))).toBeLessThanOrEqual(1);
    expect(useAppStore.getState().previewZoom).toBeCloseTo((679 / 816) * 100, 1);
  });

  it('is not 1.5x too wide: 816 px of room for a letter page reads 100%', async () => {
    useAppStore.setState({ zoomMode: 'fit', previewZoom: 60 });
    paneWidth = 880;
    await compile();
    expect(pageWidth()).toBe(816);
    expect(readout()).toContain('100%');
  });

  it('shows a fitted, fractional zoom as a whole percent', async () => {
    useAppStore.setState({ zoomMode: 'fit' });
    paneWidth = 743;
    await compile();
    expect(Number.isInteger(useAppStore.getState().previewZoom)).toBe(false);
    expect(readout()).toContain('83%');
    expect(readout()).not.toMatch(/83.d/);
  });

  it('refits when the window is resized in fit mode, and not in manual mode', async () => {
    useAppStore.setState({ zoomMode: 'fit' });
    await compile();
    expect(pageWidth()).toBe(816);

    paneWidth = 600;
    await act(async () => { window.dispatchEvent(new Event('resize')); });
    expect(Math.abs(pageWidth() - (600 - 64))).toBeLessThanOrEqual(1);

    await userEvent.click(screen.getByTitle('Zoom in'));
    const manual = useAppStore.getState().previewZoom;
    paneWidth = 900;
    await act(async () => { window.dispatchEvent(new Event('resize')); });
    expect(useAppStore.getState().previewZoom).toBe(manual);
  });

  it('refits when the Fit button is pressed after a manual zoom', async () => {
    useAppStore.setState({ zoomMode: 'manual', previewZoom: 250 });
    await compile();
    expect(pageWidth()).toBe(2040);

    await userEvent.click(screen.getByTitle('Fit to width'));
    expect(useAppStore.getState().zoomMode).toBe('fit');
    expect(pageWidth()).toBe(816);
    expect(screen.getByTitle('Fit to width')).toHaveAttribute('aria-pressed', 'true');
  });

  it('steps the zoom buttons from a fitted zoom in whole percents', async () => {
    useAppStore.setState({ zoomMode: 'fit' });
    paneWidth = 743;
    await compile();
    await userEvent.click(screen.getByTitle('Zoom in'));
    expect(useAppStore.getState().previewZoom).toBe(93);
    expect(useAppStore.getState().zoomMode).toBe('manual');
    await userEvent.click(screen.getByTitle('Zoom out'));
    expect(useAppStore.getState().previewZoom).toBe(83);
  });

  it('keeps the readout and the Fit button in step with keyboard and wheel zoom', async () => {
    useAppStore.setState({ zoomMode: 'fit' });
    await compile();
    expect(readout()).toContain('100%');

    fireEvent.mouseEnter(screen.getByTestId('pdf-viewer'));
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '=', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(readout()).toContain('110%');
    expect(screen.getByTitle('Fit to width')).toHaveAttribute('aria-pressed', 'false');

    await act(async () => {
      screen.getByTestId('pdf-scroll').dispatchEvent(
        new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(readout()).toContain('121%');
  });

  it('does not zoom the preview from the keyboard while the pointer is over the editor', async () => {
    await compile();
    const before = useAppStore.getState().previewZoom;
    await act(async () => {
      document.querySelector('.cm-content')!.dispatchEvent(
        new KeyboardEvent('keydown', { key: '=', ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(useAppStore.getState().previewZoom).toBe(before);
  });

  it('says the pages are from the last successful build after a compile fails', async () => {
    await compile();
    expect(screen.queryByText(/last successful build/i)).toBeNull();

    __setMockResponse('compile_latex', {
      errors: [{ line: 4, message: 'Undefined control sequence.', type: 'error' }],
      pdfPath: null,
    });
    await userEvent.click(screen.getByRole('button', { name: /Recompile/ }));
    await waitFor(() => expect(useAppStore.getState().compileErrors).toHaveLength(1));
    await settle();

    expect(screen.getByText(/Showing the last successful build/)).toBeInTheDocument();
    expect(screen.getByText('1 / 2')).toBeInTheDocument();
    expect(document.querySelector('.latex-toolbar-label')!.textContent).toMatch(/1 error/);
  });

  it('drops the note once a compile succeeds again', async () => {
    await compile();
    __setMockResponse('compile_latex', {
      errors: [{ line: 4, message: 'Undefined control sequence.', type: 'error' }],
      pdfPath: null,
    });
    await userEvent.click(screen.getByRole('button', { name: /Recompile/ }));
    await waitFor(() => expect(screen.queryByText(/last successful build/i)).not.toBeNull());

    __setMockResponse('compile_latex', { errors: [], pdfPath: 'C:/data/tex/proj-a/main.pdf' });
    await userEvent.click(screen.getByRole('button', { name: /Recompile/ }));
    await waitFor(() => expect(useAppStore.getState().compiledPdfBlobUrl).toBe('blob:papyr-test/2'));
    await settle();
    expect(screen.queryByText(/last successful build/i)).toBeNull();
  });
});
