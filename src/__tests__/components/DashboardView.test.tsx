import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => import('../../__mocks__/@tauri-apps/api/core'));
vi.mock('@tauri-apps/api/webview', () => import('../../__mocks__/@tauri-apps/api/webview'));
vi.mock('@tauri-apps/plugin-dialog', () => import('../../__mocks__/@tauri-apps/plugin-dialog'));
vi.mock('../../collab/workspaceApi', () => ({
  createWorkspace: vi.fn(),
  joinWorkspace: vi.fn(),
  texRoomId: vi.fn(),
}));

import { DashboardView } from '../../components/views/DashboardView';
import { useAppStore } from '../../store/useAppStore';

describe('DashboardView', () => {
  beforeEach(() => {
    useAppStore.setState({
      documents: [],
      notes: [],
      citations: [],
      isLoading: false,
      texProjects: [],
      activeTexProject: null,
      synthesis: null,
      isSynthesizing: false,
      synthesisError: null,
    });
  });

  it('offers two ways to start in a new workspace', () => {
    render(<DashboardView />);
    expect(screen.getByRole('heading', { name: 'Your research workspace' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Import a PDF' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Open a sample project' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Generate Synthesis' })).not.toBeInTheDocument();
  });

  it('opens the existing editor when there is already a project', async () => {
    const onNavigate = vi.fn();
    useAppStore.setState({ texProjects: [{ id: 'project', name: 'Thesis', rootFile: 'main.tex', bibFile: 'references.bib', createdAt: '' }] });
    render(<DashboardView onNavigate={onNavigate} />);
    await userEvent.click(screen.getByRole('button', { name: 'Open LaTeX editor' }));
    expect(onNavigate).toHaveBeenCalledWith('latex');
  });

  it('should show document/note/citation counts when data exists', () => {
    useAppStore.setState({
      documents: [{ id: 'doc-1', title: 'T', author: 'A', year: 2024, filePath: '', indexedAt: '', contentHash: '', blobSyncedAt: null }],
      notes: [{ id: 'n-1', highlightId: '', docId: '', content: '', aiGenerated: false, sourceText: '', createdAt: '' }],
      citations: [{ id: 'c-1', docId: '', highlightId: '', bibtexKey: '', author: '', title: '', year: 0, format: 'bibtex', rawBibtex: '', createdAt: '' }],
    });
    render(<DashboardView />);
    expect(screen.getByText(/1 document · 1 note · 1 citation/)).toBeInTheDocument();
  });

  it('should disable Generate Synthesis button when fewer than 5 notes', () => {
    useAppStore.setState({ notes: [{ id: 'n-1', highlightId: '', docId: '', content: 'A note', aiGenerated: false, sourceText: '', createdAt: '' }] });
    render(<DashboardView />);
    const btn = screen.getByRole('button', { name: /Generate Synthesis/i });
    expect(btn).toBeDisabled();
  });
});
