// @vitest-environment node
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WS from 'ws';
import { createRelay, configFromEnv } from '../../../relay/server.mjs';
import { formatCapability, generateEditCapability, viewOf } from '../../p2p/capability';
import {
  acquireSession, forgetSession, isSafeFilename, releaseSession,
} from '../../p2p/projectSession';
import type { SecureLinkRecord } from '../../p2p/linkStore';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';

// The session builds its client without an injected WebSocket.
(globalThis as Record<string, unknown>).WebSocket ??= WS;

type Relay = Awaited<ReturnType<typeof createRelay>>;
let dataDir: string;
let relay: Relay;
const opened: string[] = [];

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'papyr-session-'));
  relay = await createRelay(configFromEnv({ PORT: '0', HOST: '127.0.0.1', DATA_DIR: dataDir }));
});

afterEach(async () => {
  for (const id of opened.splice(0)) await forgetSession(id);
  await relay.close();
  await rm(dataDir, { recursive: true, force: true });
});

async function waitFor(cond: () => boolean, ms = 5000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 10));
  }
}

async function records() {
  const cap = await generateEditCapability();
  const relayUrl = `ws://127.0.0.1:${relay.port}`;
  const now = new Date().toISOString();
  return {
    edit: { capability: formatCapability(cap), relayUrl, createdAt: now } as SecureLinkRecord,
    view: { capability: formatCapability(viewOf(cap)), relayUrl, createdAt: now } as SecureLinkRecord,
  };
}

function open(projectId: string, record: SecureLinkRecord) {
  const written = new Map<string, string>();
  opened.push(projectId);
  return acquireSession(projectId, record, async (name, content) => { written.set(name, content); })
    .then(session => ({ session, written }));
}

describe('secure project sessions (#92)', () => {
  it('a recipient learns every file from the room and gets them written locally', async () => {
    const { edit, view } = await records();
    const owner = await open('owner-proj', edit);
    await owner.session.whenSynced();
    owner.session.seed('Thesis', { 'main.tex': '\\input{ch1}', 'ch1.tex': 'Chapter one', 'refs.bib': '@book{x}' });

    const guest = await open('guest-proj', view);
    await guest.session.whenSynced();
    await waitFor(() => guest.session.fileNames().length === 3);
    expect(guest.session.meta.get('name')).toBe('Thesis');
    await waitFor(() => guest.written.get('ch1.tex') === 'Chapter one');
    expect(guest.written.get('main.tex')).toBe('\\input{ch1}');
  });

  it('live edits to a file that is not open still reach the local copy', async () => {
    const { edit } = await records();
    const a = await open('a', edit);
    await a.session.whenSynced();
    a.session.seed('P', { 'main.tex': '', 'ch2.tex': '' });
    const b = await open('b', edit);
    await b.session.whenSynced();
    await waitFor(() => b.session.hasFile('ch2.tex'));
    a.session.text('ch2.tex').insert(0, 'new paragraph');
    await waitFor(() => b.written.get('ch2.tex') === 'new paragraph');
  });

  it('a view-only session cannot add files or seed', async () => {
    const { view } = await records();
    const v = await open('v', view);
    await v.session.whenSynced();
    v.session.seed('X', { 'main.tex': 'hi' });
    v.session.addFile('extra.tex', 'x');
    expect(v.session.fileNames()).toEqual([]);
    expect(v.session.canWrite).toBe(false);
  });

  it('keeps an offline edit across a restart and delivers it when back online', async () => {
    const { edit, view } = await records();
    const first = await open('offline-proj', edit);
    await first.session.whenSynced();
    first.session.seed('P', { 'main.tex': 'v1' });
    await waitFor(() => first.session.client.pendingCount() === 0);

    // Relay goes away; the edit can only be queued.
    const port = relay.port;
    await relay.close();
    const t = first.session.text('main.tex');
    t.delete(0, t.length);
    t.insert(0, 'v2 written offline');
    await new Promise(r => setTimeout(r, 600)); // let the local save run
    await releaseSession('offline-proj');

    // Restart the app (new session, same project) and the relay.
    relay = await createRelay(configFromEnv({ PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir }));
    const second = await open('offline-proj', edit);
    expect(second.session.text('main.tex').toString()).toBe('v2 written offline');
    await second.session.whenSynced();
    await waitFor(() => second.session.client.pendingCount() === 0);

    const reader = await open('reader', view);
    await waitFor(() => reader.session.text('main.tex').toString() === 'v2 written offline');
  });

  it('accepts ordinary filenames and refuses traversal and prototype keys', () => {
    for (const ok of ['main.tex', 'chapters/intro.tex', 'refs.bib', 'Figure 1.png']) {
      expect(isSafeFilename(ok)).toBe(true);
    }
    for (const bad of ['../etc/passwd', '/abs.tex', 'a/../../b', '__proto__', '.hidden', 'a\\b.tex', '', 'x/']) {
      expect(isSafeFilename(bad)).toBe(false);
    }
  });
});

