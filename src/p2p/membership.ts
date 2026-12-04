/**
 * The member list of a member-access room (#107).
 *
 * The owner's key (the room key) signs a list of who may connect and what
 * each may do. The relay keeps the newest version and enforces it; every
 * peer checks the signature and enforces it too:
 *
 *   {
 *     v: 2, room, version,          // version only ever goes up
 *     epoch,                        // current content-key epoch
 *     ownerLabel,
 *     members: [{ id, x, role, label }],     // Ed25519 id, X25519 key
 *     invites: [{ id, role, label, expires, n }],
 *     former:  [{ id, until }],              // removed editors
 *     keys:    [{ to, eph?, iv, ct }],       // content keys, wrapped
 *   }
 *
 * Content keys: there is one AES-256-GCM key per epoch. Every `keys` entry
 * holds all of them, 0..epoch, wrapped for one recipient: the owner (a key
 * derived from the owner's seed), each member (X25519 with a fresh
 * ephemeral key, then HKDF), and each open invite (a key derived from the
 * invite secret). Removing anyone starts a new epoch with a new key that is
 * wrapped only for those who remain, so they cannot read what is written
 * after. They keep what they already had: every key up to the old epoch,
 * and therefore everything written before.
 *
 * The keys are inside the signed list on purpose. A relay could otherwise
 * hand a member a content key of its own choosing, wrapped to the member's
 * public key, and read whatever the member then writes.
 *
 * Invites: the owner derives each invite's secret from its own seed and a
 * random nonce `n`, so the owner never has to store invite secrets, and a
 * member who sees `n` learns nothing from it. The invite key is an Ed25519
 * key derived from the secret. A recipient generates their own member keys
 * and has the invite key sign "this member took me" (see sealBind). The
 * relay admits them from then on with the invite's role, even while the
 * owner is offline; the owner's client later moves them into `members`.
 *
 * `former` keeps edits by removed editors readable: their frames from
 * epochs before `until` stay valid in the history.
 */
import { buf, concat, fromBase64Url, toBase64Url, utf8 } from './bytes';
import {
  generateXKeyPair, importContentKey, importSigningKey, importVerifyKey, importXPrivateKey, importXPublicKey,
  publicKeyOf, type MemberCapability, type OwnerCapability,
} from './capability';
import { FRAME_VERSION_2, KIND_LIST, SIG_BYTES, bindStatement } from './frames';

export type Role = 'editor' | 'viewer';
export type AccessRole = 'owner' | Role;

export interface ListMember { id: string; x: string; role: Role; label: string }
export interface ListInvite { id: string; role: Role; label: string; expires: number; n: string }
export interface ListFormer { id: string; until: number }
export interface WrappedKeys { to: string; eph?: string; iv: string; ct: string }

export interface MemberList {
  v: 2;
  room: string;
  version: number;
  epoch: number;
  ownerLabel: string;
  members: ListMember[];
  invites: ListInvite[];
  former: ListFormer[];
  keys: WrappedKeys[];
}

/** The relay's record that a member took an invite. */
export interface Binding { invite: string; member: string; x: string; sig: string }

export const MAX_LABEL = 60;
const ID_RE = /^[A-Za-z0-9_-]{43}$/;
const LIST_DOMAIN = 'papyr-list-v2';
const KEYS_DOMAIN = 'papyr-keys-v2';

async function hkdf(ikm: Uint8Array, salt: Uint8Array, info: string | Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', buf(ikm), 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: buf(salt), info: buf(typeof info === 'string' ? utf8(info) : info) },
    key, 256,
  );
  return new Uint8Array(bits);
}

const EMPTY = new Uint8Array(0);

export function inviteSecretFor(ownerSeed: Uint8Array, nonce: Uint8Array): Promise<Uint8Array> {
  return hkdf(ownerSeed, nonce, 'papyr-invite-v2');
}

function inviteSigningSeed(secret: Uint8Array): Promise<Uint8Array> {
  return hkdf(secret, EMPTY, 'papyr-invite-sign-v2');
}

