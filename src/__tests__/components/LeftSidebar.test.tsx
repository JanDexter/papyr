import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => import('../../__mocks__/@tauri-apps/api/core'));
vi.mock('@tauri-apps/api/webview', () => import('../../__mocks__/@tauri-apps/api/webview'));
vi.mock('@tauri-apps/plugin-dialog', () => import('../../__mocks__/@tauri-apps/plugin-dialog'));
vi.mock('../../api', async importOriginal => ({ ...await importOriginal<typeof import('../../api')>(), isTauri: false }));
vi.mock('../../collab/workspaceApi', () => ({
  createWorkspace: vi.fn(),
  joinWorkspace: vi.fn(),
  texRoomId: vi.fn(),
}));

import { LeftSidebar } from '../../components/LeftSidebar';
import { useAppStore } from '../../store/useAppStore';

describe('LeftSidebar', () => {
  beforeEach(() => {
    useAppStore.setState({
      documents: [],
      activeDocument: null,
      searchQuery: '',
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
});
