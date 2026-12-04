// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as Y from 'yjs';
import WS, { WebSocketServer } from 'ws';
import { createRelay, configFromEnv } from '../../../relay/server.mjs';
import {
  generateEditCapability, importContentKey, importSigningKey, importVerifyKey, roomIdFor, viewOf,
  type Capability, type EditCapability,
} from '../../p2p/capability';
import { SecureSyncClient, roomUrl } from '../../p2p/SecureSyncClient';
import {
  KIND_PROOF, KIND_SNAPSHOT, KIND_UPDATE, S_ACK, S_CHALLENGE, S_ENTRY, S_REJECT, sealFrame, sealProof,
  type FrameKeys,
} from '../../p2p/frames';

type Relay = Awaited<ReturnType<typeof createRelay>>;

let dataDir: string;
let relay: Relay;
let relayUrl: string;
const live: SecureSyncClient[] = [];

async function startRelay(overrides: Record<string, string> = {}) {
  relay = await createRelay(configFromEnv({ PORT: '0', HOST: '127.0.0.1', DATA_DIR: dataDir, ...overrides }));
  relayUrl = `ws://127.0.0.1:${relay.port}`;
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'papyr-relay-'));
  await startRelay();
});

afterEach(async () => {
  for (const c of live.splice(0)) c.destroy();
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

function join(capability: Capability, extra: Partial<ConstructorParameters<typeof SecureSyncClient>[0]> = {}) {
  const doc = new Y.Doc();
  const warnings: string[] = [];
  let synced = false;
  const client = new SecureSyncClient({
    relayUrl, capability, doc,
    WebSocketImpl: WS as unknown as typeof WebSocket,
    batchMs: 5,
    onSynced: () => { synced = true; },
    onWarning: (m) => warnings.push(m),
    ...extra,
  });
  live.push(client);
  client.connect();
  return { doc, client, warnings, text: doc.getText('t'), isSynced: () => synced };
}

async function keysFor(cap: EditCapability): Promise<FrameKeys> {
  return {
    roomId: await roomIdFor(cap.publicKey),
    contentKey: await importContentKey(cap.contentKey),
    verifyKey: await importVerifyKey(cap.publicKey),
    signingKey: await importSigningKey(cap.seed),
  };
}

/** A raw socket to the room, for sending what a well-behaved client wouldn't.
 * With an edit capability it answers the relay's challenge (#101) before
 * resolving, as SecureSyncClient does. */
async function rawSocket(cap: Capability) {
  const ws = new WS(roomUrl(relayUrl, await roomIdFor(cap.publicKey), cap.publicKey));
  const messages: Buffer[] = [];
  const challenged = new Promise<Buffer>((res) => {
    ws.on('message', (d: Buffer) => {
      messages.push(d);
      if (d[0] === S_CHALLENGE) res(d);
    });
  });
  await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', rej); });
  if (cap.kind === 'edit') {
    const challenge = await challenged;
    ws.send(await sealProof(await keysFor(cap), new Uint8Array(challenge.subarray(1))));
  }
  return { ws, messages };
}

describe('Papyr relay (#92)', () => {
  it('two editors converge', async () => {
    const cap = await generateEditCapability();
    const a = join(cap);
    const b = join(cap);
    await waitFor(() => a.isSynced() && b.isSynced());
    a.text.insert(0, 'Hello ');
    b.text.insert(0, 'World');
    await waitFor(() => a.text.toString().length === 11 && b.text.toString().length === 11);
    expect(a.text.toString()).toBe(b.text.toString());
  });

  it('a late joiner catches up, also after the relay restarts', async () => {
    const cap = await generateEditCapability();
    const a = join(cap);
    await waitFor(() => a.isSynced());
    a.text.insert(0, 'persisted');
    await waitFor(() => a.client.pendingCount() === 0);

    a.client.destroy();
    await relay.close();
    await startRelay();

    const late = join(viewOf(cap));
    await waitFor(() => late.text.toString() === 'persisted');
  });

  it('a viewer receives edits but sends none', async () => {
    const cap = await generateEditCapability();
    const editor = join(cap);
    const viewer = join(viewOf(cap));
    await waitFor(() => editor.isSynced() && viewer.isSynced());
    editor.text.insert(0, 'from editor');
    await waitFor(() => viewer.text.toString() === 'from editor');

    // Even if the viewer's local doc changes (a bug, or devtools), the
    // client has nothing to sign it with and does not send it.
    viewer.text.insert(0, 'X');
    await new Promise(r => setTimeout(r, 100));
    expect(editor.text.toString()).toBe('from editor');
    expect(viewer.client.pendingCount()).toBe(0);
  });

  it('drops an edit signed with any key other than the room key, at the relay', async () => {
    const cap = await generateEditCapability();
    const editor = join(cap);
    await waitFor(() => editor.isSynced());

    // A viewer who patches their client: they know the content key, so the
    // ciphertext decrypts, but they can only sign with a key of their own.
    const forger = await generateEditCapability();
    const doc = new Y.Doc();
    doc.getText('t').insert(0, 'vandalism');
    const forged = await sealFrame(
      { ...(await keysFor(cap)), signingKey: await importSigningKey(forger.seed) },
      KIND_UPDATE, Y.encodeStateAsUpdate(doc),
    );
    const raw = await rawSocket(viewOf(cap));
    raw.ws.send(forged);
    await waitFor(() => raw.messages.some(m => m[0] === S_REJECT));
    expect(raw.messages.find(m => m[0] === S_REJECT)![1]).toBe(2); // bad signature
    await new Promise(r => setTimeout(r, 100));
    expect(editor.text.toString()).toBe('');
    raw.ws.close();
  });

  it('a peer ignores a forged frame even when the relay passes it on', async () => {
    // A hostile relay could skip its checks. Model that by handing a client
    // a forged entry directly.
    const cap = await generateEditCapability();
    const forger = await generateEditCapability();
    const doc = new Y.Doc();
    doc.getText('t').insert(0, 'from a hostile relay');
    const forged = await sealFrame(
      { ...(await keysFor(cap)), signingKey: await importSigningKey(forger.seed) },
      KIND_UPDATE, Y.encodeStateAsUpdate(doc),
    );
    const victim = join(cap);
    await waitFor(() => victim.isSynced());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const handle = (victim.client as any).handle.bind(victim.client);
    await handle(new Uint8Array(Buffer.concat([Buffer.from([S_ENTRY, 0, 0, 0, 0]), forged])));
    expect(victim.text.toString()).toBe('');
    expect(victim.warnings.join(' ')).toMatch(/failed verification/);
  });

  it('refuses a public key that does not belong to the room', async () => {
    const cap = await generateEditCapability();
    const other = await generateEditCapability();
    const url = roomUrl(relayUrl, await roomIdFor(cap.publicKey), other.publicKey);
    const status = await new Promise<number>((res) => {
      const ws = new WS(url);
      ws.on('unexpected-response', (_req, r) => res(r.statusCode ?? 0));
      ws.on('open', () => res(101));
    });
    expect(status).toBe(403);
  });

  it('rejects garbage and oversized frames', async () => {
    await relay.close();
    await startRelay({ MAX_UPDATE_BYTES: '512' });
    const cap = await generateEditCapability();
    const raw = await rawSocket(cap);
    raw.ws.send(Buffer.from([1, 0, 1, 2, 3]));
    const big = await sealFrame(await keysFor(cap), KIND_UPDATE, new Uint8Array(2000));
    raw.ws.send(big);
    await waitFor(() => raw.messages.filter(m => m[0] === S_REJECT).length === 2);
    expect(raw.messages.filter(m => m[0] === S_REJECT).map(m => m[1])).toEqual([1, 3]);
    raw.ws.close();
  });

  it('requires the access token when one is configured', async () => {
    await relay.close();
    await startRelay({ RELAY_ACCESS_TOKEN: 's3cret' });
    const cap = await generateEditCapability();
    const without = join(cap);
    await new Promise(r => setTimeout(r, 200));
    expect(without.isSynced()).toBe(false);
    without.client.destroy();

    relayUrl = `${relayUrl}/?t=s3cret`;
    const withToken = join(cap);
    await waitFor(() => withToken.isSynced());
  });

  it('compacts the log through an editor snapshot, and late joiners still converge', async () => {
    const cap = await generateEditCapability();
    const a = join(cap, { compactAfter: 10 });
    await waitFor(() => a.isSynced());
    for (let i = 0; i < 30; i++) {
      a.text.insert(a.text.length, `line ${i}\n`);
      await waitFor(() => a.client.pendingCount() === 0);
    }
    const roomId = await roomIdFor(cap.publicKey);
    await waitFor(() => (relay.store.rooms.get(roomId)?.room.base ?? 0) > 0, 8000);
    expect((await stat(path.join(dataDir, `${roomId}.snap`))).size).toBeGreaterThan(0);

    const late = join(viewOf(cap));
    await waitFor(() => late.text.toString() === a.text.toString());
    expect(late.text.toString()).toContain('line 29');
  });

  it('refuses an editor frame replayed by someone holding only the view link (#101)', async () => {
    const cap = await generateEditCapability();
    const roomId = await roomIdFor(cap.publicKey);
    const editor = join(cap);
    await waitFor(() => editor.isSynced());
    // The viewer listens, so it sees the editor's signed frame go by.
    const viewer = await rawSocket(viewOf(cap));
    editor.text.insert(0, 'signed by the editor');
    await waitFor(() => viewer.messages.some(m => m[0] === S_ENTRY));
    const stolen = viewer.messages.find(m => m[0] === S_ENTRY)!.subarray(5);
    const head = relay.store.rooms.get(roomId)!.room.head;

    for (let i = 0; i < 5; i++) viewer.ws.send(stolen);
    await waitFor(() => viewer.messages.filter(m => m[0] === S_ACK || m[0] === S_REJECT).length === 5);
    expect(viewer.messages.filter(m => m[0] === S_ACK)).toEqual([]);
    expect(viewer.messages.filter(m => m[0] === S_REJECT).map(m => m[1])).toEqual([7, 7, 7, 7, 7]);
    expect(relay.store.rooms.get(roomId)!.room.head).toBe(head);
    viewer.ws.close();
  });

  it('does not accept a proof made for another connection, or a second try (#101)', async () => {
    const cap = await generateEditCapability();
    const roomId = await roomIdFor(cap.publicKey);
    const keys = await keysFor(cap);
    // An editor's proof, seen on the wire, answers that connection's nonce only.
    const editor = await rawSocket(cap);
    const editorNonce = editor.messages.find(m => m[0] === S_CHALLENGE)!.subarray(1);
    const seenProof = await sealProof(keys, new Uint8Array(editorNonce));

    const viewer = await rawSocket(viewOf(cap));
    await waitFor(() => viewer.messages.some(m => m[0] === S_CHALLENGE));
    viewer.ws.send(seenProof);
    // A correct proof after a failed one is ignored too: one try each.
    const own = viewer.messages.find(m => m[0] === S_CHALLENGE)!.subarray(1);
    viewer.ws.send(await sealProof(keys, new Uint8Array(own)));
    const doc = new Y.Doc();
    doc.getText('t').insert(0, 'x');
    viewer.ws.send(await sealFrame(keys, KIND_UPDATE, Y.encodeStateAsUpdate(doc)));
    await waitFor(() => viewer.messages.some(m => m[0] === S_REJECT));
    expect(viewer.messages.find(m => m[0] === S_REJECT)![1]).toBe(7);
    expect(viewer.messages.some(m => m[0] === S_ACK)).toBe(false);
    expect(relay.store.rooms.get(roomId)!.room.head).toBe(0);

    // The editor's own connection writes fine.
    editor.ws.send(await sealFrame(keys, KIND_UPDATE, Y.encodeStateAsUpdate(doc)));
    await waitFor(() => editor.messages.some(m => m[0] === S_ACK));
    editor.ws.close();
    viewer.ws.close();
  });

  it('delivers edits made offline once an editor reconnects (#101)', async () => {
    const cap = await generateEditCapability();
    // Edits saved while offline, as projectSession restores them.
    const offline = new Y.Doc();
    offline.getText('t').insert(0, 'written on the train');
    const a = join(cap, { restored: { pending: [Y.encodeStateAsUpdate(offline)] } });
    await waitFor(() => a.client.pendingCount() === 0);
    expect(a.warnings).toEqual([]);
    const b = join(viewOf(cap));
    await waitFor(() => b.text.toString() === 'written on the train');
  });

  it('an editor proves before sending any update, even if it types before the challenge (#101)', async () => {
    // A stand-in relay that is slow to send its challenge.
    const stub = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise(r => stub.once('listening', r));
    const kinds: number[] = [];
    stub.on('connection', (sock) => {
      sock.on('message', (d: Buffer) => kinds.push(d[1]));
      setTimeout(() => sock.send(Buffer.concat([Buffer.from([S_CHALLENGE]), Buffer.alloc(32, 7)])), 200);
    });
    relayUrl = `ws://127.0.0.1:${(stub.address() as { port: number }).port}`;
    try {
      const a = join(await generateEditCapability());
      await waitFor(() => a.client.getStatus() === 'connected');
      a.text.insert(0, 'typed at once');
      await waitFor(() => kinds.includes(KIND_UPDATE));
      expect(kinds).toEqual([KIND_PROOF, KIND_UPDATE]);
    } finally {
      for (const c of live.splice(0)) c.destroy();
      await new Promise(r => stub.close(r));
    }
  });

  it('rejects an old snapshot replayed after the room has moved past it', async () => {
    const cap = await generateEditCapability();
    const keys = await keysFor(cap);
    const raw = await rawSocket(cap);
    const doc = new Y.Doc();
    for (let i = 0; i < 4; i++) {
      doc.getText('t').insert(0, String(i));
      raw.ws.send(await sealFrame(keys, KIND_UPDATE, Y.encodeStateAsUpdate(doc)));
    }
    await waitFor(() => raw.messages.filter(m => m[0] === S_ACK).length === 4);

    const snapAt2 = await sealFrame(keys, KIND_SNAPSHOT, Y.encodeStateAsUpdate(doc), 2);
    const snapAt4 = await sealFrame(keys, KIND_SNAPSHOT, Y.encodeStateAsUpdate(doc), 4);
    raw.ws.send(snapAt4);
    await waitFor(() => raw.messages.filter(m => m[0] === S_ACK).length === 5);
    // An attacker who saw the upTo=2 snapshot on the wire replays it.
    raw.ws.send(snapAt2);
    await waitFor(() => raw.messages.some(m => m[0] === S_REJECT));
    expect(raw.messages.find(m => m[0] === S_REJECT)![1]).toBe(5); // stale snapshot
    raw.ws.close();
  });
});
