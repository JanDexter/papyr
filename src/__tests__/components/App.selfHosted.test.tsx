import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import { __setMockResponse, __clearMockResponses } from '../../__mocks__/@tauri-apps/api/core';
import { buildLink, generateEditCapability } from '../../p2p/capability';

/**
 * #92: a self-hosted web build has no accounts. It must open without the
 * Google sign-in gate (#87 still applies to the hosted build; see
 * App.gate.web.test.tsx), and a secure link must land on its own page with
 * the key cleared from the address bar.
 */

vi.mock('@tauri-apps/api/core', () => import('../../__mocks__/@tauri-apps/api/core'));
vi.mock('../../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api')>()),
  isTauri: false,
}));
vi.mock('../../p2p/config', () => ({
  selfHosted: true,
  defaultRelayUrl: () => 'ws://relay.test',
  appBaseUrl: () => 'http://papyr.test',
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

afterEach(() => {
  cleanup();
  window.history.pushState({}, '', '/');
});

describe('self-hosted web build (#92)', () => {
  it('opens the app without signing in', () => {
    render(<App />);
    expect(screen.queryByTestId('sign-in-gate')).toBeNull();
    expect(document.querySelector('.app-shell')).not.toBeNull();
    // There is nothing to sign in to; a button for it could only fail.
    expect(screen.queryByRole('button', { name: /Sign in/ })).toBeNull();
  });

  it('lands a secure link on its own page and clears the key from the address bar', async () => {
    const cap = await generateEditCapability();
    const link = new URL(buildLink('http://papyr.test', cap, 'wss://relay.test'));
    window.history.pushState({}, '', `${link.pathname}${link.hash}`);
    render(<App />);
    expect(await screen.findByText('You have been invited to edit a document')).toBeInTheDocument();
    expect(screen.getByText('relay.test')).toBeInTheDocument();
    expect(window.location.hash).toBe('');
    expect(window.location.pathname).toBe('/s');
    // Nothing happens until the user asks.
    expect(screen.getByRole('button', { name: 'Open document' })).toBeEnabled();
  });

  it('a second link opened while already on /s is processed and its key cleared too (#101)', async () => {
    const first = new URL(buildLink('http://papyr.test', await generateEditCapability(), 'wss://relay.test'));
    window.history.pushState({}, '', `${first.pathname}${first.hash}`);
    render(<App />);
    expect(await screen.findByText('relay.test')).toBeInTheDocument();

    // Same-document navigation: only the fragment changes, so no reload and
    // no fresh useState initialiser.
    const second = new URL(buildLink('http://papyr.test', await generateEditCapability(), 'wss://other-relay.test'));
    await act(async () => {
      window.location.hash = second.hash;
      await new Promise(r => setTimeout(r, 20));
    });
    expect(window.location.hash).toBe('');
    expect(window.location.pathname).toBe('/s');
    expect(await screen.findByText('other-relay.test')).toBeInTheDocument();
  });

  it('says plainly when a secure link is broken', async () => {
    window.history.pushState({}, '', '/s#c=e1.short');
    render(<App />);
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(await screen.findByText("This link can't be opened")).toBeInTheDocument();
  });
});

describe('self-hosted build and hosted-service links (#101)', () => {
  it('treats /p/<id> and /d/<token> as the home page, without contacting any service', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    for (const path of ['/p/3f2a1b7c-0d4e-4f5a-8b9c-1d2e3f4a5b6c', '/d/abc123']) {
      window.history.pushState({}, '', path);
      render(<App />);
      await act(async () => { await new Promise(r => setTimeout(r, 0)); });
      expect(document.querySelector('.app-shell')).not.toBeNull();
      expect(screen.queryByText(/Opening shared/i)).toBeNull();
      expect(useAppStore.getState().activeSharedProjectId ?? null).toBeNull();
      cleanup();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
