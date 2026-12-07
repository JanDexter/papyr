/**
 * The desktop app's Content Security Policy (#96). Each of these was found
 * broken by running the real app; nothing else in the unit suite sees the
 * policy, so it is pinned here.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const conf = JSON.parse(readFileSync(path.resolve(__dirname, '../../src-tauri/tauri.conf.json'), 'utf8'));
const security = conf.app.security;
const directives = new Map<string, string[]>(
  (security.csp as string).split(';').map(d => d.trim().split(/\s+/)).filter(d => d[0]).map(([k, ...v]) => [k, v]),
);

describe('desktop CSP (#96)', () => {
  it('lets the editor load its WebAssembly while keeping JavaScript eval blocked', () => {
    expect(directives.get('script-src')).toEqual(["'self'", "'wasm-unsafe-eval'"]);
  });

  it('lets IPC use its custom protocol instead of failing over on every launch', () => {
    expect(directives.get('connect-src')).toEqual(expect.arrayContaining(['ipc:', 'http://ipc.localhost']));
  });

  it('ships its fonts, so icons are not drawn as words offline and no font host is contacted (#99)', () => {
    const css = readFileSync(path.resolve(__dirname, '../index.css'), 'utf8');
    expect(css).not.toMatch(/@import\s+url\(['"]?https?:/);
    expect(directives.get('font-src')).toEqual(["'self'", 'data:']);
    expect(directives.get('style-src')?.filter(s => /^https?:/.test(s))).toEqual([]);
  });

  it("keeps 'unsafe-inline' styles working: no nonce is added to style-src", () => {
    // With a nonce in the list, browsers ignore 'unsafe-inline'.
    expect(directives.get('style-src')).toContain("'unsafe-inline'");
    expect(security.dangerousDisableAssetCspModification).toEqual(expect.arrayContaining(['style-src']));
  });
});