export async function inviteSigningKey(secret: Uint8Array): Promise<CryptoKey> {
  return importSigningKey(await inviteSigningSeed(secret));
}

export async function inviteIdOf(secret: Uint8Array): Promise<Uint8Array> {
  return publicKeyOf(await inviteSigningSeed(secret));
}

function wrapAad(roomId: string, to: string): Uint8Array {
  return concat(utf8(KEYS_DOMAIN), utf8(roomId), utf8(to));
}

async function aesKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', buf(raw), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function sealKeys(
  roomId: string, to: string, wrapRaw: Uint8Array, epochKeys: Uint8Array[], eph?: string,
): Promise<WrappedKeys> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: buf(iv), additionalData: buf(wrapAad(roomId, to)) },
    await aesKey(wrapRaw), buf(concat(...epochKeys)),
  ));
  const out: WrappedKeys = { to, iv: toBase64Url(iv), ct: toBase64Url(ct) };
  if (eph) out.eph = eph;
  return out;
}

async function openKeys(roomId: string, entry: WrappedKeys, wrapRaw: Uint8Array, epoch: number): Promise<Uint8Array[]> {
  const plain = new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: buf(fromBase64Url(entry.iv)), additionalData: buf(wrapAad(roomId, entry.to)) },
    await aesKey(wrapRaw), buf(fromBase64Url(entry.ct)),
  ));
  if (plain.length !== 32 * (epoch + 1)) throw new Error('wrapped keys do not match the epoch');
  const keys: Uint8Array[] = [];
  for (let i = 0; i <= epoch; i++) keys.push(plain.slice(i * 32, i * 32 + 32));
  return keys;
}

async function x25519(privateRaw: Uint8Array, publicRaw: Uint8Array): Promise<Uint8Array> {
  const bits = await crypto.subtle.deriveBits(
    { name: 'X25519', public: await importXPublicKey(publicRaw) } as unknown as EcdhKeyDeriveParams,
    await importXPrivateKey(privateRaw), 256,
  );
  return new Uint8Array(bits);
}

function memberWrapInfo(memberId: Uint8Array, eph: Uint8Array): Uint8Array {
  return concat(utf8('papyr-member-wrap-v2'), memberId, eph);
}

async function wrapForMember(roomId: string, m: ListMember, epochKeys: Uint8Array[]): Promise<WrappedKeys> {
  const eph = await generateXKeyPair();
  const shared = await x25519(eph.privateRaw, fromBase64Url(m.x));
  const wrap = await hkdf(shared, utf8(roomId), memberWrapInfo(fromBase64Url(m.id), eph.publicRaw));
  return sealKeys(roomId, m.id, wrap, epochKeys, toBase64Url(eph.publicRaw));
}

// ── Encoding and checking ───────────────────────────────────────────────

function str(v: unknown, max: number): string {
  if (typeof v !== 'string' || v.length > max) throw new Error('bad member list');
  return v;
}
function id(v: unknown): string {
  if (typeof v !== 'string' || !ID_RE.test(v)) throw new Error('bad member list');
  return v;
}
function int(v: unknown): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new Error('bad member list');
  return v;
}
function role(v: unknown): Role {
  if (v !== 'editor' && v !== 'viewer') throw new Error('bad member list');
  return v;
}
function arr(v: unknown): unknown[] {
  if (!Array.isArray(v)) throw new Error('bad member list');
  return v;
}

/** Rebuilds the list from what was parsed, field by field, so nothing
 * unexpected survives and the encoding is canonical. */
