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

import { FocusSidebar } from '../../components/FocusSidebar';
import { useAppStore } from '../../store/useAppStore';

describe('FocusSidebar', () => {
  beforeEach(() => {
    useAppStore.setState({
      citations: [],
      notes: [],
      aiMode: 'local',
      rightTab: 'citations',
      activeDocument: null,
      searchQuery: '',
    });
  });

  it('should render dashboard context view', () => {
    render(<FocusSidebar activeView="dashboard" />);
    expect(screen.getByText('Current Context')).toBeInTheDocument();
  });

  it('should render library view with Active Threads', () => {
    render(<FocusSidebar activeView="library" />);
    expect(screen.getByText('Active Threads')).toBeInTheDocument();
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

  it('should render notes view with Citation Usage', () => {
    render(<FocusSidebar activeView="notes" />);
    expect(screen.getByText('Citation Usage')).toBeInTheDocument();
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
});
