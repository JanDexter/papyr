import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { __setMockResponse, __clearMockResponses } from '../../__mocks__/@tauri-apps/api/core';

/**
 * #87 gates the web app behind sign-in. The desktop app is not gated: it is
 * local-first and has to open, offline, for someone with no account. The
 * test setup defines __TAURI_INTERNALS__, so `isTauri` is true here.
 */

vi.mock('@tauri-apps/api/core', () => import('../../__mocks__/@tauri-apps/api/core'));
vi.mock('../../p2p/config', () => ({
  selfHosted: false,
  defaultRelayUrl: () => '',
  appBaseUrl: () => 'https://papyr.test',
}));

import App from '../../App';
import { useAppStore } from '../../store/useAppStore';

beforeEach(() => {
  __clearMockResponses();
  for (const cmd of ['list_documents', 'list_notes', 'list_citations', 'list_highlights', 'list_tex_projects', 'list_provenance_links']) {
    __setMockResponse(cmd, []);
  }
  window.history.pushState({}, '', '/');
  useAppStore.setState({ googleUser: null, authResolved: true, loadAll: async () => {} });
});

afterEach(() => { cleanup(); });

describe('desktop app without a session (#87: not gated)', () => {
  it('renders the app', () => {
    render(<App />);
    expect(document.querySelector('.app-shell')).not.toBeNull();
    expect(screen.queryByTestId('sign-in-gate')).toBeNull();
  });

  it('renders the app while a stored session is still being checked', () => {
    useAppStore.setState({ authResolved: false });
    render(<App />);
    expect(document.querySelector('.app-shell')).not.toBeNull();
  });

  it('still offers sign-in for the cloud features', () => {
    render(<App />);
    expect(screen.getByRole('button', { name: 'Sign in with Google' })).toBeInTheDocument();
  });
});
