import { describe, it, expect } from 'vitest';
import { parseRoute } from '../../lib/route';

describe('parseRoute', () => {
  it('recognises the OAuth callback', () => {
    expect(parseRoute('/auth/callback')).toEqual({ kind: 'auth-callback' });
  });

  it('recognises a share link in hosted mode', () => {
    expect(parseRoute('/d/abc123_-XYZ', { selfHosted: false })).toEqual({ kind: 'share', token: 'abc123_-XYZ' });
  });

  it('recognises a secure link page; its key is in the fragment, not the path (#92)', () => {
    expect(parseRoute('/s')).toEqual({ kind: 'secure-link' });
    expect(parseRoute('/s/')).toEqual({ kind: 'secure-link' });
    expect(parseRoute('/s/extra')).toEqual({ kind: 'app' });
  });

  it('tolerates a trailing slash in hosted mode', () => {
    expect(parseRoute('/d/abc123/', { selfHosted: false })).toEqual({ kind: 'share', token: 'abc123' });
  });

  it('recognises a direct project link in hosted mode', () => {
    const id = '3f2a1b7c-0d4e-4f5a-8b9c-1d2e3f4a5b6c';
    expect(parseRoute(`/p/${id}`, { selfHosted: false })).toEqual({ kind: 'project', projectId: id });
  });

  it('defaults to Open Core (self-hosted) mode when no opts are passed', () => {
    const id = '3f2a1b7c-0d4e-4f5a-8b9c-1d2e3f4a5b6c';
    expect(parseRoute('/s')).toEqual({ kind: 'secure-link' });
    expect(parseRoute('/d/abc123')).toEqual({ kind: 'app' });
    expect(parseRoute(`/p/${id}`)).toEqual({ kind: 'app' });
  });

  it('falls back to the app for anything else', () => {
    for (const path of ['/', '/library', '/d/', '/d', '/p/', '/unknown']) {
      expect(parseRoute(path)).toEqual({ kind: 'app' });
    }
  });

  it('a self-hosted build has no share or project routes (#101)', () => {
    // Both reach the hosted service, which a self-hosted install does not
    // have; the relay serves index.html for any path, so they must not be
    // routed at all there.
    const id = '3f2a1b7c-0d4e-4f5a-8b9c-1d2e3f4a5b6c';
    expect(parseRoute(`/p/${id}`, { selfHosted: true })).toEqual({ kind: 'app' });
    expect(parseRoute('/d/abc123', { selfHosted: true })).toEqual({ kind: 'app' });
    expect(parseRoute('/s', { selfHosted: true })).toEqual({ kind: 'secure-link' });
    expect(parseRoute(`/p/${id}`, { selfHosted: false })).toEqual({ kind: 'project', projectId: id });
  });

  it('rejects a token containing path characters', () => {
    // The token goes straight into an API path, so it must not be able to
    // carry a traversal or a second segment.
    expect(parseRoute('/d/abc/../../etc', { selfHosted: false })).toEqual({ kind: 'app' });
    expect(parseRoute('/d/abc%2F..', { selfHosted: false })).toEqual({ kind: 'app' });
    expect(parseRoute('/d/ab.c', { selfHosted: false })).toEqual({ kind: 'app' });
  });
});
