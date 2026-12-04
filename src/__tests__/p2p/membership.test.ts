// @vitest-environment node
/**
 * Member access (#107): the owner-signed member list, invites, key
 * rotation on removal, signed presence and padding, without a relay.
 */
import { describe, it, expect } from 'vitest';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import {
  generateOwnerCapability, importSigningKey, memberFromInvite, memberRoomIdFor, parseCapability, parseLink,
  formatCapability, roomIdFor, type MemberCapability, type OwnerCapability,
} from '../../p2p/capability';
import {
  KIND_AWARENESS, KIND_UPDATE, openMemberFrame, padPlaintext, paddedSize, sealBind, sealMemberFrame,
  unpadPlaintext, type MemberSealKeys,
} from '../../p2p/frames';
import {
  MemberDirectory, acceptBindings, addInvite, importEpochKeys, initialList, inviteIdOf, inviteSigningKey,
  myEpochKeys, openList, removeFromList, signList, type Binding, type MemberList,
} from '../../p2p/membership';
import { MemberAccess } from '../../p2p/memberAccess';
import { toBase64Url, utf8 } from '../../p2p/bytes';

async function room() {
  const owner = await generateOwnerCapability();
  const roomId = await memberRoomIdFor(owner.publicKey);
  const { list, frame } = await initialList(owner, roomId, 'Ada');
  return { owner, roomId, list, frame };
}

/** Owner invites, recipient takes the invite, owner accepts. */
async function addMember(owner: OwnerCapability, roomId: string, list: MemberList, role: 'editor' | 'viewer', label: string) {
  const inv = await addInvite(owner, list, { role, label, expires: 0 });
  const member = await memberFromInvite({ kind: 'invite', publicKey: owner.publicKey, inviteSecret: inv.inviteSecret });
  const binding = await bindingFor(roomId, member);
  const accepted = await acceptBindings(owner, inv.list, [binding]);
  return { member, list: accepted!.list, frame: accepted!.frame, invited: inv.list, binding };
}

async function bindingFor(roomId: string, member: MemberCapability): Promise<Binding> {
  const inviteId = await inviteIdOf(member.inviteSecret);
  const bind = await sealBind(roomId, member.memberId, member.xPublic, inviteId, await inviteSigningKey(member.inviteSecret));
  return {
    invite: toBase64Url(inviteId), member: toBase64Url(member.memberId),
    x: toBase64Url(member.xPublic), sig: toBase64Url(bind.subarray(64)),
  };
}

async function sealAs(roomId: string, list: MemberList, cap: OwnerCapability | MemberCapability, kind: number, text: string) {
  const keys = await importEpochKeys(await myEpochKeys(list, cap));
  const seal: MemberSealKeys = {
    roomId, epoch: list.epoch, contentKey: keys[list.epoch],
    signerId: cap.kind === 'owner' ? cap.publicKey : cap.memberId,
    signingKey: await importSigningKey(cap.kind === 'owner' ? cap.seed : cap.memberSeed),
  };
  return sealMemberFrame(seal, kind, utf8(text));
}

describe('padding (#107)', () => {
  it('pads to coarse buckets and round-trips', () => {
    expect(paddedSize(1)).toBe(256);
    expect(paddedSize(256)).toBe(256);
    expect(paddedSize(257)).toBe(512);
    expect(paddedSize(5000)).toBe(8192);
    expect(paddedSize(65536)).toBe(65536);
    expect(paddedSize(65537)).toBe(131072);
    expect(paddedSize(200_000)).toBe(4 * 65536); // multiples of 64 KiB, not 256 KiB
    for (const n of [0, 1, 100, 252, 253, 4000, 70_000]) {
      const data = crypto.getRandomValues(new Uint8Array(Math.min(n, 65536)));
      const padded = padPlaintext(data);
      expect(padded.length).toBe(paddedSize(data.length + 4));
      expect(Array.from(unpadPlaintext(padded))).toEqual(Array.from(data));
    }
  });

  it('refuses padding that has been tampered with', () => {
    const padded = padPlaintext(utf8('x'));
    padded[200] = 1;
    expect(() => unpadPlaintext(padded)).toThrow(/padding/);
    const long = padPlaintext(utf8('x'));
    long[3] = 255; // claims more bytes than there are
    expect(() => unpadPlaintext(long)).toThrow(/padding/);
  });

  it('a one-keystroke update and a 200-byte one look the same size on the wire', async () => {
    const { owner, roomId, list } = await room();
    const a = await sealAs(roomId, list, owner, KIND_UPDATE, 'a');
    const b = await sealAs(roomId, list, owner, KIND_UPDATE, 'b'.repeat(200));
    expect(a.length).toBe(b.length);
  });
});