export function normalizeList(raw: unknown): MemberList {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (o.v !== 2) throw new Error('bad member list');
  return {
    v: 2,
    room: id(o.room),
    version: int(o.version),
    epoch: int(o.epoch),
    ownerLabel: str(o.ownerLabel, MAX_LABEL),
    members: arr(o.members).map(e => {
      const m = e as Record<string, unknown>;
      return { id: id(m.id), x: id(m.x), role: role(m.role), label: str(m.label, MAX_LABEL) };
    }),
    invites: arr(o.invites).map(e => {
      const m = e as Record<string, unknown>;
      return { id: id(m.id), role: role(m.role), label: str(m.label, MAX_LABEL), expires: int(m.expires), n: str(m.n, 64) };
    }),
    former: arr(o.former).map(e => {
      const m = e as Record<string, unknown>;
      return { id: id(m.id), until: int(m.until) };
    }),
    keys: arr(o.keys).map(e => {
      const m = e as Record<string, unknown>;
      const k: WrappedKeys = { to: id(m.to), iv: str(m.iv, 32), ct: str(m.ct, 1 << 20) };
      if (m.eph !== undefined) k.eph = id(m.eph);
      return k;
    }),
  };
}

function listMessage(roomId: string, json: Uint8Array): Uint8Array {
  return concat(utf8(LIST_DOMAIN), utf8(roomId), json);
}

export async function signList(list: MemberList, ownerSeed: Uint8Array): Promise<Uint8Array> {
  const json = utf8(JSON.stringify(normalizeList(list)));
  const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', await importSigningKey(ownerSeed), buf(listMessage(list.room, json))));
  return concat(new Uint8Array([FRAME_VERSION_2, KIND_LIST]), sig, json);
}

/** Checks the owner's signature and the shape. Throws if either is wrong. */
export async function openList(frame: Uint8Array, roomId: string, ownerPublicKey: Uint8Array): Promise<MemberList> {
  if (frame.length < 2 + SIG_BYTES + 2 || frame[0] !== FRAME_VERSION_2 || frame[1] !== KIND_LIST) {
    throw new Error('not a member list');
  }
  const sig = frame.slice(2, 2 + SIG_BYTES);
  const json = frame.slice(2 + SIG_BYTES);
  const ok = await crypto.subtle.verify('Ed25519', await importVerifyKey(ownerPublicKey), buf(sig), buf(listMessage(roomId, json)));
  if (!ok) throw new Error('the member list is not signed by the owner');
  const list = normalizeList(JSON.parse(new TextDecoder().decode(json)));
  if (list.room !== roomId) throw new Error('the member list is for another room');
  if (list.keys.length === 0 && list.version > 0) throw new Error('the member list holds no keys');
  return list;
}

export async function verifyBinding(roomId: string, list: MemberList, b: Binding): Promise<boolean> {
  try {
    if (!list.invites.some(i => i.id === b.invite)) return false;
    return await crypto.subtle.verify(
      'Ed25519', await importVerifyKey(fromBase64Url(b.invite)), buf(fromBase64Url(b.sig)),
      buf(bindStatement(roomId, fromBase64Url(b.member), fromBase64Url(b.x))),
    );
  } catch {
    return false;
  }
}

// ── Reading one's own keys ──────────────────────────────────────────────

/** Every content key this device may hold, oldest first. Throws if the
 * list has none for it. */
export async function myEpochKeys(
  list: MemberList, cap: OwnerCapability | MemberCapability,
): Promise<Uint8Array[]> {
  if (cap.kind === 'owner') {
    const me = toBase64Url(cap.publicKey);
    const entry = list.keys.find(k => k.to === me);
    if (!entry) throw new Error('the member list holds no keys for the owner');
    return openKeys(list.room, entry, await hkdf(cap.seed, EMPTY, 'papyr-owner-wrap-v2'), list.epoch);
  }
  const me = toBase64Url(cap.memberId);
  const mine = list.keys.find(k => k.to === me);
  if (mine?.eph) {
    const eph = fromBase64Url(mine.eph);
    const shared = await x25519(cap.xPrivate, eph);
    const wrap = await hkdf(shared, utf8(list.room), memberWrapInfo(cap.memberId, eph));
    return openKeys(list.room, mine, wrap, list.epoch);
  }
  // Not moved into the member list yet: the invite's wrapping still holds.
  const inviteId = toBase64Url(await inviteIdOf(cap.inviteSecret));
  const viaInvite = list.keys.find(k => k.to === inviteId);
  if (!viaInvite) throw new Error('the member list holds no keys for this device');
  return openKeys(list.room, viaInvite, await hkdf(cap.inviteSecret, EMPTY, 'papyr-invite-wrap-v2'), list.epoch);
}

