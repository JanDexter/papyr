import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { __setMockResponse, __clearMockResponses } from '../../__mocks__/@tauri-apps/api/core';

/**
 * #82: on desktop the native pdflatex backend was gated on the state of the
 * in-browser engine, which it does not use and which never loads (#35, #54).
 * Recompile went dead a moment after the view opened, beside a toolbar error
 * telling the user to "compile with a local TeX installation instead".
 *
 * The test setup defines __TAURI_INTERNALS__, so `isTauri` is true here.
 */

const { initialize, cleanCompile } = vi.hoisted(() => ({
  initialize: vi.fn(() => Promise.resolve()),
  cleanCompile: vi.fn(() => Promise.resolve()),
}));

vi.mock('@tauri-apps/api/core', () => import('../../__mocks__/@tauri-apps/api/core'));
vi.mock('../../compiler/CompilationService', () => ({
  getCompilationService: () => ({ initialize, cleanCompile, state: 'unloaded' }),
}));
vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: vi.fn(() => ({ promise: new Promise(() => {}) })),
}));
vi.mock('pdfjs-dist/build/pdf.worker.mjs?url', () => ({ default: '' }));
vi.mock('pdfjs-dist/web/pdf_viewer.css', () => ({}));

import { LaTeXView } from '../../components/views/LaTeXView';

// jsdom has no layout, and CodeMirror measures text through Range rects.
Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect();

import { useAppStore } from '../../store/useAppStore';

const PROJECT = {
  id: 'proj-1', name: 'Thesis', rootFile: 'main.tex', bibFile: 'references.bib',
  createdAt: '2024-01-01T00:00:00Z',
};

const ENGINE_ERROR = 'No in-browser TeX engine is available in this build. '
  + 'Compile with a local TeX installation instead.';

async function mountView() {
  render(<LaTeXView />);
  // Let the mount effects (file list, initial read) settle.
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}

beforeEach(() => {
  __clearMockResponses();
  __setMockResponse('native_pdflatex_available', true);
  __setMockResponse('list_tex_files', ['main.tex', 'references.bib']);
  __setMockResponse('read_tex_file', '\\documentclass{article}\\begin{document}x\\end{document}');
  __setMockResponse('save_tex_file', undefined);
  initialize.mockClear();
  cleanCompile.mockClear();
  useAppStore.setState({
    isLoading: false,
    texProjects: [PROJECT],
    activeTexProject: PROJECT,
    useNativePdflatex: true,
    nativePdflatexAvailable: null,
    isCompiling: false,
    compileErrors: [],
    rawCompileLog: '',
    compiledPdfPath: null,
    compiledPdfBlobUrl: null,
    compiledPdfProjectId: null,
    centerMode: 'split',
    // What the real CompilationService leaves behind once its three init
    // attempts have failed: the state that used to disable Recompile.
    engineState: 'error',
    engineError: ENGINE_ERROR,
  });
});

afterEach(() => {
  cleanup();
});

describe('LaTeXView on desktop with the native backend (#82)', () => {
  it('does not start the in-browser engine', async () => {
    await mountView();
    expect(initialize).not.toHaveBeenCalled();
  });

  it('keeps Recompile enabled whatever the in-browser engine state is', async () => {
    await mountView();
    expect(screen.getByRole('button', { name: /Recompile/ })).toBeEnabled();
  });

  it('renders no in-browser engine error', async () => {
    await mountView();
    expect(screen.queryByText(/No in-browser TeX engine/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('disables Recompile only while a compile is running', async () => {
    await mountView();
    await act(async () => { useAppStore.setState({ isCompiling: true }); });
    expect(screen.getByRole('button', { name: /Compiling/ })).toBeDisabled();
    await act(async () => { useAppStore.setState({ isCompiling: false }); });
    expect(screen.getByRole('button', { name: /Recompile/ })).toBeEnabled();
  });

  it('shows no status label before anything has been compiled', async () => {
    await mountView();
    const label = document.querySelector('.latex-toolbar-label')!;
    expect(label.textContent).toBe('');
  });

  it('shows the error count from the last native compile in the toolbar', async () => {
    __setMockResponse('compile_latex', {
      errors: [
        { line: 3, message: 'Undefined control sequence.', type: 'error' },
        { line: 9, message: 'Missing $ inserted.', type: 'error' },
      ],
      pdfPath: null,
    });
    await mountView();
    await userEvent.click(screen.getByRole('button', { name: /Recompile/ }));
    const label = document.querySelector('.latex-toolbar-label')!;
    await waitFor(() => expect(label.textContent).toMatch(/2 errors/));
    expect(label.textContent).not.toMatch(/Ready/);
  });

  it('shows Ready after a native compile with no errors', async () => {
    __setMockResponse('compile_latex', { errors: [], pdfPath: 'C:/tex/proj-1/main.pdf' });
    // A clean native compile now also loads the PDF into the preview (#83).
    __setMockResponse('read_compiled_pdf', btoa('%PDF-1.5'));
    URL.createObjectURL = vi.fn(() => 'blob:papyr-test/ready') as unknown as typeof URL.createObjectURL;
    URL.revokeObjectURL = vi.fn() as unknown as typeof URL.revokeObjectURL;
    await mountView();
    await userEvent.click(screen.getByRole('button', { name: /Recompile/ }));
    const label = document.querySelector('.latex-toolbar-label')!;
    await waitFor(() => expect(label.textContent).toMatch(/Ready/));
  });

  it('falls back to in-browser gating when native pdflatex is switched off', async () => {
    // The setting has no UI since #60 and is migrated to true, but the
    // routing in tauri.ts still honours it; the view must agree with it.
    useAppStore.setState({ useNativePdflatex: false });
    await mountView();
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /Recompile/ })).toBeDisabled();
    // Shown in the toolbar and, since #35, in the preview pane too.
    expect(screen.getAllByText(/No in-browser TeX engine/).length).toBeGreaterThan(0);
  });
});

it('starts the bundled engine when Automatic cannot find a system compiler', async () => {
  __setMockResponse('native_pdflatex_available', false);
  await mountView();
  await waitFor(() => expect(initialize).toHaveBeenCalled());
  expect(useAppStore.getState().nativePdflatexAvailable).toBe(false);
});
