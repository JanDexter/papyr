import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => import('../../__mocks__/@tauri-apps/api/core'));
vi.mock('@tauri-apps/api/webview', () => import('../../__mocks__/@tauri-apps/api/webview'));
vi.mock('@tauri-apps/plugin-dialog', () => import('../../__mocks__/@tauri-apps/plugin-dialog'));
vi.mock('../../api', async importOriginal => {
  const actual = await importOriginal<typeof import('../../api')>();
  return {
    ...actual,
    isTauri: false,
    api: {
      ...actual.api,
      storeFileBytes: vi.fn(async () => {}),
    },
  };
});
vi.mock('../../collab/workspaceApi', () => ({
  createWorkspace: vi.fn(),
  joinWorkspace: vi.fn(),
  texRoomId: vi.fn(),
}));

import { LeftSidebar } from '../../components/LeftSidebar';
import { useAppStore } from '../../store/useAppStore';
import { api } from '../../api';

describe('LeftSidebar', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({
      documents: [],
      activeDocument: null,
      searchQuery: '',
      rightTab: 'citations',
      rightSidebarOpen: true,
    });
  });

  it('should render without crashing', () => {
    render(<LeftSidebar activeView="dashboard" onNavigate={() => {}} />);
    expect(screen.getByText('Dashboard')).toBeInTheDocument();
  });

  it('should render all navigation items', () => {
    render(<LeftSidebar activeView="dashboard" onNavigate={() => {}} />);
    expect(screen.getByText('Dashboard')).toBeInTheDocument();
    expect(screen.getByText('Library')).toBeInTheDocument();
    expect(screen.getByText('Notes')).toBeInTheDocument();
    expect(screen.getByText('Knowledge Graph')).toBeInTheDocument();
    expect(screen.getByText('LaTeX Editor')).toBeInTheDocument();
  });

  it('offers a keyboard-accessible PDF picker in the web library', () => {
    render(<LeftSidebar activeView="library" onNavigate={() => {}} />);
    expect(screen.getByRole('button', { name: 'Import PDF' })).toBeInTheDocument();
  });

  it('keeps the PDF picker with the library', () => {
    render(<LeftSidebar activeView="dashboard" onNavigate={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Import PDF' })).not.toBeInTheDocument();
  });

  it('routes AI Insights and Citations footer shortcuts to their right sidebar tabs', async () => {
    const onNavigate = vi.fn();
    useAppStore.setState({ rightSidebarOpen: false, rightTab: 'snippets' });
    render(<LeftSidebar activeView="dashboard" onNavigate={onNavigate} />);

    await userEvent.click(screen.getByRole('button', { name: /AI Insights/ }));
    expect(useAppStore.getState().rightTab).toBe('ai');
    expect(useAppStore.getState().rightSidebarOpen).toBe(true);
    expect(onNavigate).toHaveBeenCalledWith('latex');

    await userEvent.click(screen.getByRole('button', { name: /Citations/ }));
    expect(useAppStore.getState().rightTab).toBe('citations');
    expect(onNavigate).toHaveBeenCalledTimes(2);
  });

  it('imports dropped PDF files via HTML5 drag-and-drop in browser library view', async () => {
    const importPdf = vi.fn(async (name: string) => ({
      id: 'imported-1',
      title: name,
      author: 'Unknown',
      year: 2026,
      filePath: name,
      indexedAt: '',
      contentHash: '',
      blobSyncedAt: null,
    }));
    useAppStore.setState({ importPdf });

    render(<LeftSidebar activeView="library" onNavigate={() => {}} />);
    const dropBtn = screen.getByRole('button', { name: 'Import PDF' });
    const pdfFile = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'dropped.pdf', { type: 'application/pdf' });
    // JSDOM File doesn't implement arrayBuffer in older shims — attach it cleanly if missing
    if (!pdfFile.arrayBuffer) {
      Object.defineProperty(pdfFile, 'arrayBuffer', { value: async () => new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer });
    }
    const txtFile = new File(['ignored'], 'notes.txt', { type: 'text/plain' });

    fireEvent.drop(dropBtn, { dataTransfer: { files: [pdfFile, txtFile] } });

    await vi.waitFor(() => {
      expect(importPdf).toHaveBeenCalledTimes(1);
      expect(api.storeFileBytes).toHaveBeenCalledWith('imported-1', expect.any(Uint8Array));
    });
    expect(importPdf).toHaveBeenCalledWith('dropped.pdf');
  });
});
