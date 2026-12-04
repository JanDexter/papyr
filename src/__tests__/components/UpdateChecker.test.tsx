import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Desktop auto-update (#111). The endpoint is a release asset of a private
 * repository, so the check fails on every installed copy until releases are
 * public. That must stay invisible; only a real, signed update may show a
 * banner. The test setup defines __TAURI_INTERNALS__, so `isTauri` is true.
 */

const check = vi.fn();
vi.mock('@tauri-apps/plugin-updater', () => ({ check: (...a: unknown[]) => check(...a) }));

import { UpdateChecker } from '../../components/UpdateChecker';

function fakeUpdate(install: () => Promise<void>) {
  return { available: true, version: '9.9.9', downloadAndInstall: vi.fn(install) };
}

// Lets the effect's dynamic import and the check promise settle.
const settle = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });

beforeEach(() => { check.mockReset(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('UpdateChecker (#111)', () => {
  it('shows nothing, and logs once without warning or error, when the endpoint is unreachable', async () => {
    check.mockRejectedValue(new Error('Could not fetch a valid release JSON from the remote'));
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn');
    const error = vi.spyOn(console, 'error');
    render(<UpdateChecker />);
    await settle();
    expect(check).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('update-banner')).toBeNull();
    expect(info).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('bounds the check with a timeout so a hung connection is not left open', async () => {
    check.mockResolvedValue(null);
    render(<UpdateChecker />);
    await settle();
    expect(check.mock.calls[0][0]).toEqual(expect.objectContaining({ timeout: expect.any(Number) }));
  });

  it('shows nothing when there is no newer release', async () => {
    check.mockResolvedValue(null);
    render(<UpdateChecker />);
    await settle();
    expect(screen.queryByTestId('update-banner')).toBeNull();
  });

  it('offers a found update and installs that same update without checking again', async () => {
    const update = fakeUpdate(async () => {});
    check.mockResolvedValue(update);
    render(<UpdateChecker />);
    await settle();
    expect(screen.getByText('Update available: v9.9.9.')).toBeTruthy();
    fireEvent.click(screen.getByText('Install'));
    await waitFor(() => expect(screen.getByText(/v9\.9\.9 is installed\. Restart Papyr/)).toBeTruthy());
    expect(update.downloadAndInstall).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('says plainly when the install fails, and can be dismissed', async () => {
    check.mockResolvedValue(fakeUpdate(async () => { throw new Error('signature mismatch'); }));
    render(<UpdateChecker />);
    await settle();
    fireEvent.click(screen.getByText('Install'));
    await waitFor(() => expect(screen.getByText('Update to v9.9.9 failed: signature mismatch')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('Dismiss'));
    expect(screen.queryByTestId('update-banner')).toBeNull();
  });
});

describe('updater configuration (#111)', () => {
  const conf = JSON.parse(readFileSync(path.resolve(__dirname, '../../../src-tauri/tauri.conf.json'), 'utf8'));

  it('has a public key, without which every update is rejected as unsigned', () => {
    const decoded = Buffer.from(conf.plugins.updater.pubkey, 'base64').toString('utf8');
    expect(decoded).toMatch(/^untrusted comment: minisign public key/);
  });

  it('produces the signed updater artifacts the release publishes', () => {
    expect(conf.bundle.createUpdaterArtifacts).toBe(true);
  });
});
