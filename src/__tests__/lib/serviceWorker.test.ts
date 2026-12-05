import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const swPath = resolve(__dirname, '../../../public/sw.js');

describe('offline service worker (public/sw.js)', () => {
  const source = readFileSync(swPath, 'utf8');

  it('parses cleanly as valid JavaScript without duplicate declarations', () => {
    expect(() => new vm.Script(source, { filename: 'public/sw.js' })).not.toThrow();
  });

  it('complies with strict CSP (no eval, Function constructor, or third-party URLs)', () => {
    expect(source).not.toMatch(/\beval\s*\(/);
    expect(source).not.toMatch(/\bnew\s+Function\s*\(/);
    expect(source).not.toMatch(/https?:\/\//i);
  });

  it('registers install, activate, and fetch listeners and bypasses relay/texlive/metrics', () => {
    const events: string[] = [];
    const sandbox = {
      self: {
        location: { origin: 'https://papyr.example.org' },
        addEventListener(type: string) {
          events.push(type);
        },
        skipWaiting: () => Promise.resolve(),
        clients: { claim: () => Promise.resolve() },
      },
      URL,
      Response,
    };
    vm.runInNewContext(source, sandbox);
    expect(events).toEqual(['install', 'activate', 'fetch']);
    expect(source).toContain("'/rooms/'");
    expect(source).toContain("'/texlive/'");
    expect(source).toContain("'/source/'");
    expect(source).toContain("'/metrics'");
    expect(source).toContain("'/healthz'");
  });
});