// ── Owner operations ────────────────────────────────────────────────────

type ListBody = Omit<MemberList, 'keys'>;

async function seal(cap: OwnerCapability, body: ListBody, epochKeys: Uint8Array[]): Promise<{ list: MemberList; frame: Uint8Array }> {
  if (epochKeys.length !== body.epoch + 1) throw new Error('epoch keys out of step');
  const keys: WrappedKeys[] = [
    await sealKeys(body.room, toBase64Url(cap.publicKey), await hkdf(cap.seed, EMPTY, 'papyr-owner-wrap-v2'), epochKeys),
  ];
  for (const m of body.members) keys.push(await wrapForMember(body.room, m, epochKeys));
  for (const inv of body.invites) {
    const secret = await inviteSecretFor(cap.seed, fromBase64Url(inv.n));
    keys.push(await sealKeys(body.room, inv.id, await hkdf(secret, EMPTY, 'papyr-invite-wrap-v2'), epochKeys));
  }
  const list: MemberList = { ...body, keys };
  return { list, frame: await signList(list, cap.seed) };
}

function cleanLabel(label: string): string {
  // eslint-disable-next-line no-control-regex
  return label.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_LABEL);
}

export async function initialList(cap: OwnerCapability, roomId: string, ownerLabel: string) {
  const epochKeys = [crypto.getRandomValues(new Uint8Array(32))];
  return seal(cap, {
    v: 2, room: roomId, version: 1, epoch: 0, ownerLabel: cleanLabel(ownerLabel) || 'Owner',
    members: [], invites: [], former: [],
  }, epochKeys);
}

function bodyOf(list: MemberList): ListBody {
  const { keys: _keys, ...body } = list;
  return {
    ...body, members: [...body.members], invites: [...body.invites], former: [...body.former],
  };
}

export async function addInvite(
  cap: OwnerCapability, list: MemberList, opts: { role: Role; label: string; expires: number },
) {
  const label = cleanLabel(opts.label);
  if (!label) throw new Error('Say who the invite is for, so you can tell members apart later.');
  const epochKeys = await myEpochKeys(list, cap);
  const nonce = crypto.getRandomValues(new Uint8Array(16));
  const secret = await inviteSecretFor(cap.seed, nonce);
  const inviteId = toBase64Url(await inviteIdOf(secret));
  const body = bodyOf(list);
  body.version += 1;
  body.invites.push({ id: inviteId, role: opts.role, label, expires: Math.max(0, Math.trunc(opts.expires)), n: toBase64Url(nonce) });
  const sealed = await seal(cap, body, epochKeys);
  return { ...sealed, inviteSecret: secret, inviteId };
}

/** Moves every member who took an invite into the member list. Returns
 * null when there is nothing to move. */
export async function acceptBindings(cap: OwnerCapability, list: MemberList, bindings: Binding[]) {
  const body = bodyOf(list);
  let moved = 0;
  for (const b of bindings) {
    const inv = body.invites.find(i => i.id === b.invite);
    if (!inv || !(await verifyBinding(list.room, list, b))) continue;
    if (body.members.some(m => m.id === b.member) || b.member === toBase64Url(cap.publicKey)) continue;
    body.invites = body.invites.filter(i => i.id !== inv.id);
    body.members.push({ id: b.member, x: b.x, role: inv.role, label: inv.label });
    moved += 1;
  }
  if (!moved) return null;
  body.version += 1;
  return seal(cap, body, await myEpochKeys(list, cap));
}

