/**
 * A member room as one client sees it (#107): its own keys, the newest
 * member list it has verified, the content keys of every epoch it may
 * read, and who may send what.
 *
 * SecureSyncClient asks this for the auth answer, the keys to seal with,
 * and whether to accept each frame it receives. The owner's list
 * operations (invite, accept, remove) live here too, so the client that
 * holds the owner key is the only one that can produce a list.
 */
import { concat, fromBase64Url, toBase64Url, utf8 } from './bytes';
import {
  buildLink, importSigningKey, memberRoomIdFor, type MemberCapability, type OwnerCapability,
} from './capability';
import {
  KIND_AWARENESS, sealAuth, sealBind, type MemberFrameResolver, type MemberSealKeys,
} from './frames';
import {
  MemberDirectory, acceptBindings, addInvite, importEpochKeys, initialList, inviteSecretOf, inviteSigningKey,
  inviteIdOf, myEpochKeys, openList, removeFromList, verifyBinding,
  type AccessRole, type Binding, type DirectoryEntry, type ListInvite, type MemberList, type Role,
} from './membership';
import { safePeerName } from './peerIdentity';

export interface MembershipView {
  selfId: string;
  ownerId: string;
  /** This device's role, or null until the relay has admitted it. */
  role: AccessRole | null;
  version: number;
  epoch: number;
  /** The owner, members, and people who took an invite the owner has not
   * moved into the list yet (`pending`). */
  people: DirectoryEntry[];
  /** Invites nobody has taken yet. */
  invites: ListInvite[];
}

// y-protocols' awareness update: varUint(n), then n × (varUint clientID,
// varUint clock, varString JSON). Decoded here rather than through lib0,
// which is not a direct dependency.
function readVarUint(bytes: Uint8Array, at: { i: number }): number {
  let n = 0;
  let mult = 1;
  for (;;) {
    if (at.i >= bytes.length) throw new Error('truncated');
    const b = bytes[at.i++];
    n += (b & 0x7f) * mult;
    if (b < 0x80) return n;
    mult *= 128;
    if (mult > 2 ** 53) throw new Error('varint too long');
  }
}

function writeVarUint(out: number[], n: number) {
  while (n > 0x7f) {
    out.push(0x80 | (n % 128));
    n = Math.floor(n / 128);
  }
  out.push(n);
}

interface AwarenessEntry { clientId: number; clock: number; state: string }

function decodeAwareness(update: Uint8Array): AwarenessEntry[] {
  const at = { i: 0 };
  const count = readVarUint(update, at);
  const entries: AwarenessEntry[] = [];
  for (let k = 0; k < count; k++) {
    const clientId = readVarUint(update, at);
    const clock = readVarUint(update, at);
    const len = readVarUint(update, at);
    if (at.i + len > update.length) throw new Error('truncated');
    entries.push({ clientId, clock, state: new TextDecoder().decode(update.subarray(at.i, at.i + len)) });
    at.i += len;
  }
  return entries;
}

function encodeAwareness(entries: AwarenessEntry[]): Uint8Array {
  const out: number[] = [];
  writeVarUint(out, entries.length);
  const parts: Uint8Array[] = [];
  for (const e of entries) {
    writeVarUint(out, e.clientId);
    writeVarUint(out, e.clock);
    const s = utf8(e.state);
    writeVarUint(out, s.length);
    parts.push(new Uint8Array(out.splice(0)), s);
  }
  parts.push(new Uint8Array(out));
  return concat(...parts);
}

export class MemberAccess {
  list: MemberList | null = null;
  listFrame: Uint8Array | null = null;
  bindings: Binding[] = [];
  directory: MemberDirectory | null = null;
  role: AccessRole | null = null;
  /** The relay handed us an older list than one we have already seen. */
  relayBehind = false;

  private epochKeys: CryptoKey[] = [];
  /** Awareness client id → the member key that first spoke for it. */
  private clientSigners = new Map<number, string>();

  private constructor(
    readonly cap: OwnerCapability | MemberCapability,
    readonly roomId: string,
    readonly ownerId: string,
    readonly selfId: string,
    private readonly selfIdBytes: Uint8Array,
    private readonly signingKey: CryptoKey,
  ) {}

