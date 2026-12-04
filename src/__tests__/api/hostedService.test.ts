import { describe, it, expect, vi, afterEach } from 'vitest';
import { redeemShareLink, ApiError, apiBaseUrl } from '../../api/projects';
import { webApi } from '../../api/web';
import { useAppStore } from '../../store/useAppStore';
import { HOSTED_SYNC_URL, hasHostedService } from '../../lib/hostedService';

/**
 * The hosted service at a hard-coded workers.dev address has been shut
 * down, and a self-hosted image must not contact it or carry the owner's
 * infrastructure (#101). With no VITE_SYNC_URL there is no hosted service,
 * and the features that need one say so instead of calling out.
 */
describe('no hosted service configured (#101)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('defaults to no hosted service', () => {
    expect(HOSTED_SYNC_URL).toBe('');
    expect(hasHostedService).toBe(false);
    expect(apiBaseUrl()).toBe('');
    expect(useAppStore.getState().collabServerUrl).toBe('');
  });

  it('a share-link redeem fails with an honest message and makes no request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const err = await redeemShareLink('abc').catch(e => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.message).toMatch(/not connected to a hosted Papyr service/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('web sign-in fails before opening a popup or making a request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const openSpy = vi.spyOn(window, 'open');
    await expect(webApi.googleSignIn('id', '')).rejects.toThrow(/not connected to a hosted Papyr service/i);
    expect(openSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
