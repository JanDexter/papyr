// @vitest-environment node
/**
 * Relay robustness against hostile or broken clients (#101): sockets that
 * reset mid-handshake, handshakes that ws aborts, peers that never read,
 * and connection floods. Each of these used to crash the process, pin a
 * room in memory, or grow memory without bound.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import * as Y from 'yjs';
import WS from 'ws';
import { createRelay, configFromEnv } from '../../../relay/server.mjs';
import { generateEditCapability, roomIdFor, type Capability } from '../../p2p/capability';
import { SecureSyncClient, roomUrl } from '../../p2p/SecureSyncClient';
import { toBase64Url } from '../../p2p/bytes';
import { S_ENTRY, S_SYNCED } from '../../p2p/frames';

type Relay = Awaited<ReturnType<typeof createRelay>>;

let dataDir: string;
let relay: Relay;
let relayUrl: string;
const live: SecureSyncClient[] = [];
const sockets: { terminate(): void }[] = [];

async function startRelay(overrides: Record<string, string> = {}, extra: Record<string, unknown> = {}) {
  relay = await createRelay({
    ...configFromEnv({ PORT: '0', HOST: '127.0.0.1', DATA_DIR: dataDir, ...overrides }),
    ...extra,
  });
  relayUrl = `ws://127.0.0.1:${relay.port}`;
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'papyr-relay-hard-'));
});

afterEach(async () => {
  for (const c of live.splice(0)) c.destroy();
  for (const s of sockets.splice(0)) s.terminate();
  await relay?.close();
  await rm(dataDir, { recursive: true, force: true });
});

async function waitFor(cond: () => boolean, ms = 5000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 10));
  }
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function upgradeRequest(p: string, version = 13) {
  return `GET ${p} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
    + `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: ${version}\r\n\r\n`;
}

async function roomPath(cap: Capability) {
  return `/rooms/${await roomIdFor(cap.publicKey)}?pk=${toBase64Url(cap.publicKey)}`;
}

/** Status of a WebSocket handshake: 101 when it opened, else the HTTP code. */
function handshake(url: string, headers: Record<string, string> = {}) {
  return new Promise<number>((res) => {
    const ws = new WS(url, { headers });
    sockets.push(ws);
    ws.on('unexpected-response', (_req, r) => res(r.statusCode ?? 0));
    ws.on('open', () => res(101));
    ws.on('error', () => res(-1));
  });
}

