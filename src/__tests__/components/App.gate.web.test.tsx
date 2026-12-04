import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { invoke, __setMockResponse, __clearMockResponses } from '../../__mocks__/@tauri-apps/api/core';

/**
 * #87: the web app must not be usable without signing in.
 *
 * It used to render in full for anyone who opened the URL. In the browser
 * build nothing but a sign-in screen may be shown until there is a signed-in
 * user, and that includes share and project links.
 */

vi.mock('@tauri-apps/api/core', () => import('../../__mocks__/@tauri-apps/api/core'));
// The test setup defines __TAURI_INTERNALS__; these are the web build's rules.
vi.mock('../../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api')>()),
  isTauri: false,
}));
// The hosted build is the one with a sign-in gate, and it names its service.
vi.mock('../../p2p/config', () => ({
  selfHosted: false,
  defaultRelayUrl: () => '',
  appBaseUrl: () => 'https://papyr.test',
}));
vi.mock('../../lib/hostedService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/hostedService')>()),
  HOSTED_SYNC_URL: 'https://sync.example.test',
  hasHostedService: true,
}));
const redeemShareLink = vi.hoisted(() => vi.fn());
vi.mock('../../api/projects', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/projects')>()),
  redeemShareLink,
}));

import App from '../../App';
import { useAppStore } from '../../store/useAppStore';

const USER = { id: 'u1', email: 'researcher@example.edu', name: 'Jan', picture: '', accessToken: 't' };

function go(path: string) {
  window.history.pushState({}, '', path);
}

beforeEach(() => {
  __clearMockResponses();
  invoke.mockClear();
  redeemShareLink.mockReset();
  redeemShareLink.mockReturnValue(new Promise(() => {}));
  for (const cmd of ['list_documents', 'list_notes', 'list_citations', 'list_highlights', 'list_tex_projects', 'list_provenance_links']) {
    __setMockResponse(cmd, []);
  }
  go('/');
  useAppStore.setState({
    googleUser: null,
    authResolved: true,
    isSigningIn: false,
    // The restore attempt is driven by each test, not by the app's own load.
    loadAll: async () => {},
  });
});

afterEach(() => {
  cleanup();
  go('/');
});

const appShell = () => document.querySelector('.app-shell');

describe('web app without a session (#87)', () => {
  it('shows the sign-in screen and none of the app', () => {
    render(<App />);
    expect(screen.getByTestId('sign-in-gate')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in with Google' })).toBeEnabled();
    expect(appShell()).toBeNull();
    expect(screen.queryByText('Dashboard')).toBeNull();
  });

  it('shows neither the app nor a sign-in button while a stored session is being checked', () => {
    useAppStore.setState({ authResolved: false });
    render(<App />);
    expect(appShell()).toBeNull();
    expect(screen.queryByRole('button', { name: /Sign in/ })).toBeNull();
    expect(screen.getByText(/Checking your session/)).toBeInTheDocument();
  });

  it('does not redeem a share link for someone who is not signed in', () => {
    go('/d/abcDEF123_-');
    render(<App />);
    expect(screen.getByTestId('sign-in-gate')).toBeInTheDocument();
    expect(redeemShareLink).not.toHaveBeenCalled();
  });

  it('does not open a project link for someone who is not signed in', () => {
    go('/p/3f2a-project');
    render(<App />);
    expect(screen.getByTestId('sign-in-gate')).toBeInTheDocument();
    expect(appShell()).toBeNull();
  });

  it('starts sign-in from the button', async () => {
    const signIn = vi.fn(async () => {});
    useAppStore.setState({ signIn });
    render(<App />);
    await userEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }));
    expect(signIn).toHaveBeenCalledOnce();
  });

  it('says why when sign-in is refused, and stays on the sign-in screen', async () => {
    useAppStore.setState({ signIn: vi.fn(async () => { throw new Error('This account is not allowed to use Papyr.'); }) });
    render(<App />);
    await userEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This account is not allowed to use Papyr.');
    expect(appShell()).toBeNull();
  });
});

describe('web app with a session (#87)', () => {
  it('renders the app', () => {
    useAppStore.setState({ googleUser: USER });
    render(<App />);
    expect(appShell()).not.toBeNull();
    expect(screen.queryByTestId('sign-in-gate')).toBeNull();
  });

  it('lets the app through as soon as sign-in succeeds', async () => {
    render(<App />);
    expect(appShell()).toBeNull();
    await act(async () => { useAppStore.setState({ googleUser: USER }); });
    expect(appShell()).not.toBeNull();
  });

  it('goes on to the share link that was opened, once signed in', async () => {
    go('/d/abcDEF123_-');
    render(<App />);
    expect(redeemShareLink).not.toHaveBeenCalled();
    await act(async () => { useAppStore.setState({ googleUser: USER }); });
    expect(redeemShareLink).toHaveBeenCalledWith('abcDEF123_-');
  });

  it('returns to the sign-in screen on sign-out', async () => {
    useAppStore.setState({ googleUser: USER });
    render(<App />);
    await act(async () => { useAppStore.setState({ googleUser: null }); });
    expect(appShell()).toBeNull();
    expect(screen.getByTestId('sign-in-gate')).toBeInTheDocument();
  });

  it('keeps the OAuth callback route reachable without a session', () => {
    // The popup lands here mid-sign-in, before there is a user.
    useAppStore.setState({ googleUser: null });
    go('/auth/callback');
    render(<App />);
    expect(screen.queryByTestId('sign-in-gate')).toBeNull();
  });
});
