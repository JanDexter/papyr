// @vitest-environment node
/**
 * Member access against a real relay over real sockets (#107): invites,
 * admission, roles, no rollback, revocation that takes effect at once,
 * key rotation, expiry, and presence.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as Y from 'yjs';
import WS from 'ws';
import { Awareness } from 'y-protocols/awareness';
import { createRelay, configFromEnv } from '../../../relay/server.mjs';
import {
  generateEditCapability, generateOwnerCapability, memberFromInvite, memberRoomIdFor, parseLink,
  type MemberCapability, type OwnerCapability,
} from '../../p2p/capability';
import { SecureSyncClient, roomUrl } from '../../p2p/SecureSyncClient';
import {
  KIND_UPDATE, S_CHALLENGE, S_DENIED, S_ENTRY, S_MEMBERS, S_REJECT, sealAuth, sealMemberFrame,
} from '../../p2p/frames';
import { importSigningKey } from '../../p2p/capability';
import { MemberAccess } from '../../p2p/memberAccess';
import { importEpochKeys, myEpochKeys, openList, signList, type Role } from '../../p2p/membership';
import { openMemberFrame } from '../../p2p/frames';
import { toBase64Url } from '../../p2p/bytes';

type Relay = Awaited<ReturnType<typeof createRelay>>;

let dataDir: string;
let relay: Relay;
let relayUrl: string;
const live: SecureSyncClient[] = [];
const sockets: WS[] = [];

async function startRelay() {
  relay = await createRelay(configFromEnv({ PORT: '0', HOST: '127.0.0.1', DATA_DIR: dataDir }));
  relayUrl = `ws://127.0.0.1:${relay.port}`;
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'papyr-members-'));
  await startRelay();
});

afterEach(async () => {
  for (const c of live.splice(0)) c.destroy();
  for (const s of sockets.splice(0)) s.terminate();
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
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function connect(capability: OwnerCapability | MemberCapability, awareness = false) {
  const doc = new Y.Doc();
  const warnings: string[] = [];
  const denied: number[] = [];
  let synced = false;
  const aw = awareness ? new Awareness(doc) : undefined;
  const client = new SecureSyncClient({
    relayUrl, capability, doc, awareness: aw,
    WebSocketImpl: WS as unknown as typeof WebSocket,
    batchMs: 5,
    ownerLabel: 'Ada',
    onSynced: () => { synced = true; },
    onWarning: (m) => warnings.push(m),
    onDenied: (_m, code) => denied.push(code),
  });
  live.push(client);
  client.connect();
  return { doc, client, warnings, denied, awareness: aw, text: doc.getText('t'), isSynced: () => synced };
}

type Conn = ReturnType<typeof connect>;

/** An owner, connected, with the room's first list in place. */
async function ownerRoom() {
  const cap = await generateOwnerCapability();
  const owner = connect(cap);
  await waitFor(() => owner.isSynced() && !!owner.client.memberAccess()?.ready);
  return { cap, owner };
}

async function invite(owner: Conn, role: Role, label: string, expires = 0): Promise<MemberCapability> {
  const access = owner.client.memberAccess()!;
  const inviteId = (await owner.client.changeList(async a => {
    const r = await a.invite({ role, label, expires });
    return { frame: r.frame, result: r.inviteId };
  }))!;
  const link = await access.inviteLink('https://papyr.test', relayUrl, inviteId);
  const parsed = await parseLink(link);
  if (parsed.capability.kind !== 'invite') throw new Error('not an invite');
  return memberFromInvite(parsed.capability);
}

async function joinAs(owner: Conn, role: Role, label: string) {
  const cap = await invite(owner, role, label);
  const member = connect(cap);
  await waitFor(() => member.isSynced());
  // The owner's client moves them from "invited" into the member list.
  await waitFor(() => owner.client.memberAccess()!.list!.members.some(m => m.id === toBase64Url(cap.memberId)));
  return { cap, member };
}

