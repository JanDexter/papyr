import { describe, it, expect } from 'vitest';
import {
  buildLink, formatCapability, generateEditCapability, parseCapability, parseLink,
  roomIdFor, secureLinksSupported, viewOf, type EditCapability,
} from '../../p2p/capability';
import { equalBytes } from '../../p2p/bytes';

describe('secure link capabilities (#92)', () => {
  it('is supported in the test runtime', async () => {
    expect(await secureLinksSupported()).toBe(true);
  });

  it('round-trips an edit capability, re-deriving its public key from the seed', async () => {
    const cap = await generateEditCapability();
    const text = formatCapability(cap);
    expect(text).toMatch(/^e1\.[A-Za-z0-9_-]{86}$/);
    const back = await parseCapability(text);
    expect(back.kind).toBe('edit');
    expect(equalBytes(back.publicKey, cap.publicKey)).toBe(true);
    expect(equalBytes((back as EditCapability).contentKey, cap.contentKey)).toBe(true);
  });

  it('narrows edit to view, and a view link holds no signing seed', async () => {
    const cap = await generateEditCapability();
    const view = viewOf(cap);
    const text = formatCapability(view);
    expect(text.startsWith('v1.')).toBe(true);
    const back = await parseCapability(text);
    expect(back.kind).toBe('view');
    expect('seed' in back).toBe(false);
    // Nothing of the seed is in the view link.
    expect(text).not.toContain(formatCapability(cap).slice(3, 46));
  });

  it('gives edit and view links the same room', async () => {
    const cap = await generateEditCapability();
    const a = await roomIdFor(cap.publicKey);
    const b = await roomIdFor(viewOf(cap).publicKey);
    expect(a).toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('rejects malformed keys', async () => {
    await expect(parseCapability('x1.abc')).rejects.toThrow();
    await expect(parseCapability('e1.' + 'A'.repeat(40))).rejects.toThrow(/length/);
  });

  it('puts the key in the fragment, and parses whole links or bare fragments', async () => {
    const cap = await generateEditCapability();
    const link = buildLink('https://papyr.example/', cap, 'wss://relay.example/?t=abc');
    const url = new URL(link);
    expect(url.pathname).toBe('/s');
    expect(url.search).toBe(''); // nothing secret in what is sent to a server
    expect(url.hash).toContain('c=e1.');

    const parsed = await parseLink(link);
    expect(parsed.relayUrl).toBe('wss://relay.example/?t=abc');
    expect(parsed.capability.kind).toBe('edit');
    const fromFragment = await parseLink(url.hash);
    expect(equalBytes((fromFragment.capability as EditCapability).contentKey, cap.contentKey)).toBe(true);
  });

  it('refuses a link without a relay or with a non-web relay', async () => {
    const cap = formatCapability(await generateEditCapability());
    await expect(parseLink(`#c=${cap}`)).rejects.toThrow(/relay/);
    await expect(parseLink(`#c=${cap}&r=${encodeURIComponent('javascript:alert(1)')}`)).rejects.toThrow(/relay/);
  });
});
