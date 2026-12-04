import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

/**
 * AGPL-3.0 section 13: users interacting with a self-hosted Papyr over a
 * network must be offered its source. The relay in the Docker image serves
 * the source tarball and licence texts at fixed paths, and the About dialog
 * links to them (#101).
 */

afterEach(() => {
  cleanup();
  vi.resetModules();
  vi.doUnmock('../../p2p/config');
  vi.doUnmock('../../api');
});

async function renderAbout(opts: { selfHosted: boolean; isTauri: boolean }) {
  vi.doMock('../../p2p/config', () => ({ selfHosted: opts.selfHosted }));
  vi.doMock('../../api', () => ({ isTauri: opts.isTauri }));
  const { AboutModal } = await import('../../components/AboutModal');
  render(<AboutModal open onClose={() => {}} />);
}

describe('About dialog licence notice (#101)', () => {
  it('links to the source, the licence and third-party licences in a self-hosted build', async () => {
    await renderAbout({ selfHosted: true, isTauri: false });
    expect(screen.getByRole('link', { name: /Source code/ })).toHaveAttribute('href', '/source/README.txt');
    // One page that lists every source archive: Papyr's own and the TeX
    // engine's (#35), rather than a link to only the first.
    expect(screen.getByRole('link', { name: /Source code/ })).not.toHaveAttribute('href', '/source/papyr-source.tar.gz');
    expect(screen.getByRole('link', { name: /License: AGPL-3.0/ })).toHaveAttribute('href', '/LICENSE.txt');
    expect(screen.getByRole('link', { name: /Third-party licenses/ })).toHaveAttribute('href', '/THIRD_PARTY_LICENSES.txt');
  });

  it('states the licence on desktop without linking to paths the app does not serve', async () => {
    await renderAbout({ selfHosted: false, isTauri: true });
    expect(screen.getByText(/AGPL-3\.0/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Source code/ })).toBeNull();
    expect(document.querySelector('a[href="/LICENSE.txt"]')).toBeNull();
  });
});
