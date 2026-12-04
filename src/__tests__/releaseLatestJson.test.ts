/**
 * The updater manifest the release publishes (#111). An installed copy reads
 * it to decide whether to update and from where, so a wrong key or URL
 * silently strands that platform on its current version.
 */
import { describe, it, expect } from 'vitest';
// @ts-expect-error: plain .mjs script, no type declarations
import { buildLatestJson } from '../../scripts/release-latest-json.mjs';

const tag = 'v0.2.0-beta.1';
const repo = 'JanDexter/papyr';
const base = `https://github.com/${repo}/releases/download/${tag}`;
const all = {
  'Papyr_0.2.0-beta.1_x64-setup.exe.sig': 'sig-win\n',
  'Papyr_0.2.0-beta.1_universal.app.tar.gz.sig': 'sig-mac',
  'Papyr_0.2.0-beta.1_amd64.AppImage.sig': 'sig-linux',
};

describe('release latest.json (#111)', () => {
  it('maps each platform to its own signed updater artifact on this release', () => {
    const m = buildLatestJson({ tag, repo, signatures: all, pubDate: '2026-11-23T00:00:00Z' });
    expect(m.version).toBe('0.2.0-beta.1');
    expect(m.pub_date).toBe('2026-11-23T00:00:00Z');
    expect(m.platforms['windows-x86_64']).toEqual({ signature: 'sig-win', url: `${base}/Papyr_0.2.0-beta.1_x64-setup.exe` });
    expect(m.platforms['linux-x86_64']).toEqual({ signature: 'sig-linux', url: `${base}/Papyr_0.2.0-beta.1_amd64.AppImage` });
    // One universal build serves Intel and Apple silicon.
    for (const k of ['darwin-x86_64', 'darwin-aarch64']) {
      expect(m.platforms[k]).toEqual({ signature: 'sig-mac', url: `${base}/Papyr_0.2.0-beta.1_universal.app.tar.gz` });
    }
  });

  it('never points at an installer that has no signature (dmg, unsigned deb)', () => {
    const m = buildLatestJson({ tag, repo, signatures: all });
    const urls = Object.values(m.platforms).map((p: any) => p.url);
    expect(urls.some((u: string) => u.endsWith('.dmg') || u.endsWith('.deb'))).toBe(false);
    expect(m.platforms['linux-x86_64-deb']).toBeUndefined();
  });

  it('offers the deb under its installer key only when it was signed', () => {
    const m = buildLatestJson({ tag, repo, signatures: { ...all, 'papyr_0.2.0-beta.1_amd64.deb.sig': 'sig-deb' } });
    expect(m.platforms['linux-x86_64-deb'].url).toBe(`${base}/papyr_0.2.0-beta.1_amd64.deb`);
    expect(m.platforms['linux-x86_64'].url).toMatch(/\.AppImage$/);
  });

  it('refuses a release with a platform missing, rather than strand it', () => {
    const { ['Papyr_0.2.0-beta.1_universal.app.tar.gz.sig']: _mac, ...noMac } = all;
    expect(() => buildLatestJson({ tag, repo, signatures: noMac })).toThrow(/darwin-x86_64, darwin-aarch64/);
  });

  it('refuses a signature left over from another version', () => {
    expect(() => buildLatestJson({ tag, repo, signatures: { ...all, 'Papyr_0.1.0_x64-setup.exe.sig': 'old' } }))
      .toThrow(/does not belong to version/);
  });

  it('refuses an empty signature', () => {
    expect(() => buildLatestJson({ tag, repo, signatures: { ...all, 'Papyr_0.2.0-beta.1_amd64.AppImage.sig': ' \n' } }))
      .toThrow(/empty/);
  });
});
