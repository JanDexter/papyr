import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => import('../../__mocks__/@tauri-apps/api/core'));
vi.mock('@tauri-apps/api/webview', () => import('../../__mocks__/@tauri-apps/api/webview'));
vi.mock('@tauri-apps/plugin-dialog', () => import('../../__mocks__/@tauri-apps/plugin-dialog'));
vi.mock('../../collab/workspaceApi', () => ({
  createWorkspace: vi.fn(),
  joinWorkspace: vi.fn(),
  texRoomId: vi.fn(),
}));

import { FocusSidebar } from '../../components/FocusSidebar';
import { useAppStore } from '../../store/useAppStore';
import { api } from '../../api';

describe('FocusSidebar', () => {
  beforeEach(() => {
    useAppStore.setState({
      citations: [],
      notes: [],
      documents: [],
      highlights: [],
      compileErrors: [],
      editorSelection: '',
      pendingAiPrompt: null,
      texProjects: [],
      synthesis: null,
      aiMode: 'local',
      rightTab: 'citations',
      activeDocument: null,
      activeGraphNodeId: null,
      searchQuery: '',
    });
  });

  it('should render dashboard context view without Radar placeholder and show LaTeX projects', async () => {
    const onNavigate = vi.fn();
    const setActiveTexProject = vi.fn();
    useAppStore.setState({
      texProjects: [{ id: 'p1', name: 'Thesis Draft', rootFile: 'main.tex', bibFile: 'references.bib', createdAt: '' }],
      setActiveTexProject,
    });
    render(<FocusSidebar activeView="dashboard" onNavigate={onNavigate} />);
    expect(screen.getByText('Current Context')).toBeInTheDocument();
    expect(screen.queryByText(/Radar/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Thesis Draft/ }));
    expect(setActiveTexProject).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }));
    expect(onNavigate).toHaveBeenCalledWith('latex');
  });

  it('should render parsed synthesis threads in library Active Threads and navigate on click', async () => {
    const onNavigate = vi.fn();
    useAppStore.setState({
      synthesis: {
        content: JSON.stringify({
          threads: [{ title: 'Privacy Architecture', summary: 'All notes emphasize local storage.' }],
          synthesis: 'Overall summary',
        }),
        noteCount: 5,
        generatedAt: '2026-12-08T00:00:00Z',
      },
    });
    render(<FocusSidebar activeView="library" onNavigate={onNavigate} />);
    expect(screen.getByText('Active Threads')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Privacy Architecture/ }));
    expect(onNavigate).toHaveBeenCalledWith('notes');
  });

  // The library sidebar's Upload Document button had no handler at all (#96).
  it('library Upload Document opens the PDF picker and imports what was picked', async () => {
    const { open } = await import('@tauri-apps/plugin-dialog');
    vi.mocked(open).mockResolvedValueOnce(['C:/papers/a.pdf', 'C:/papers/b.pdf'] as never);
    const importPdf = vi.fn(async () => ({ id: 'x' }));
    useAppStore.setState({ importPdf } as never);

    render(<FocusSidebar activeView="library" />);
    await userEvent.click(screen.getByRole('button', { name: /Upload Document/ }));

    expect(open).toHaveBeenCalledWith(expect.objectContaining({
      multiple: true,
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    }));
    await vi.waitFor(() => expect(importPdf).toHaveBeenCalledTimes(2));
    expect(importPdf).toHaveBeenNthCalledWith(1, 'C:/papers/a.pdf');
    expect(importPdf).toHaveBeenNthCalledWith(2, 'C:/papers/b.pdf');
  });

  it('should render notes view with real Source Document select and save linked context note', async () => {
    const createNote = vi.fn(async () => ({ id: 'n-new' }));
    useAppStore.setState({
      documents: [
        { id: 'doc-1', title: 'Attention Paper', author: 'Vaswani', year: 2017, filePath: '', indexedAt: '', contentHash: '', blobSyncedAt: null },
      ],
      createNote,
    } as never);
    render(<FocusSidebar activeView="notes" />);
    expect(screen.getByText('Citation Usage')).toBeInTheDocument();
    expect(screen.queryByText('Draft Alpha')).not.toBeInTheDocument();
    expect(screen.queryByText('Thesis v3')).not.toBeInTheDocument();

    await userEvent.selectOptions(screen.getByLabelText('Source Document'), 'doc-1');
    await userEvent.type(screen.getByPlaceholderText(/Detail how this supports/), 'Supports section 3');
    await userEvent.click(screen.getByRole('button', { name: 'Save Context' }));

    expect(createNote).toHaveBeenCalledWith(expect.objectContaining({
      docId: 'doc-1',
      content: 'Supports section 3',
    }));
  });

  it('should render selected document and note details in graph sidebar', async () => {
    const onNavigate = vi.fn();
    const setActiveDocument = vi.fn();
    const doc = { id: 'd1', title: 'Graph Paper', author: 'Alice', year: 2025, filePath: '', indexedAt: '', contentHash: '', blobSyncedAt: null };
    useAppStore.setState({
      documents: [doc],
      notes: [{ id: 'n1', highlightId: '', docId: 'd1', content: 'Key graph insight', sourceText: 'quote', aiGenerated: false, createdAt: '' }],
      activeGraphNodeId: 'doc:d1',
      setActiveDocument,
    });

    const { rerender } = render(<FocusSidebar activeView="graph" onNavigate={onNavigate} />);
    expect(screen.getByText('Graph Paper')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Open in Library' }));
    expect(setActiveDocument).toHaveBeenCalledWith(doc);
    expect(onNavigate).toHaveBeenCalledWith('library');

    useAppStore.setState({ activeGraphNodeId: 'note:n1' });
    rerender(<FocusSidebar activeView="graph" onNavigate={onNavigate} />);
    expect(screen.getByText('Selected Note')).toBeInTheDocument();
    expect(screen.getByText('Key graph insight')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Open in Notes' }));
    expect(onNavigate).toHaveBeenCalledWith('notes');
  });

  it('should render LaTeX view with tab bar', () => {
    render(<FocusSidebar activeView="latex" />);
    expect(screen.getByText('Citations')).toBeInTheDocument();
    expect(screen.getByText('Snippets')).toBeInTheDocument();
    expect(screen.getByText('AI')).toBeInTheDocument();
  });

  describe('close button (notes view)', () => {
    it('should render a close button in notes view', () => {
      render(<FocusSidebar activeView="notes" />);
      // The close button uses material icon "dock_to_right" and has class "focus-sidebar-close"
      const closeBtn = document.querySelector('.focus-sidebar-close');
      expect(closeBtn).toBeInTheDocument();
    });

    it('close button calls setRightSidebarOpen(false) when clicked', async () => {
      const setRightSidebarOpen = vi.fn();
      useAppStore.setState({ setRightSidebarOpen });

      render(<FocusSidebar activeView="notes" />);
      const closeBtn = document.querySelector('.focus-sidebar-close') as HTMLElement;
      expect(closeBtn).toBeInTheDocument();

      // Click the close button
      const user = userEvent.setup();
      await user.click(closeBtn);

      // Verify that setRightSidebarOpen was called with false
      expect(setRightSidebarOpen).toHaveBeenCalledWith(false);
    });
  });

  describe('LaTeX AI streaming and context chips', () => {
    it('keeps the newer stream active when a stopped request settles late', async () => {
      let rejectOld!: (reason: Error) => void;
      let finishNew!: (text: string) => void;
      const stream = vi.spyOn(api, 'aiCompleteStream')
        .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject; }))
        .mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve; }));
      try {
        useAppStore.setState({ rightTab: 'ai' });
        render(<FocusSidebar activeView="latex" />);
        await userEvent.type(screen.getByPlaceholderText(/Ask AI/), 'first');
        await userEvent.click(screen.getByRole('button', { name: 'Send' }));
        await userEvent.click(screen.getByRole('button', { name: 'Stop' }));
        await userEvent.type(screen.getByPlaceholderText(/Ask AI/), 'second');
        await userEvent.click(screen.getByRole('button', { name: 'Send' }));
        await act(async () => { rejectOld(new DOMException('Aborted', 'AbortError')); });
        expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();
        await act(async () => { finishNew('second answer'); });
        expect(screen.getByText('second answer')).toBeInTheDocument();
      } finally { stream.mockRestore(); }
    });

    it('queues Explain prompts while a response is streaming and sends them in order', async () => {
      const finish: Array<(text: string) => void> = [];
      const stream = vi.spyOn(api, 'aiCompleteStream').mockImplementation(
        () => new Promise(resolve => { finish.push(resolve); }),
      );
      try {
        useAppStore.setState({ rightTab: 'ai' });
        render(<FocusSidebar activeView="latex" />);
        await userEvent.type(screen.getByPlaceholderText(/Ask AI/), 'first');
        await userEvent.click(screen.getByRole('button', { name: 'Send' }));
        act(() => useAppStore.getState().setPendingAiPrompt('Explain error one'));
        act(() => useAppStore.getState().setPendingAiPrompt('Explain error two'));
        expect(stream).toHaveBeenCalledTimes(1);
        await act(async () => { finish[0]('first answer'); });
        expect(stream.mock.calls[1][0].prompt).toBe('Explain error one');
        await act(async () => { finish[1]('one answer'); });
        expect(stream.mock.calls[2][0].prompt).toBe('Explain error two');
        await act(async () => { finish[2]('two answer'); });
        expect(screen.getByText('two answer')).toBeInTheDocument();
      } finally { stream.mockRestore(); }
    });

    it('prepends toggled context chips and streams tokens live with a Stop button', async () => {
      let finishStream: () => void = () => {};
      const streamSpy = vi.spyOn(api, 'aiCompleteStream').mockImplementation(
        async (_params, onToken, signal) => {
          onToken('Use ');
          await new Promise<void>((resolve, reject) => {
            finishStream = () => {
              onToken('\\\\cite{vaswani2017}.');
              resolve();
            };
            signal?.addEventListener('abort', () => {
              reject(new DOMException('Aborted', 'AbortError'));
            });
          });
          return 'Use \\\\cite{vaswani2017}.';
        },
      );

      useAppStore.setState({
        rightTab: 'ai',
        editorSelection: '\\section{Intro}',
        highlights: [{
          id: 'h1', docId: 'd1', text: 'Transformers scale well.', page: 2,
          x: 0, y: 0, w: 0.1, h: 0.1, color: 'yellow', quotePrefix: '', quoteSuffix: '', createdAt: '',
        }],
        compileErrors: [{ line: 4, message: 'Missing $ inserted', type: 'error' }],
      });

      render(<FocusSidebar activeView="latex" />);
      await userEvent.click(screen.getByRole('button', { name: '@PDF highlights' }));
      await userEvent.click(screen.getByRole('button', { name: '@Selected LaTeX' }));
      await userEvent.click(screen.getByRole('button', { name: '@Compile errors' }));

      await userEvent.type(screen.getByPlaceholderText(/Ask AI/), 'Polish this');
      await userEvent.click(screen.getByRole('button', { name: 'Send' }));

      expect(streamSpy).toHaveBeenCalledTimes(1);
      const sentPrompt = streamSpy.mock.calls[0][0].prompt;
      expect(sentPrompt).toContain('[PDF Highlights]');
      expect(sentPrompt).toContain('Transformers scale well.');
      expect(sentPrompt).toContain('[Selected LaTeX]');
      expect(sentPrompt).toContain('\\section{Intro}');
      expect(sentPrompt).toContain('[Compile Errors]');
      expect(sentPrompt).toContain('Missing $ inserted');

      expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();
      finishStream();
      await vi.waitFor(() => {
        expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument();
      });
      streamSpy.mockRestore();
    });
  });
});
