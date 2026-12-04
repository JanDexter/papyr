// @vitest-environment node
/**
 * The relay serving the web app (#99): security headers, caching, and the
 * single-page fallback. Keys for secure links live in the page, so the
 * page's CSP is part of the security model, not decoration.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRelay, configFromEnv } from '../../../relay/server.mjs';

let relay: Awaited<ReturnType<typeof createRelay>>;
let dir: string;
let base: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'papyr-static-'));
  const site = path.join(dir, 'dist');
  await mkdir(path.join(site, 'assets'), { recursive: true });
  await writeFile(path.join(site, 'index.html'), '<!doctype html><title>t</title>');
  await writeFile(path.join(site, 'assets', 'app-abc123.js'), 'console.log(1)');
  // The in-browser TeX engine and tree (#35).
  await mkdir(path.join(site, 'texlive', 'engine'), { recursive: true });
  await mkdir(path.join(site, 'texlive', 'pdftex'), { recursive: true });
  await writeFile(path.join(site, 'texlive', 'engine', 'swiftlatexpdftex.wasm'), Buffer.alloc(64 * 1024, 7));
  await writeFile(path.join(site, 'texlive', 'pdftex', 'swiftlatexpdftex.fmt'), Buffer.alloc(64 * 1024, 9));
  await writeFile(path.join(site, 'texlive', 'pdftex', 'article.cls'), 'x'.repeat(4096));
  await writeFile(path.join(site, 'texlive', 'pdftex', 'tiny.sty'), 'x');
  // Things a careless build or deploy leaves in the served directory.
  await writeFile(path.join(site, '.env'), 'SECRET=1');
  await writeFile(path.join(site, 'assets', '.secret'), 'SECRET=1');
  await mkdir(path.join(site, '.git'), { recursive: true });
  await writeFile(path.join(site, '.git', 'config'), 'SECRET=1');
  relay = await createRelay(configFromEnv({
    PORT: '0', HOST: '127.0.0.1', DATA_DIR: path.join(dir, 'data'), STATIC_DIR: site,
  }));
  base = `http://127.0.0.1:${relay.port}`;
});

afterAll(async () => {
  await relay.close();
  await rm(dir, { recursive: true, force: true });
});

function directives(csp: string): Map<string, string[]> {
  return new Map(csp.split(';').map(d => d.trim().split(/\s+/)).filter(d => d[0]).map(([k, ...v]) => [k, v]));
}

describe('relay static serving (#99)', () => {
  it('sends a CSP that allows only this origin to run code, and forbids framing', async () => {
    const res = await fetch(`${base}/`);
    const csp = directives(res.headers.get('content-security-policy') ?? '');
    expect(csp.get('default-src')).toEqual(["'self'"]);
    // WebAssembly (papyr-core) needs wasm-unsafe-eval; nothing else may run.
    expect(csp.get('script-src')).toEqual(["'self'", "'wasm-unsafe-eval'"]);
    expect(csp.get('frame-ancestors')).toEqual(["'none'"]);
    expect(csp.get('object-src')).toEqual(["'none'"]);
    expect(csp.get('base-uri')).toEqual(["'self'"]);
    // Fonts are bundled: no third-party font or style host.
    expect(csp.get('font-src')).toEqual(["'self'", 'data:']);
    expect(csp.get('style-src')?.some(s => s.startsWith('https:') || s.includes('googleapis'))).toBe(false);
  });

  it('sends the other hardening headers on every file', async () => {
    for (const url of [`${base}/`, `${base}/assets/app-abc123.js`, `${base}/s`]) {
      const res = await fetch(url);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
      expect(res.headers.get('x-frame-options')).toBe('DENY');
      expect(res.headers.get('cross-origin-opener-policy')).toBe('same-origin');
      expect(res.headers.get('permissions-policy')).toContain('camera=()');
    }
  });

  it('caches hashed assets for good and the page not at all', async () => {
    expect((await fetch(`${base}/assets/app-abc123.js`)).headers.get('cache-control')).toContain('immutable');
    expect((await fetch(`${base}/`)).headers.get('cache-control')).toBe('no-cache');
  });

  it('serves the engine\'s WebAssembly as application/wasm', async () => {
    const res = await fetch(`${base}/texlive/engine/swiftlatexpdftex.wasm`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/wasm');
  });

  it('gzips the engine, the format and TeX files, and the bytes survive', async () => {
    // fetch() asks for gzip and decodes it; the encoding header says it was used.
    const wasm = await fetch(`${base}/texlive/engine/swiftlatexpdftex.wasm`, { headers: { 'accept-encoding': 'gzip' } });
    expect(wasm.headers.get('content-encoding')).toBe('gzip');
    expect(Buffer.from(await wasm.arrayBuffer()).equals(Buffer.alloc(64 * 1024, 7))).toBe(true);
    const cls = await fetch(`${base}/texlive/pdftex/article.cls`, { headers: { 'accept-encoding': 'gzip' } });
    expect(cls.headers.get('content-encoding')).toBe('gzip');
    expect(await cls.text()).toBe('x'.repeat(4096));
  });

  it('sends a file as is to a client that does not accept gzip, and does not compress tiny files', async () => {
    const plain = await fetch(`${base}/texlive/pdftex/swiftlatexpdftex.fmt`, { headers: { 'accept-encoding': 'identity' } });
    expect(plain.headers.get('content-encoding')).toBeNull();
    expect(plain.headers.get('content-length')).toBe(String(64 * 1024));
    const tiny = await fetch(`${base}/texlive/pdftex/tiny.sty`, { headers: { 'accept-encoding': 'gzip' } });
    expect(tiny.headers.get('content-encoding')).toBeNull();
  });

  it('answers a conditional request for an unchanged file with 304, so no-cache means ask, not download', async () => {
    const first = await fetch(`${base}/texlive/pdftex/swiftlatexpdftex.fmt`);
    const etag = first.headers.get('etag');
    expect(etag).toBeTruthy();
    expect(first.headers.get('cache-control')).toBe('no-cache');
    const again = await fetch(`${base}/texlive/pdftex/swiftlatexpdftex.fmt`, { headers: { 'if-none-match': etag! } });
    expect(again.status).toBe(304);
    expect((await again.arrayBuffer()).byteLength).toBe(0);
    // A different validator gets the file.
    const other = await fetch(`${base}/texlive/pdftex/swiftlatexpdftex.fmt`, { headers: { 'if-none-match': 'W/"nope"' } });
    expect(other.status).toBe(200);
  });

  it('a 304 still carries the security headers', async () => {
    const etag = (await fetch(`${base}/`)).headers.get('etag')!;
    const res = await fetch(`${base}/`, { headers: { 'if-none-match': etag } });
    expect(res.status).toBe(304);
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });

  it('does not serve a TeX file that is not in the tree, and does not answer it with the app', async () => {
    expect((await fetch(`${base}/texlive/pdftex/nosuch.sty`)).status).toBe(404);
  });

  it('falls back to the app for routes, but 404s a missing file', async () => {
    const route = await fetch(`${base}/s`);
    expect(route.status).toBe(200);
    expect(route.headers.get('content-type')).toContain('text/html');
    expect((await fetch(`${base}/assets/missing-123.js`)).status).toBe(404);
  });

  it('never serves dotfiles or anything under a dot directory (#101)', async () => {
    for (const url of ['/.env', '/%2eenv', '/.git/config', '/assets/.secret', '/.git/']) {
      const res = await fetch(`${base}${url}`);
      expect(res.status, url).toBe(404);
      expect(await res.text(), url).not.toContain('SECRET');
    }
  });
});