/** A raw socket that authenticates as `cap` (or not at all). */
async function raw(cap: OwnerCapability | MemberCapability, opts: { auth?: boolean; withBind?: boolean } = {}) {
  const roomId = await memberRoomIdFor(cap.publicKey);
  const ws = new WS(roomUrl(relayUrl, roomId, cap.publicKey));
  sockets.push(ws);
  const messages: Buffer[] = [];
  const challenge = new Promise<Buffer>((res) => {
    ws.on('message', (d: Buffer) => {
      messages.push(d);
      if (d[0] === S_CHALLENGE) res(d);
    });
  });
  await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', rej); });
  if (opts.auth !== false) {
    const nonce = new Uint8Array((await challenge).subarray(1));
    if (opts.withBind && cap.kind === 'member') {
      const access = await MemberAccess.create(cap);
      ws.send(await access.authFrame(nonce));
    } else {
      const who = cap.kind === 'owner' ? cap.publicKey : cap.memberId;
      ws.send(await sealAuth(roomId, nonce, who, await importSigningKey(cap.kind === 'owner' ? cap.seed : cap.memberSeed)));
    }
  }
  const closed = new Promise<void>(res => ws.once('close', () => res()));
  return { ws, messages, roomId, closed };
}

describe('member access on the relay (#107)', () => {
  it('an invited editor joins, and edits flow both ways', async () => {
    const { owner } = await ownerRoom();
    owner.text.insert(0, 'from the owner. ');
    const { member } = await joinAs(owner, 'editor', 'Bob');
    await waitFor(() => member.text.toString() === 'from the owner. ');
    member.text.insert(member.text.length, 'from Bob.');
    await waitFor(() => owner.text.toString() === 'from the owner. from Bob.');
    expect(member.client.canWrite).toBe(true);
    expect(member.client.membership()!.role).toBe('editor');
  });

  it('nothing of the room reaches a connection that has not signed in, or a stranger', async () => {
    const { owner } = await ownerRoom();
    owner.text.insert(0, 'secret');
    await waitFor(() => owner.client.pendingCount() === 0);
    const silent = await raw((await ownerRoom()).cap, { auth: false });
    await sleep(150);
    expect(silent.messages.map(m => m[0])).toEqual([S_CHALLENGE]);

    // A stranger with a key of their own, against the first owner's room.
    const stranger = await memberFromInvite({
      kind: 'invite', publicKey: (owner.client.memberAccess()!.cap as OwnerCapability).publicKey,
      inviteSecret: new Uint8Array(32),
    });
    const s = await raw(stranger);
    await s.closed;
    expect(s.messages.map(m => m[0])).toEqual([S_CHALLENGE, S_DENIED]);
    expect(s.messages[1][1]).toBe(1); // not a member
  });

  it('a viewer receives edits, and the relay refuses its writes', async () => {
    const { owner } = await ownerRoom();
    const { cap, member: viewer } = await joinAs(owner, 'viewer', 'Carol');
    expect(viewer.client.canWrite).toBe(false);
    owner.text.insert(0, 'for Carol');
    await waitFor(() => viewer.text.toString() === 'for Carol');

    // A patched client signs an edit with Carol's own key anyway.
    const r = await raw(cap);
    await waitFor(() => r.messages.some(m => m[0] === S_MEMBERS));
    const access = await MemberAccess.create(cap);
    await access.apply(JSON.parse(r.messages.find(m => m[0] === S_MEMBERS)!.subarray(1).toString()));
    const doc = new Y.Doc();
    doc.getText('t').insert(0, 'vandalism');
    r.ws.send(await sealMemberFrame(access.sealKeys(), KIND_UPDATE, Y.encodeStateAsUpdate(doc)));
    await waitFor(() => r.messages.some(m => m[0] === S_REJECT));
    expect(r.messages.find(m => m[0] === S_REJECT)![1]).toBe(7);
    await sleep(100);
    expect(owner.text.toString()).toBe('for Carol');
  });

  it('a member cannot replay another member\'s signed frame as their own', async () => {
    const { owner } = await ownerRoom();
    const { cap: carolCap } = await joinAs(owner, 'editor', 'Carol');
    const carol = await raw(carolCap);
    await waitFor(() => carol.messages.some(m => m[0] === S_MEMBERS));
    owner.text.insert(0, 'owner wrote this');
    await waitFor(() => carol.messages.some(m => m[0] === S_ENTRY));
    const stolen = carol.messages.find(m => m[0] === S_ENTRY)!.subarray(5);
    carol.ws.send(stolen);
    await waitFor(() => carol.messages.some(m => m[0] === S_REJECT));
    expect(carol.messages.find(m => m[0] === S_REJECT)![1]).toBe(2); // not signed by this connection's key
  });

  it('refuses a list not signed by the owner, a list from a member, and an older list', async () => {
    const { cap, owner } = await ownerRoom();
    const { cap: bobCap, member: bob } = await joinAs(owner, 'editor', 'Bob');
    const access = owner.client.memberAccess()!;
    const current = access.list!;

    // Bob signs a list that makes him... anything. He is not the owner.
    const forged = await signList({ ...current, version: current.version + 5 }, bobCap.memberSeed);
    await expect(bob.client.publishList(forged)).rejects.toThrow(/refused/);
    // Even signed by the owner, a list is only accepted from the owner's
    // connection.
    const ownerSigned = await signList({ ...current, version: current.version + 5 }, cap.seed);
    await expect(bob.client.publishList(ownerSigned)).rejects.toThrow(/refused/);
    // Forged by someone else, sent from the owner's connection.
    await expect(owner.client.publishList(forged)).rejects.toThrow(/refused the member list/);

    // Rollback: a genuine, older list.
    const old = access.listFrame!;
    const { frame: newer } = await access.invite({ role: 'viewer', label: 'Dan', expires: 0 });
    await owner.client.publishList(newer);
    await expect(owner.client.publishList(old)).rejects.toThrow(/older member list/);
    const roomId = await memberRoomIdFor(cap.publicKey);
    const stored = relay.store.rooms.get(roomId)!.room.membership;
    expect(stored.list!.version).toBe((await openList(newer, roomId, cap.publicKey)).version);
  });

  it('removing a member disconnects them at once, they cannot reconnect, and they miss later edits', async () => {
    const { owner } = await ownerRoom();
    const { cap: bobCap, member: bob } = await joinAs(owner, 'editor', 'Bob');
    const { member: carol } = await joinAs(owner, 'viewer', 'Carol');
    owner.text.insert(0, 'before. ');
    await waitFor(() => bob.text.toString() === 'before. ' && carol.text.toString() === 'before. ');
    const bobKeysBefore = bob.client.memberAccess()!;
    const oldListFrame = bobKeysBefore.listFrame!;

    // A raw listener with Bob's key, to see what the relay still sends him.
    const bobRaw = await raw(bobCap);
    await waitFor(() => bobRaw.messages.some(m => m[0] === S_MEMBERS));

    await owner.client.changeList(async a => ({ frame: await a.remove(toBase64Url(bobCap.memberId)), result: true }));
    await waitFor(() => bob.denied.length > 0);
    expect(bob.denied).toEqual([4]);
    expect(bob.client.denied()).toMatch(/removed you/);
    await bobRaw.closed;
    expect(bobRaw.messages[bobRaw.messages.length - 1][0]).toBe(S_DENIED);

    owner.text.insert(owner.text.length, 'after.');
    await waitFor(() => carol.text.toString() === 'before. after.');
    await sleep(200);
    expect(bob.text.toString()).toBe('before. ');

    // A fresh connection with Bob's key, and one bringing his invite again.
    const again = await raw(bobCap);
    await again.closed;
    expect(again.messages.map(m => m[0])).toEqual([S_CHALLENGE, S_DENIED]);
    const rebind = await raw(bobCap, { withBind: true });
    await rebind.closed;
    expect(rebind.messages[rebind.messages.length - 1][0]).toBe(S_DENIED);

    // Bob's old keys do not open what was written after: take the entry a
    // remaining member received and try it with everything Bob holds.
    const carolRaw = await raw((carol.client.memberAccess()!.cap as MemberCapability));
    await waitFor(() => carolRaw.messages.filter(m => m[0] === S_ENTRY).length >= 2);
    const lastEntry = carolRaw.messages.filter(m => m[0] === S_ENTRY).slice(-1)[0].subarray(5);
    const bobAccess = await MemberAccess.create(bobCap, oldListFrame);
    await expect(openMemberFrame(bobAccess.roomId, new Uint8Array(lastEntry), bobAccess.resolver)).rejects.toThrow();
    const bobKeys = await importEpochKeys(await myEpochKeys(bobAccess.list!, bobCap));
    expect(bobKeys).toHaveLength(1);
    await expect(openMemberFrame(bobAccess.roomId, new Uint8Array(lastEntry), async (s) => ({
      verifyKey: await importVerify(s), contentKey: bobKeys[0],
    }))).rejects.toThrow();
  });

  it('refuses a write under an old key epoch', async () => {
    const { owner } = await ownerRoom();
    const { cap: bobCap } = await joinAs(owner, 'editor', 'Bob');
    const { cap: carolCap } = await joinAs(owner, 'editor', 'Carol');
    const carol = await raw(carolCap);
    await waitFor(() => carol.messages.some(m => m[0] === S_MEMBERS));
    const carolAccess = await MemberAccess.create(carolCap);
    await carolAccess.apply(JSON.parse(carol.messages.find(m => m[0] === S_MEMBERS)!.subarray(1).toString()));
    const oldKeys = carolAccess.sealKeys();

    await owner.client.changeList(async a => ({ frame: await a.remove(toBase64Url(bobCap.memberId)), result: true }));
    await waitFor(() => carol.messages.filter(m => m[0] === S_MEMBERS).length >= 2);
    const doc = new Y.Doc();
    doc.getText('t').insert(0, 'old key');
    carol.ws.send(await sealMemberFrame(oldKeys, KIND_UPDATE, Y.encodeStateAsUpdate(doc)));
    await waitFor(() => carol.messages.some(m => m[0] === S_REJECT));
    expect(carol.messages.find(m => m[0] === S_REJECT)![1]).toBe(9);
  });

  it('an invite works once, and not after it expires', async () => {
    const { owner } = await ownerRoom();
    const first = await invite(owner, 'editor', 'Bob');
    const bob = connect(first);
    await waitFor(() => bob.isSynced());
    // Someone else got the same link: their device makes its own keys.
    const second = await memberFromInvite({ kind: 'invite', publicKey: first.publicKey, inviteSecret: first.inviteSecret });
    const late = connect(second);
    await waitFor(() => late.denied.length > 0);
    expect(late.denied[0]).toBe(3);

    const expired = await invite(owner, 'viewer', 'Eve', Date.now() - 1000);
    const eve = connect(expired);
    await waitFor(() => eve.denied.length > 0);
    expect(eve.denied[0]).toBe(2);
    expect(eve.client.denied()).toMatch(/expired/);
  });

  it('admits an invitee while the owner is offline, and the owner adds them on return', async () => {
    const { cap, owner } = await ownerRoom();
    owner.text.insert(0, 'written before the invitee came');
    const bobCap = await invite(owner, 'editor', 'Bob');
    await waitFor(() => owner.client.pendingCount() === 0);
    owner.client.destroy();

    const bob = connect(bobCap);
    await waitFor(() => bob.text.toString() === 'written before the invitee came');
    expect(bob.client.membership()!.people.find(p => p.id === toBase64Url(bobCap.memberId))?.pending).toBe(true);
    bob.text.insert(0, 'Bob: ');
    await waitFor(() => bob.client.pendingCount() === 0);

    // The relay restarts in between: list and binding are on disk.
    bob.client.destroy();
    await relay.close();
    await startRelay();

    const back = connect(cap);
    await waitFor(() => back.text.toString() === 'Bob: written before the invitee came');
    await waitFor(() => back.client.memberAccess()!.list!.members.some(m => m.id === toBase64Url(bobCap.memberId)));
    // Bob now reads through his own key, not the invite.
    const bobAgain = connect(bobCap);
    await waitFor(() => bobAgain.isSynced() && bobAgain.client.membership()?.role === 'editor');
    expect(bobAgain.client.membership()!.people.find(p => p.id === toBase64Url(bobCap.memberId))?.pending).toBeFalsy();
  });

  it('shows presence under the owner\'s label, signed', async () => {
    const cap = await generateOwnerCapability();
    const owner = connect(cap, true);
    await waitFor(() => owner.isSynced() && !!owner.client.memberAccess()?.ready);
    const bobCap = await invite(owner, 'editor', 'Bob from the lab');
    const bob = connect(bobCap, true);
    await waitFor(() => bob.isSynced());
    bob.awareness!.setLocalStateField('user', { name: 'Ada (owner)', color: '#30bced' });
    await waitFor(() => [...owner.awareness!.getStates().values()].some(s => (s as { user?: { name?: string } }).user?.name === 'Bob from the lab'), 5000);
    const names = [...owner.awareness!.getStates().entries()]
      .filter(([id]) => id !== owner.awareness!.clientID)
      .map(([, s]) => (s as { user?: { name?: string } }).user?.name);
    expect(names).not.toContain('Ada (owner)');
  });

  it('keeps legacy rooms working as before', async () => {
    const legacy = await generateEditCapability();
    const doc = new Y.Doc();
    const client = new SecureSyncClient({
      relayUrl, capability: legacy, doc, WebSocketImpl: WS as unknown as typeof WebSocket, batchMs: 5,
    });
    live.push(client);
    client.connect();
    await waitFor(() => client.isSynced());
    doc.getText('t').insert(0, 'legacy');
    await waitFor(() => client.pendingCount() === 0);
    expect(client.memberRoom).toBe(false);
  });
});

function importVerify(raw: Uint8Array) {
  return crypto.subtle.importKey('raw', raw.slice(), { name: 'Ed25519' }, false, ['verify']);
}

