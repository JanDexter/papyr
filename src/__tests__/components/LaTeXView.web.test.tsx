import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, cleanup } from '@testing-library/react';
import { __setMockResponse, __clearMockResponses } from '../../__mocks__/@tauri-apps/api/core';

/**
 * #82 changed how the desktop build gates compiling. These pin the web
 * build's behaviour: the in-browser engine is the only backend there and
 * it is started on mount. Since #35 it is a real engine, so the pane says
 * what the engine is doing, or why it is not available, instead of
 * claiming the web app cannot compile (#59).
 */

const { initialize } = vi.hoisted(() => ({
  initialize: vi.fn(() => Promise.resolve()),
}));

vi.mock('@tauri-apps/api/core', () => import('../../__mocks__/@tauri-apps/api/core'));
// The test setup defines __TAURI_INTERNALS__; override only the flag so the
// view takes its browser branches while file access stays on the invoke mock.
vi.mock('../../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api')>()),
  isTauri: false,
}));
vi.mock('../../compiler/CompilationService', () => ({
  getCompilationService: () => ({ initialize, cleanCompile: vi.fn(), state: 'unloaded' }),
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

async function mountView() {
  render(<LaTeXView />);
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}

beforeEach(() => {
  __clearMockResponses();
  __setMockResponse('list_tex_files', ['main.tex']);
  __setMockResponse('read_tex_file', '\\documentclass{article}');
  initialize.mockClear();
  useAppStore.setState({
    isLoading: false,
    texProjects: [PROJECT],
    activeTexProject: PROJECT,
    // Persisted default. It must not make the browser think it has pdflatex.
    useNativePdflatex: true,
    isCompiling: false,
    compileErrors: [],
    compiledPdfPath: null,
    compiledPdfBlobUrl: null,
    compiledPdfProjectId: null,
    centerMode: 'split',
    engineState: 'unloaded',
    engineError: null,
    engineProgress: null,
  });
});

afterEach(() => {
  cleanup();
});

describe('LaTeXView in the web build (#82: unchanged)', () => {
  it('still starts the in-browser engine on mount', async () => {
    await mountView();
    expect(initialize).toHaveBeenCalledTimes(1);
  });

  it('no longer says the web app cannot compile', async () => {
    await mountView();
    expect(document.body.textContent).not.toMatch(/Compiling needs the desktop app|has no TeX engine yet/);
  });

  it('shows the engine starting, with its progress, and keeps Recompile off until it is ready', async () => {
    useAppStore.setState({ engineState: 'loading', engineProgress: 'Loading the LaTeX format…' });
    await mountView();
    expect(screen.getByText('Starting the compiler…')).toBeInTheDocument();
    expect(screen.getAllByText('Loading the LaTeX format…').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: /Recompile/ })).toBeDisabled();
  });

  it('enables Recompile once the engine is ready', async () => {
    useAppStore.setState({ engineState: 'ready' });
    await mountView();
    expect(screen.getByRole('button', { name: /Recompile/ })).toBeEnabled();
  });

  it('still shows the engine error and disables Recompile once the engine has failed', async () => {
    useAppStore.setState({
      engineState: 'error',
      engineError: 'This server does not provide the TeX engine files, so it cannot compile.',
    });
    await mountView();
    expect(screen.getAllByText(/This server does not provide the TeX engine files/).length).toBeGreaterThan(0);
    expect(screen.getByText('The compiler is not available')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Recompile/ })).toBeDisabled();
  });

  it('still shows Ready only when the engine is ready', async () => {
    await mountView();
    const label = document.querySelector('.latex-toolbar-label')!;
    expect(label.textContent).not.toMatch(/Ready/);
    await act(async () => { useAppStore.setState({ engineState: 'ready' }); });
    expect(label.textContent).toMatch(/Ready/);
  });
});