  static async create(cap: OwnerCapability | MemberCapability, restoredListFrame?: Uint8Array): Promise<MemberAccess> {
    const roomId = await memberRoomIdFor(cap.publicKey);
    const selfIdBytes = cap.kind === 'owner' ? cap.publicKey : cap.memberId;
    const signingKey = await importSigningKey(cap.kind === 'owner' ? cap.seed : cap.memberSeed);
    const access = new MemberAccess(cap, roomId, toBase64Url(cap.publicKey), toBase64Url(selfIdBytes), selfIdBytes, signingKey);
    if (restoredListFrame) {
      try {
        await access.adopt(restoredListFrame, await openList(restoredListFrame, roomId, cap.publicKey), []);
      } catch {
        // A saved list that no longer verifies is ignored; the relay's counts.
      }
    }
    return access;
  }

  get isOwner(): boolean {
    return this.cap.kind === 'owner';
  }

  /** Keys for this epoch are in hand, so frames can be sealed and read. */
  get ready(): boolean {
    return !!this.list && this.epochKeys.length === this.list.epoch + 1;
  }

  /** Whether a local edit should be kept for sending. Unknown counts as
   * yes, so an editor's first keystrokes are not lost before admission. */
  get mayQueueEdits(): boolean {
    return this.role !== 'viewer';
  }

  get canWrite(): boolean {
    return this.role === 'owner' || this.role === 'editor';
  }

  /** The answer to the relay's challenge. A member still listed as an
   * invite brings the invite's statement that it took it. */
  async authFrame(nonce: Uint8Array): Promise<Uint8Array> {
    let bind: Uint8Array | undefined;
    if (this.cap.kind === 'member' && !this.list?.members.some(m => m.id === this.selfId)) {
      const cap = this.cap;
      const inviteId = await inviteIdOf(cap.inviteSecret);
      bind = await sealBind(this.roomId, cap.memberId, cap.xPublic, inviteId, await inviteSigningKey(cap.inviteSecret));
    }
    return sealAuth(this.roomId, nonce, this.selfIdBytes, this.signingKey, bind);
  }

  private async adopt(frame: Uint8Array, list: MemberList, bindings: Binding[]) {
    const verified: Binding[] = [];
    for (const b of bindings) if (await verifyBinding(this.roomId, list, b)) verified.push(b);
    const directory = new MemberDirectory(list, this.ownerId, verified);
    const role = directory.entry(this.selfId)?.role ?? null;
    let epochKeys: CryptoKey[] = [];
    if (role) {
      try {
        epochKeys = await importEpochKeys(await myEpochKeys(list, this.cap));
      } catch {
        epochKeys = [];
      }
    }
    this.list = list;
    this.listFrame = frame;
    this.bindings = verified;
    this.directory = directory;
    this.role = role;
    this.epochKeys = epochKeys;
  }

  /**
   * Takes the relay's S_MEMBERS. Returns true when what this client knows
   * changed. A list that fails the owner's signature, or is older than one
   * already seen, is not adopted: the relay cannot roll the list back on
   * the peers either.
   */
  async apply(message: { list: string | null; bindings: Binding[] }): Promise<boolean> {
    const bindings = Array.isArray(message.bindings) ? message.bindings : [];
    this.relayBehind = false;
    if (!message.list) {
      this.relayBehind = !!this.list;
      if (this.list && this.listFrame) await this.adopt(this.listFrame, this.list, bindings);
      return false;
    }
    const frame = fromBase64Url(message.list);
    const list = await openList(frame, this.roomId, this.cap.publicKey);
    if (this.list && list.version < this.list.version) {
      this.relayBehind = true;
      return false;
    }
    await this.adopt(frame, list, bindings);
    return true;
  }

  sealKeys(): MemberSealKeys {
    if (!this.list || !this.ready) throw new Error('no content key yet');
    return {
      roomId: this.roomId, epoch: this.list.epoch, contentKey: this.epochKeys[this.list.epoch],
      signerId: this.selfIdBytes, signingKey: this.signingKey,
    };
  }

