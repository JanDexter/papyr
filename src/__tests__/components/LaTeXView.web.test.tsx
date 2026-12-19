import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, cleanup, fireEvent, waitFor } from '@testing-library/react';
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
import * as secureDialog from '../../components/share/SecureShareDialog';

// jsdom has no layout, and CodeMirror measures text through Range rects.
Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect();

import { useAppStore } from '../../store/useAppStore';
import { api } from '../../api';
import { webApi } from '../../api/web';
import { buildProjectZip } from '../../lib/projectZip';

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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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

function insertUnsavedText() {
  act(() => (window as unknown as { __papyrInsert: (text: string) => void }).__papyrInsert('new edits'));
}

describe('project file safety', () => {
  const second = { ...PROJECT, id: 'proj-2', name: 'Other' };

  it('waits for the old buffer to save before switching projects', async () => {
    useAppStore.setState({ texProjects: [PROJECT, second] });
    let finish!: () => void;
    const save = vi.spyOn(api, 'saveTexFile').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    await mountView();
    insertUnsavedText();
    fireEvent.click(screen.getByRole('button', { name: 'File outline' }));
    fireEvent.click(screen.getByTitle('Thesis'));
    fireEvent.click(screen.getByTitle('Other'));
    expect(save).toHaveBeenCalledWith(PROJECT.id, 'main.tex', expect.stringContaining('new edits'));
    expect(useAppStore.getState().activeTexProject).toEqual(PROJECT);
    await act(async () => finish());
    await waitFor(() => expect(useAppStore.getState().activeTexProject).toEqual(second));
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('keeps the draft open if saving before project creation fails', async () => {
    vi.spyOn(api, 'saveTexFile').mockRejectedValue(new Error('disk full'));
    const create = vi.spyOn(api, 'createTexProject');
    await mountView();
    insertUnsavedText();
    fireEvent.click(screen.getByRole('button', { name: 'File outline' }));
    fireEvent.click(screen.getByTitle('Thesis'));
    fireEvent.click(screen.getByTitle('New local project'));
    const input = screen.getByPlaceholderText('Thesis Chapter…');
    fireEvent.change(input, { target: { value: 'Other' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByRole('alert')).toHaveTextContent('disk full');
    expect(create).not.toHaveBeenCalled();
    expect(useAppStore.getState().editorContent).toContain('new edits');
    vi.mocked(api.saveTexFile).mockResolvedValue(undefined);
  });

  it('compiles and collects text for sharing without writing the hidden editor into an asset', async () => {
    useAppStore.setState({ engineState: 'ready' });
    __setMockResponse('list_tex_files', ['main.tex', 'plot.PNG', 'notes.tex']);
    const save = vi.spyOn(api, 'saveTexFile');
    const read = vi.spyOn(api, 'readTexFile');
    vi.spyOn(api, 'readTexBinaryFile').mockResolvedValue(Uint8Array.of(1, 2));
    vi.stubGlobal('URL', { ...URL, createObjectURL: () => 'blob:plot', revokeObjectURL: vi.fn() });
    const compile = vi.spyOn(api, 'compileLatex').mockResolvedValue({ pdfPath: null, errors: [] });
    const dialog = vi.spyOn(secureDialog, 'SecureShareDialog').mockReturnValue(<></>);
    await mountView();
    insertUnsavedText();
    fireEvent.click(screen.getByRole('button', { name: 'plot.PNG' }));
    await screen.findByRole('img', { name: 'plot.PNG' });
    expect(save).toHaveBeenCalledWith(PROJECT.id, 'main.tex', expect.stringContaining('new edits'));
    fireEvent.click(screen.getByRole('button', { name: /Recompile/ }));
    await waitFor(() => expect(compile).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTitle('Share with an end-to-end encrypted link'));
    const contents = await dialog.mock.calls[0][0].collectContents();
    expect(Object.keys(contents)).toEqual(['main.tex', 'notes.tex']);
    expect(read).not.toHaveBeenCalledWith(PROJECT.id, 'plot.PNG');
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('reports failed uploads by name and opens only the last successful file', async () => {
    const textFile = new File([], 'chapter.tex');
    const image = new File([], 'plot.png');
    Object.defineProperty(textFile, 'text', { value: async () => 'chapter' });
    Object.defineProperty(image, 'arrayBuffer', { value: async () => Uint8Array.of(1).buffer });
    vi.spyOn(api, 'saveTexBinaryFile').mockRejectedValue(new Error('out of space'));
    const readBinary = vi.spyOn(api, 'readTexBinaryFile');
    vi.spyOn(api, 'readTexFile').mockImplementation(async (_, name) => name === 'chapter.tex' ? 'chapter' : 'original');
    await mountView();
    fireEvent.click(screen.getByRole('button', { name: 'File outline' }));
    fireEvent.change(document.querySelector('input[multiple]')!, { target: { files: [textFile, image] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('plot.png: out of space');
    await waitFor(() => expect(useAppStore.getState().editorContent).toBe('chapter'));
    expect(readBinary).not.toHaveBeenCalled();
  });
});

describe('ZIP project workflows', () => {
  beforeEach(() => {
    // Exercise the real metadata and file stores through the editor's API.
    vi.spyOn(api, 'createTexProject').mockImplementation(webApi.createTexProject);
    vi.spyOn(api, 'deleteTexProject').mockImplementation(webApi.deleteTexProject);
    vi.spyOn(api, 'saveTexFile').mockImplementation(webApi.saveTexFile);
    vi.spyOn(api, 'saveTexBinaryFile').mockImplementation(webApi.saveTexBinaryFile);
    vi.spyOn(api, 'readTexFile').mockImplementation(webApi.readTexFile);
    vi.spyOn(api, 'listTexFiles').mockImplementation(webApi.listTexFiles);
  });

  async function importArchive(entries: Array<{ path: string; data: string | Uint8Array }>) {
    const zip = await buildProjectZip(entries);
    const file = new File([zip as BlobPart], 'import.zip', { type: 'application/zip' });
    Object.defineProperty(file, 'arrayBuffer', { value: async () => zip.buffer });
    const input = document.querySelector('input[accept=".zip,application/zip"]')!;
    fireEvent.change(input, { target: { files: [file] } });
  }

  it('opens the imported document and bibliography instead of the default template', async () => {
    await webApi.saveTexFile(PROJECT.id, 'main.tex', 'before import');
    await mountView();
    await waitFor(() => expect(useAppStore.getState().editorContent).toBe('before import'));
    insertUnsavedText();
    fireEvent.click(screen.getByRole('button', { name: 'File outline' }));
    await importArchive([
      { path: 'paper.tex', data: '\\documentclass{article}' },
      { path: 'sources.bib', data: '@article{test}' },
    ]);
    await waitFor(() => expect(useAppStore.getState().activeTexProject?.name).toBe('import'));
    const project = useAppStore.getState().activeTexProject!;
    expect(await webApi.readTexFile(PROJECT.id, 'main.tex')).toContain('new edits');
    expect(project).toMatchObject({ rootFile: 'paper.tex', bibFile: 'sources.bib' });
    expect(await webApi.listTexProjects()).toContainEqual(project);
    expect(await webApi.listTexFiles(project.id)).toEqual(['paper.tex', 'sources.bib']);
    await waitFor(() => expect(useAppStore.getState().editorContent).toBe('\\documentclass{article}'));
    expect(api.readTexFile).toHaveBeenCalledWith(project.id, 'sources.bib');
    cleanup();
    vi.mocked(api.readTexFile).mockClear();
    await mountView();
    expect(api.readTexFile).toHaveBeenCalledWith(project.id, 'sources.bib');
    expect(api.readTexFile).toHaveBeenCalledWith(project.id, 'paper.tex');
  });

  it('removes the newly created project if an imported file cannot be saved', async () => {
    const before = await webApi.listTexProjects();
    vi.mocked(api.saveTexFile).mockRejectedValue(new Error('disk full'));
    await mountView();
    fireEvent.click(screen.getByRole('button', { name: 'File outline' }));
    await importArchive([
      { path: 'figure.png', data: Uint8Array.of(1, 2) },
      { path: 'paper.tex', data: 'content' },
    ]);
    expect(await screen.findByRole('alert')).toHaveTextContent('disk full');
    const [id] = vi.mocked(api.saveTexFile).mock.calls[0];
    expect(api.deleteTexProject).toHaveBeenCalledWith(id);
    expect(await webApi.listTexFiles(id)).toEqual([]);
    expect(await webApi.listTexProjects()).toEqual(before);
    expect(useAppStore.getState().texProjects).toEqual([PROJECT]);
    expect(useAppStore.getState().activeTexProject).toEqual(PROJECT);
  });

  it('does not download an archive with an unreadable asset replaced by empty bytes', async () => {
    vi.mocked(api.listTexFiles).mockResolvedValue(['main.tex', 'figure.png']);
    vi.spyOn(api, 'readTexBinaryFile').mockImplementation(async (_id, name) => {
      if (name === 'figure.png') throw new Error('disk error');
      return new TextEncoder().encode('document');
    });
    const createUrl = vi.fn(() => 'blob:archive');
    vi.stubGlobal('URL', { ...URL, createObjectURL: createUrl, revokeObjectURL: vi.fn() });
    await mountView();
    fireEvent.click(screen.getByRole('button', { name: 'File outline' }));
    fireEvent.click(screen.getByRole('button', { name: 'Export project as .zip' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('disk error');
    expect(api.readTexBinaryFile).toHaveBeenCalledWith(PROJECT.id, 'figure.png', true);
    expect(createUrl).not.toHaveBeenCalled();
  });
});
