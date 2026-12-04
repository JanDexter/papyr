import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

/**
 * The export button said ".zip" in every build, but the web build downloads
 * a JSON file (#101). The label must name what the button produces.
 */

vi.mock('@tauri-apps/api/core', () => import('../../__mocks__/@tauri-apps/api/core'));

afterEach(() => {
  cleanup();
  vi.resetModules();
  vi.doUnmock('../../api');
});

async function renderSettings(isTauri: boolean) {
  vi.doMock('../../api', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../api')>()),
    isTauri,
  }));
  const { SettingsModal } = await import('../../components/SettingsModal');
  const { useAppStore } = await import('../../store/useAppStore');
  useAppStore.setState({ settingsOpen: true });
  render(<SettingsModal />);
}

describe('workspace export label (#101)', () => {
  it('says .json in the web build', async () => {
    await renderSettings(false);
    expect(screen.getByRole('button', { name: 'Export Workspace (.json)' })).toBeInTheDocument();
    expect(screen.queryByText(/\.zip/)).toBeNull();
  });

  it('says .zip on desktop', async () => {
    await renderSettings(true);
    expect(screen.getByRole('button', { name: 'Export Workspace (.zip)' })).toBeInTheDocument();
  });
});