/**
 * Removes a member or an open invite, and starts a new key epoch. The
 * new content key is wrapped only for those who remain. An invite that
 * someone already took (`bindings`) takes its member with it.
 */
export async function removeFromList(cap: OwnerCapability, list: MemberList, entryId: string, bindings: Binding[] = []) {
  const body = bodyOf(list);
  const member = body.members.find(m => m.id === entryId);
  const invite = body.invites.find(i => i.id === entryId);
  if (!member && !invite) throw new Error('No such member or invite.');
  const epochKeys = await myEpochKeys(list, cap);
  const next = body.epoch + 1;
  body.members = body.members.filter(m => m.id !== entryId);
  body.invites = body.invites.filter(i => i.id !== entryId);
  // Their earlier edits stay part of the history; only epochs before the
  // new one are accepted from them.
  if (member?.role === 'editor') body.former.push({ id: member.id, until: next });
  if (invite?.role === 'editor') {
    for (const b of bindings) if (b.invite === invite.id) body.former.push({ id: b.member, until: next });
  }
  body.version += 1;
  body.epoch = next;
  epochKeys.push(crypto.getRandomValues(new Uint8Array(32)));
  return seal(cap, body, epochKeys);
}

/** The secret behind one of the owner's open invites, to show its link again. */
export async function inviteSecretOf(cap: OwnerCapability, invite: ListInvite): Promise<Uint8Array> {
  return inviteSecretFor(cap.seed, fromBase64Url(invite.n));
}

// ── Who may do what, as a peer sees it ──────────────────────────────────

export interface DirectoryEntry {
  id: string;
  role: AccessRole;
  label: string;
  /** Took an invite, and the owner has not moved them into the list yet. */
  pending?: boolean;
}

/**
 * The verified view of a list and its bindings. Every peer decides from
 * this whether to accept a frame. A hostile relay can withhold frames, but
 * cannot get one accepted from a key that is not in the owner's list.
 */
export class MemberDirectory {
  private readonly byId = new Map<string, DirectoryEntry>();
  private readonly former = new Map<string, number>();
  private readonly verifyKeys = new Map<string, Promise<CryptoKey>>();

  constructor(readonly list: MemberList, readonly ownerId: string, verifiedBindings: Binding[]) {
    this.byId.set(ownerId, { id: ownerId, role: 'owner', label: list.ownerLabel || 'Owner' });
    for (const m of list.members) this.byId.set(m.id, { id: m.id, role: m.role, label: m.label });
    for (const b of verifiedBindings) {
      const inv = list.invites.find(i => i.id === b.invite);
      if (inv && !this.byId.has(b.member)) this.byId.set(b.member, { id: b.member, role: inv.role, label: inv.label, pending: true });
    }
    for (const f of list.former) this.former.set(f.id, Math.max(this.former.get(f.id) ?? 0, f.until));
  }

  entry(memberId: string): DirectoryEntry | undefined {
    return this.byId.get(memberId);
  }

  entries(): DirectoryEntry[] {
    return [...this.byId.values()];
  }

  /** Document frames: current editors, or a removed editor's frames from
   * before their removal. */
  mayWrite(memberId: string, epoch: number): boolean {
    const e = this.byId.get(memberId);
    if (e && (e.role === 'owner' || e.role === 'editor')) return true;
    const until = this.former.get(memberId);
    return until !== undefined && epoch < until;
  }

  /** Presence: anyone currently admitted. */
  mayShowPresence(memberId: string): boolean {
    return this.byId.has(memberId);
  }

  verifyKey(memberId: string): Promise<CryptoKey> {
    let k = this.verifyKeys.get(memberId);
    if (!k) {
      k = importVerifyKey(fromBase64Url(memberId));
      this.verifyKeys.set(memberId, k);
    }
    return k;
  }
}

export async function importEpochKeys(keys: Uint8Array[]): Promise<CryptoKey[]> {
  return Promise.all(keys.map(k => importContentKey(k)));
}