describe('capabilities (#107)', () => {
  it('round-trips owner, invite and member keys, in rooms apart from legacy ones', async () => {
    const owner = await generateOwnerCapability();
    const back = await parseCapability(formatCapability(owner));
    expect(back.kind).toBe('owner');
    expect(await memberRoomIdFor(owner.publicKey)).not.toBe(await roomIdFor(owner.publicKey));

    const inviteSecret = crypto.getRandomValues(new Uint8Array(32));
    const member = await memberFromInvite({ kind: 'invite', publicKey: owner.publicKey, inviteSecret });
    const parsed = await parseCapability(formatCapability(member)) as MemberCapability;
    expect(parsed.kind).toBe('member');
    expect(toBase64Url(parsed.memberId)).toBe(toBase64Url(member.memberId));
    expect(toBase64Url(parsed.xPublic)).toBe(toBase64Url(member.xPublic));
  });

  it('a link carries an invite, never an owner or member key', async () => {
    const owner = await generateOwnerCapability();
    await expect(parseLink(`#c=${formatCapability(owner)}&r=wss%3A%2F%2Fr`)).rejects.toThrow(/not a share link/);
  });
});

describe('member list (#107)', () => {
  it('opens a list the owner signed', async () => {
    const { owner, roomId, frame } = await room();
    const list = await openList(frame, roomId, owner.publicKey);
    expect(list.version).toBe(1);
    expect(list.epoch).toBe(0);
    expect(list.ownerLabel).toBe('Ada');
  });

  it('refuses a list signed by anyone but the owner', async () => {
    const { owner, roomId, list } = await room();
    const intruder = await generateOwnerCapability();
    const forged = await signList({ ...list, version: 9 }, intruder.seed);
    await expect(openList(forged, roomId, owner.publicKey)).rejects.toThrow(/not signed by the owner/);
  });

  it('refuses a list that was altered after signing, or is for another room', async () => {
    const { owner, roomId, frame } = await room();
    const tampered = frame.slice();
    const at = new TextDecoder().decode(tampered).indexOf('"version":1');
    tampered[at + 10] = '7'.charCodeAt(0);
    await expect(openList(tampered, roomId, owner.publicKey)).rejects.toThrow();
    const other = await memberRoomIdFor((await generateOwnerCapability()).publicKey);
    await expect(openList(frame, other, owner.publicKey)).rejects.toThrow();
  });

  it('an invitee reads the keys through the invite, then through their own key once accepted', async () => {
    const { owner, roomId, list } = await room();
    const ownerKeys = await myEpochKeys(list, owner);
    const { member, list: accepted, invited } = await addMember(owner, roomId, list, 'editor', 'Bob');
    // Before the owner accepts: through the invite's wrapping.
    expect(toBase64Url((await myEpochKeys(invited, member))[0])).toBe(toBase64Url(ownerKeys[0]));
    // After: wrapped to Bob's own X25519 key; the invite entry is gone.
    expect(accepted.invites).toEqual([]);
    expect(accepted.members.map(m => [m.label, m.role])).toEqual([['Bob', 'editor']]);
    expect(accepted.keys.some(k => k.to === toBase64Url(member.memberId) && k.eph)).toBe(true);
    expect(toBase64Url((await myEpochKeys(accepted, member))[0])).toBe(toBase64Url(ownerKeys[0]));
  });

  it('ignores a binding the invite key did not sign', async () => {
    const { owner, roomId, list } = await room();
    const inv = await addInvite(owner, list, { role: 'editor', label: 'Bob', expires: 0 });
    const member = await memberFromInvite({ kind: 'invite', publicKey: owner.publicKey, inviteSecret: inv.inviteSecret });
    const binding = await bindingFor(roomId, member);
    const stranger = await memberFromInvite({ kind: 'invite', publicKey: owner.publicKey, inviteSecret: new Uint8Array(32) });
    // Someone swaps in their own key under Bob's invite signature.
    const swapped = { ...binding, member: toBase64Url(stranger.memberId) };
    expect(await acceptBindings(owner, inv.list, [swapped])).toBeNull();
  });

  it('removing a member starts a new epoch whose key the removed member cannot read', async () => {
    const { owner, roomId, list } = await room();
    const bob = await addMember(owner, roomId, list, 'editor', 'Bob');
    const carol = await addMember(owner, roomId, bob.list, 'viewer', 'Carol');
    const removed = await removeFromList(owner, carol.list, toBase64Url(bob.member.memberId));
    expect(removed.list.epoch).toBe(1);
    expect(removed.list.members.map(m => m.label)).toEqual(['Carol']);
    // Bob has nothing in the new list.
    await expect(myEpochKeys(removed.list, bob.member)).rejects.toThrow();
    // Carol has both keys; the old one is unchanged.
    const carolKeys = await myEpochKeys(removed.list, carol.member);
    expect(carolKeys).toHaveLength(2);
    expect(toBase64Url(carolKeys[0])).toBe(toBase64Url((await myEpochKeys(carol.list, carol.member))[0]));

    // A frame the owner writes after the removal: Bob, with every key he
    // ever had, cannot open it.
    const after = await sealAs(roomId, removed.list, owner, KIND_UPDATE, 'written after Bob left');
    const bobKeys = await importEpochKeys(await myEpochKeys(carol.list, bob.member));
    const dir = new MemberDirectory(removed.list, toBase64Url(owner.publicKey), []);
    await expect(openMemberFrame(roomId, after, async (signer, _kind, epoch) => (
      bobKeys[epoch] ? { verifyKey: await dir.verifyKey(toBase64Url(signer)), contentKey: bobKeys[epoch] } : null
    ))).rejects.toThrow();
    // ...nor by forcing his old key onto it.
    await expect(openMemberFrame(roomId, after, async (signer) => (
      { verifyKey: await dir.verifyKey(toBase64Url(signer)), contentKey: bobKeys[0] }
    ))).rejects.toThrow();
    // Carol can.
    const access = await MemberAccess.create(carol.member, removed.frame);
    const opened = await openMemberFrame(roomId, after, access.resolver);
    expect(new TextDecoder().decode(opened.plaintext)).toBe('written after Bob left');
  });

  it('keeps a removed editor\'s earlier edits valid, and refuses their later ones', async () => {
    const { owner, roomId, list } = await room();
    const bob = await addMember(owner, roomId, list, 'editor', 'Bob');
    const before = await sealAs(roomId, bob.list, bob.member, KIND_UPDATE, 'Bob, before');
    const removed = await removeFromList(owner, bob.list, toBase64Url(bob.member.memberId));
    const owners = await MemberAccess.create(owner, removed.frame);
    const opened = await openMemberFrame(roomId, before, owners.resolver);
    expect(new TextDecoder().decode(opened.plaintext)).toBe('Bob, before');
    expect(owners.directory!.mayWrite(toBase64Url(bob.member.memberId), 0)).toBe(true);
    expect(owners.directory!.mayWrite(toBase64Url(bob.member.memberId), 1)).toBe(false);
  });

  it('a viewer\'s signed frames are not accepted as edits', async () => {
    const { owner, roomId, list } = await room();
    const carol = await addMember(owner, roomId, list, 'viewer', 'Carol');
    const frame = await sealAs(roomId, carol.list, carol.member, KIND_UPDATE, 'viewer edit');
    const owners = await MemberAccess.create(owner, carol.frame);
    await expect(openMemberFrame(roomId, frame, owners.resolver)).rejects.toThrow(/not allowed/);
    // Their presence is fine.
    const presence = await sealAs(roomId, carol.list, carol.member, KIND_AWARENESS, 'cursor');
    expect((await openMemberFrame(roomId, presence, owners.resolver)).kind).toBe(KIND_AWARENESS);
  });
});

