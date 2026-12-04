import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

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
      synthesis: null,
      isSynthesizing: false,
      synthesisError: null,
    });
  });

  it('should render without crashing', () => {
    render(<DashboardView />);
    expect(screen.getByText('Daily Synthesis')).toBeInTheDocument();
  });

  it('should show empty state message when no documents or notes', () => {
    render(<DashboardView />);
    expect(screen.getByText(/Upload documents and begin note-taking/)).toBeInTheDocument();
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
    render(<DashboardView />);
    const btn = screen.getByRole('button', { name: /Generate Synthesis/i });
    expect(btn).toBeDisabled();
  });
});