describe('relay hardening (#101)', () => {
  it('survives sockets that are reset in the middle of the upgrade', async () => {
    await startRelay();
    const cap = await generateEditCapability();
    const good = await roomPath(cap);
    const other = await generateEditCapability();
    // Right room, wrong key: refused after an await, by writing to the socket.
    const wrongKey = `/rooms/${await roomIdFor(cap.publicKey)}?pk=${toBase64Url(other.publicKey)}`;
    const uncaught: unknown[] = [];
    const onUncaught = (e: unknown) => uncaught.push(e);
    process.on('uncaughtException', onUncaught);
    try {
      for (let i = 0; i < 30; i++) {
        const s = net.connect(relay.port, '127.0.0.1');
        s.on('error', () => {});
        await new Promise(r => s.once('connect', r));
        s.write(upgradeRequest(i % 2 ? good : wrongKey));
        if (i % 3) await sleep(i % 5);
        s.resetAndDestroy();
      }
      await sleep(200);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
    expect(uncaught).toEqual([]);
    expect(await (await fetch(`http://127.0.0.1:${relay.port}/healthz`)).text()).toBe('ok');
  });

  it('unloads the room when ws aborts the handshake without calling back', async () => {
    await startRelay();
    const cap = await generateEditCapability();
    const roomId = await roomIdFor(cap.publicKey);
    const s = net.connect(relay.port, '127.0.0.1');
    s.on('error', () => {});
    await new Promise(r => s.once('connect', r));
    let response = '';
    s.on('data', (d) => { response += d.toString(); });
    s.write(upgradeRequest(await roomPath(cap), 99));
    await new Promise(r => s.once('close', r));
    expect(response).toMatch(/^HTTP\/1\.1 400/);
    // joining went back to 0, so nothing keeps the room loaded.
    await waitFor(() => !relay.store.rooms.has(roomId), 2000);
  });

  it('a peer that never reads is held to a bounded buffer and then dropped; others get everything in order', async () => {
    await startRelay({}, { sendStallMs: 1500 });
    const cap = await generateEditCapability();
    const roomId = await roomIdFor(cap.publicKey);
    const doc = new Y.Doc();
    const editor = new SecureSyncClient({
      relayUrl, capability: cap, doc, WebSocketImpl: WS as unknown as typeof WebSocket, batchMs: 5,
    });
    live.push(editor);
    editor.connect();
    await waitFor(() => editor.isSynced());
    const text = doc.getText('t');
    const chunk = 'x'.repeat(900_000);
    for (let i = 0; i < 12; i++) {
      text.insert(text.length, chunk);
      await waitFor(() => editor.pendingCount() === 0, 10000);
    }

    // The slow peer stops reading as soon as the handshake is done.
    const slow = new WS(roomUrl(relayUrl, roomId, cap.publicKey));
    sockets.push(slow);
    slow.on('error', () => {});
    await new Promise<void>(r => slow.once('upgrade', (res) => { res.socket.pause(); r(); }));

    // A normal reader, recording the seqs it is sent.
    const seqs: number[] = [];
    let head = -1;
    const reader = new WS(roomUrl(relayUrl, roomId, cap.publicKey));
    sockets.push(reader);
    reader.on('message', (d: Buffer) => {
      if (d[0] === S_ENTRY) seqs.push(d.readUInt32BE(1));
      if (d[0] === S_SYNCED) head = d.readUInt32BE(5);
    });
    await waitFor(() => head >= 0, 10000);

    const room = relay.store.rooms.get(roomId)!.room;
    const buffered = () => Math.max(...[...room.peers].map(p => (p as WS).bufferedAmount));
    let peak = 0;
    for (let i = 0; i < 6; i++) {
      text.insert(text.length, chunk);
      await waitFor(() => editor.pendingCount() === 0, 10000);
      peak = Math.max(peak, buffered());
    }
    await waitFor(() => seqs.length === head + 6, 10000);
    expect(seqs).toEqual(Array.from({ length: head + 6 }, (_, i) => i));
    // About 16 MiB went to the room; the slow peer holds at most the
    // high-water mark plus one frame in its socket.
    expect(peak).toBeLessThan(3 * 1024 * 1024);
    // ...and it is dropped once it makes no progress.
    await waitFor(() => room.peers.size === 2, 6000);
  }, 60000);

  it('caps connections per IP', async () => {
    await startRelay({ MAX_CONNECTIONS_PER_IP: '2' });
    const cap = await generateEditCapability();
    const url = roomUrl(relayUrl, await roomIdFor(cap.publicKey), cap.publicKey);
    expect(await handshake(url)).toBe(101);
    expect(await handshake(url)).toBe(101);
    expect(await handshake(url)).toBe(429);
  });

  it('counts upgrades still in progress toward MAX_CONNECTIONS', async () => {
    await startRelay({ MAX_CONNECTIONS: '2' });
    const caps = await Promise.all(Array.from({ length: 6 }, () => generateEditCapability()));
    const urls = await Promise.all(caps.map(async c => roomUrl(relayUrl, await roomIdFor(c.publicKey), c.publicKey)));
    const statuses = await Promise.all(urls.map(u => handshake(u)));
    expect(statuses.filter(s => s === 101).length).toBe(2);
  });

  it('uses the right-most X-Forwarded-For entry only with TRUST_PROXY', async () => {
    const cap = await generateEditCapability();
    await startRelay({ MAX_CONNECTIONS_PER_IP: '1', TRUST_PROXY: '1' });
    let url = roomUrl(relayUrl, await roomIdFor(cap.publicKey), cap.publicKey);
    expect(await handshake(url, { 'X-Forwarded-For': '203.0.113.9, 198.51.100.1' })).toBe(101);
    expect(await handshake(url, { 'X-Forwarded-For': '198.51.100.2' })).toBe(101);
    // A client cannot dodge the cap by prepending entries; the proxy appends.
    expect(await handshake(url, { 'X-Forwarded-For': '192.0.2.77, 198.51.100.1' })).toBe(429);
    for (const s of sockets.splice(0)) s.terminate();
    await relay.close();

    await startRelay({ MAX_CONNECTIONS_PER_IP: '1' });
    url = roomUrl(relayUrl, await roomIdFor(cap.publicKey), cap.publicKey);
    expect(await handshake(url, { 'X-Forwarded-For': '198.51.100.1' })).toBe(101);
    // Without TRUST_PROXY the header is ignored: same socket address.
    expect(await handshake(url, { 'X-Forwarded-For': '198.51.100.2' })).toBe(429);
  });
});