describe('signed presence (#107)', () => {
  function awarenessUpdate(name: string, clientID?: number) {
    const doc = new Y.Doc();
    if (clientID !== undefined) doc.clientID = clientID;
    const a = new Awareness(doc);
    a.setLocalStateField('user', { name, color: '#30bced' });
    return { update: encodeAwarenessUpdate(a, [a.clientID]), id: a.clientID };
  }

  it('drops presence from a key that is not in the list', async () => {
    const { owner, roomId, frame } = await room();
    const access = await MemberAccess.create(owner, frame);
    const stranger = await memberFromInvite({ kind: 'invite', publicKey: owner.publicKey, inviteSecret: new Uint8Array(32) });
    // The stranger knows the content key (say, from a leaked invite link)
    // but signs with a key the owner never listed.
    const keys = await importEpochKeys(await myEpochKeys((await openList(frame, roomId, owner.publicKey)), owner));
    const forged = await sealMemberFrame({
      roomId, epoch: 0, contentKey: keys[0], signerId: stranger.memberId, signingKey: await importSigningKey(stranger.memberSeed),
    }, KIND_AWARENESS, awarenessUpdate('Owner').update);
    await expect(openMemberFrame(roomId, forged, access.resolver)).rejects.toThrow(/not allowed/);
  });

  it('shows the owner\'s label, not the name a member picked, and keeps client ids to their member', async () => {
    const { owner, roomId, list } = await room();
    const bob = await addMember(owner, roomId, list, 'editor', 'Bob from the lab');
    const carol = await addMember(owner, roomId, bob.list, 'viewer', 'Carol');
    const access = await MemberAccess.create(owner, carol.frame);
    const bobUpdate = awarenessUpdate('Ada (owner)', 4242);
    const out = access.filterAwareness(bob.member.memberId, bobUpdate.update)!;
    const decoded = new TextDecoder().decode(out);
    expect(decoded).toContain('Bob from the lab');
    expect(decoded).not.toContain('Ada (owner)');
    // Carol tries to speak for Bob's cursor.
    expect(access.filterAwareness(carol.member.memberId, awarenessUpdate('Bob', 4242).update)).toBeNull();
  });
});