describe('hostile room contents (#101)', () => {
  it("rewrites a remote peer's malicious awareness colour to a safe hex colour", async () => {
    const { edit } = await records();
    const { session } = await open('aw-proj', edit);
    const remote = new Awareness(new Y.Doc());
    remote.setLocalStateField('user', { name: 1, color: 'red;position:fixed;inset:0;z-index:99999' });
    applyAwarenessUpdate(session.awareness, encodeAwarenessUpdate(remote, [remote.clientID]), 'remote');
    const user = session.awareness.getStates().get(remote.clientID)?.user as Record<string, unknown>;
    expect(user.color).toMatch(/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/);
    expect(user.colorLight).toMatch(/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/);
    expect(user.name).toBe('Anonymous');
    remote.destroy();
  });

  it('stops mirroring files beyond the cap and says so', async () => {
    const { edit, view } = await records();
    const owner = await open('cap-owner', edit);
    await owner.session.whenSynced();
    owner.session.seed('Big', {
      'a.tex': 'x'.repeat(40), 'b.tex': 'x'.repeat(40), 'c.tex': 'x'.repeat(40),
      'd.tex': 'y', 'e.tex': 'z',
    });

    const written = new Map<string, string>();
    opened.push('cap-guest');
    const guest = await acquireSession('cap-guest', view, async (name, content) => { written.set(name, content); },
      { limits: { maxBytes: 100, maxFiles: 3 } });
    await guest.whenSynced();
    await waitFor(() => guest.fileNames().length === 5);
    await guest.mirrorNow();
    const total = Array.from(written.values()).reduce((n, c) => n + c.length, 0);
    expect(written.size).toBeLessThanOrEqual(3);
    expect(total).toBeLessThanOrEqual(100);
    expect(guest.getSnapshot().mirrorWarning).toMatch(/not saved on this device/i);
  });

  it('a storage-full error from the mirror does not escape and is reported', async () => {
    const { edit } = await records();
    opened.push('quota-proj');
    const session = await acquireSession('quota-proj', edit, async () => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    await session.whenSynced();
    session.seed('Q', { 'main.tex': 'hello' });
    await expect(session.mirrorNow()).resolves.toBeUndefined();
    expect(session.getSnapshot().mirrorWarning).toMatch(/storage/i);
  });

  it('refuses names that end in a space or a dot in any segment', () => {
    for (const bad of ['main.tex ', 'main.tex.', 'ch /x.tex', 'ch./x.tex']) {
      expect(isSafeFilename(bad)).toBe(false);
    }
    expect(isSafeFilename('Figure 1.png')).toBe(true);
  });

  it('excludes binary assets from new shares and from older rooms that registered them as text', async () => {
    const { edit } = await records();
    const { session, written } = await open('assets', edit);
    await session.whenSynced();
    session.seed('P', { 'main.tex': 'paper', 'images/plot.PNG': '' });
    expect(session.hasFile('images/plot.PNG')).toBe(false);
    session.files.set('images/plot.PNG', true);
    session.text('images/plot.PNG').insert(0, 'stale text');
    expect(session.fileNames()).toEqual(['main.tex']);
    await session.mirrorNow();
    expect(written.has('images/plot.PNG')).toBe(false);
    expect(written.get('main.tex')).toBe('paper');
  });

  it('waits for an in-flight mirror before closing a deleted project', async () => {
    const { edit } = await records();
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let writes = 0;
    opened.push('draining');
    const session = await acquireSession('draining', edit, async () => {
      if (++writes === 1) await blocked;
    });
    await session.whenSynced();
    session.seed('P', { 'main.tex': 'first' });
    const pending = session.mirrorNow();
    await waitFor(() => writes === 1);
    const queued = session.mirrorNow();
    const closing = forgetSession('draining');
    release();
    await Promise.all([pending, queued, closing]);
    expect(writes).toBe(1);
  });

  it('keeps the first of two names that differ only in case', async () => {
    const { edit } = await records();
    const a = await open('case-a', edit);
    await a.session.whenSynced();
    a.session.seed('P', { 'main.tex': 'real' });
    const b = await open('case-b', edit);
    await b.session.whenSynced();
    await waitFor(() => b.session.fileNames().includes('main.tex'));

    // Neither side may add a case-twin itself...
    b.session.addFile('MAIN.tex', 'evil');
    expect(b.session.hasFile('MAIN.tex')).toBe(false);

    // ...and one forced into the room by a modified client is not listed
    // or written locally.
    b.session.doc.transact(() => {
      b.session.text('MAIN.tex').insert(0, 'evil');
      b.session.files.set('MAIN.tex', true);
    });
    await waitFor(() => a.session.files.has('MAIN.tex'));
    expect(a.session.fileNames()).toEqual(['main.tex']);
    await a.session.mirrorNow();
    expect(a.written.has('MAIN.tex')).toBe(false);
    expect(a.written.get('main.tex')).toBe('real');
  });
});