  readonly resolver: MemberFrameResolver = async (signer, kind, epoch) => {
    const dir = this.directory;
    const contentKey = this.epochKeys[epoch];
    if (!dir || !contentKey) return null;
    const id = toBase64Url(signer);
    if (kind === KIND_AWARENESS ? !dir.mayShowPresence(id) : !dir.mayWrite(id, epoch)) return null;
    return { verifyKey: await dir.verifyKey(id), contentKey };
  };

  /** The name peers see for a member: the label the owner gave them in
   * the signed list. A self-chosen name appears only where the owner gave
   * none, and is marked as such. */
  displayName(memberId: string, selfName: unknown): string {
    const e = this.directory?.entry(memberId);
    if (!e) return 'Unknown';
    if (e.role === 'owner') return `${(e.label || 'Owner').slice(0, 30)} (owner)`;
    if (e.label) return e.label.slice(0, 40);
    return `${safePeerName(selfName).slice(0, 24)} (self-named)`;
  }

  /**
   * Presence from `signerId`, made safe to apply: only entries for awareness
   * clients that this member speaks for (the first member to use a client
   * id owns it), with the name replaced by the owner's label. Returns null
   * when nothing is left.
   */
  filterAwareness(signerId: Uint8Array, update: Uint8Array): Uint8Array | null {
    const signer = toBase64Url(signerId);
    let entries: AwarenessEntry[];
    try {
      entries = decodeAwareness(update);
    } catch {
      return null;
    }
    const kept: AwarenessEntry[] = [];
    for (const e of entries) {
      const owner = this.clientSigners.get(e.clientId);
      if (owner && owner !== signer) continue;
      this.clientSigners.set(e.clientId, signer);
      let state: unknown;
      try {
        state = JSON.parse(e.state);
      } catch {
        continue;
      }
      if (state && typeof state === 'object') {
        const s = state as Record<string, unknown>;
        const user = (s.user && typeof s.user === 'object' ? s.user : {}) as Record<string, unknown>;
        s.user = { ...user, name: this.displayName(signer, user.name), memberId: signer };
      }
      kept.push({ ...e, state: JSON.stringify(state) });
    }
    return kept.length ? encodeAwareness(kept) : null;
  }

  view(): MembershipView {
    const taken = new Set(this.bindings.map(b => b.invite));
    return {
      selfId: this.selfId,
      ownerId: this.ownerId,
      role: this.role,
      version: this.list?.version ?? 0,
      epoch: this.list?.epoch ?? 0,
      people: this.directory?.entries() ?? [],
      invites: (this.list?.invites ?? []).filter(i => !taken.has(i.id)),
    };
  }

  // ── Owner operations. Each returns a signed list frame to publish. ─────

  private owner(): OwnerCapability {
    if (this.cap.kind !== 'owner') throw new Error('Only the owner can change who has access.');
    return this.cap;
  }

  async createInitialList(ownerLabel: string): Promise<Uint8Array> {
    return (await initialList(this.owner(), this.roomId, ownerLabel)).frame;
  }

  private current(): MemberList {
    if (!this.list) throw new Error('The member list has not loaded yet.');
    return this.list;
  }

  async invite(opts: { role: Role; label: string; expires: number }) {
    const r = await addInvite(this.owner(), this.current(), opts);
    return { frame: r.frame, inviteId: r.inviteId };
  }

  async acceptPending(): Promise<Uint8Array | null> {
    if (!this.bindings.length) return null;
    return (await acceptBindings(this.owner(), this.current(), this.bindings))?.frame ?? null;
  }

  async remove(entryId: string): Promise<Uint8Array> {
    // Someone who took an invite the owner has not moved into the list yet
    // is removed by removing that invite.
    const viaInvite = this.bindings.find(b => b.member === entryId)?.invite;
    return (await removeFromList(this.owner(), this.current(), viaInvite ?? entryId, this.bindings)).frame;
  }

  /** The link for one of the owner's open invites. */
  async inviteLink(appBase: string, relayUrl: string, inviteId: string): Promise<string> {
    const inv = this.current().invites.find(i => i.id === inviteId);
    if (!inv) throw new Error('No such invite.');
    const secret = await inviteSecretOf(this.owner(), inv);
    return buildLink(appBase, { kind: 'invite', publicKey: this.cap.publicKey, inviteSecret: secret }, relayUrl);
  }
}
