/**
 * Share-link capabilities for end-to-end encrypted sharing (#92, #107).
 *
 * Legacy links (#92) are the access grant itself. Whoever holds one has
 * what it encodes, and no server is asked:
 *
 *   edit  = Ed25519 signing seed (32 B) + content key (32 B)
 *   view  = Ed25519 public key  (32 B) + content key (32 B)
 *
 * The content key encrypts every frame (AES-256-GCM), so a relay never sees
 * the document. The signing key signs document updates, and every peer
 * drops updates that are not signed. That is why a view link is read-only:
 * the holder cannot produce a signature anyone will accept. Such a link
 * cannot be revoked, only replaced. They keep working for rooms made with
 * them.
 *
 * Member access (#107) replaces them for new shares. A room has one owner,
 * whose key signs the list of members, and every member has keys of their
 * own:
 *
 *   owner  `o2.` = the room's Ed25519 signing seed. Everything else the
 *          owner needs (content keys, invite secrets) is derived from it or
 *          read from the signed member list the relay keeps.
 *   invite `i2.` = room public key + a one-time invite secret. This is what
 *          a share link carries now. It holds no content key: the keys are
 *          in the member list, wrapped for that invite.
 *   member `m2.` = room public key + the member's own Ed25519 seed and
 *          X25519 private key, generated on their device when they open the
 *          invite, + the invite secret (needed until the owner moves them
 *          from "invited" to "member" in the list).
 *
 * Member rooms hash their key under another domain (`papyr-room-v2`), so
 * the relay can never mistake one kind of room for the other, and a legacy
 * link can never open a member room.
 *
 * Links put the capability in the URL fragment. Browsers do not send the
 * fragment to the server that serves the page, or in a Referer header.
 */
import { buf, concat, fromBase64Url, toBase64Url, utf8 } from './bytes';

export type CapabilityKind = 'edit' | 'view' | 'owner' | 'invite' | 'member';

export interface EditCapability {
  kind: 'edit';
  seed: Uint8Array;
  publicKey: Uint8Array;
  contentKey: Uint8Array;
}

export interface ViewCapability {
  kind: 'view';
  publicKey: Uint8Array;
  contentKey: Uint8Array;
}

export interface OwnerCapability {
  kind: 'owner';
  seed: Uint8Array;
  publicKey: Uint8Array;
}

export interface InviteCapability {
  kind: 'invite';
  publicKey: Uint8Array;
  inviteSecret: Uint8Array;
}

export interface MemberCapability {
  kind: 'member';
  publicKey: Uint8Array;
  memberSeed: Uint8Array;
  memberId: Uint8Array;
  xPrivate: Uint8Array;
  xPublic: Uint8Array;
  inviteSecret: Uint8Array;
}

export type LegacyCapability = EditCapability | ViewCapability;
export type MemberRoomCapability = OwnerCapability | MemberCapability;
export type Capability = LegacyCapability | OwnerCapability | InviteCapability | MemberCapability;

export function isMemberRoom(cap: Capability): cap is OwnerCapability | InviteCapability | MemberCapability {
  return cap.kind === 'owner' || cap.kind === 'invite' || cap.kind === 'member';
}

const ROOM_DOMAIN = 'papyr-room-v1';
const MEMBER_ROOM_DOMAIN = 'papyr-room-v2';

/** PKCS#8 DER prefix for a raw 32-byte Ed25519 private key (RFC 8410).
 * WebCrypto does not import a raw Ed25519 private key; wrapping the seed in
 * this fixed header is the standard way to do it. */
const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);
/** The same for X25519 (OID 1.3.101.110), used to wrap content keys to a
 * member (#107). */
const X25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
]);

/** Whether this runtime can do the cryptography the links need. Older
 * WebViews lack Ed25519. The UI says so rather than offering a link that
 * cannot work. */
export async function secureLinksSupported(): Promise<boolean> {
  return (await secureLinksUnsupportedReason()) === null;
}

/**
 * Why secure links cannot work here, in words for the user, or null if
 * they can. The commonest cause on a self-hosted install is serving over
 * plain http from a LAN address: browsers hide WebCrypto outside secure
 * contexts (https, or localhost). "Your browser can't do this" would be
 * the wrong fix to point at.
 */
export async function secureLinksUnsupportedReason(): Promise<string | null> {
  if (typeof window !== 'undefined' && window.isSecureContext === false) {
    return 'Secure links need this page to be served over HTTPS (or from localhost). '
      + 'Browsers turn off the cryptography they use on plain http. See docs/self-hosting.md.';
  }
  try {
    if (!globalThis.crypto?.subtle) throw new Error('no WebCrypto');
    await crypto.subtle.importKey('raw', buf(new Uint8Array(32)), { name: 'Ed25519' }, false, ['verify']);
    // Member access wraps content keys to each member with X25519 (#107).
    await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits']);
    return null;
  } catch {
    return 'This browser cannot do the cryptography secure links need (Ed25519 and X25519). '
      + 'Update it, or use another browser or the desktop app.';
  }
}

export function importSigningKey(seed: Uint8Array, extractable = false): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'pkcs8', buf(concat(ED25519_PKCS8_PREFIX, seed)), { name: 'Ed25519' }, extractable, ['sign'],
  );
}

export function importVerifyKey(publicKey: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', buf(publicKey), { name: 'Ed25519' }, false, ['verify']);
}

export function importContentKey(contentKey: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', buf(contentKey), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export function importXPrivateKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('pkcs8', buf(concat(X25519_PKCS8_PREFIX, raw)), { name: 'X25519' }, false, ['deriveBits']);
}

export function importXPublicKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', buf(raw), { name: 'X25519' }, true, []);
}

async function xPublicOf(raw: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'pkcs8', buf(concat(X25519_PKCS8_PREFIX, raw)), { name: 'X25519' }, true, ['deriveBits'],
  );
  const jwk = await crypto.subtle.exportKey('jwk', key);
  if (!jwk.x) throw new Error('X25519 key export lacks a public part');
  return fromBase64Url(jwk.x);
}

/** A fresh X25519 key pair as raw bytes. */
export async function generateXKeyPair(): Promise<{ privateRaw: Uint8Array; publicRaw: Uint8Array }> {
  const x = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', x.privateKey));
  return {
    privateRaw: pkcs8.slice(X25519_PKCS8_PREFIX.length),
    publicRaw: new Uint8Array(await crypto.subtle.exportKey('raw', x.publicKey)),
  };
}

/** The public key for a signing seed. Read from the JWK export, since
 * WebCrypto has no direct "public key of this private key" call. */
export async function publicKeyOf(seed: Uint8Array): Promise<Uint8Array> {
  const key = await importSigningKey(seed, true);
  const jwk = await crypto.subtle.exportKey('jwk', key);
  if (!jwk.x) throw new Error('Ed25519 key export lacks a public part');
  return fromBase64Url(jwk.x);
}

export async function generateEditCapability(): Promise<EditCapability> {
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const contentKey = crypto.getRandomValues(new Uint8Array(32));
  return { kind: 'edit', seed, publicKey: await publicKeyOf(seed), contentKey };
}

export async function generateOwnerCapability(): Promise<OwnerCapability> {
  const seed = crypto.getRandomValues(new Uint8Array(32));
  return { kind: 'owner', seed, publicKey: await publicKeyOf(seed) };
}

/** Turns an invite into this device's member identity (#107): fresh keys,
 * made here, of which only the public halves ever leave the device. */
export async function memberFromInvite(invite: InviteCapability): Promise<MemberCapability> {
  const memberSeed = crypto.getRandomValues(new Uint8Array(32));
  const x = await generateXKeyPair();
  return {
    kind: 'member',
    publicKey: invite.publicKey,
    memberSeed,
    memberId: await publicKeyOf(memberSeed),
    xPrivate: x.privateRaw,
    xPublic: x.publicRaw,
    inviteSecret: invite.inviteSecret,
  };
}

/** Narrows an edit capability to view. One-way: a view link holds no
 * signing key. Legacy links only. */
export function viewOf(cap: LegacyCapability): ViewCapability {
  return { kind: 'view', publicKey: cap.publicKey, contentKey: cap.contentKey };
}

export async function roomIdFor(publicKey: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buf(concat(utf8(ROOM_DOMAIN), publicKey)));
  return toBase64Url(new Uint8Array(digest));
}

/** Room id of a member-access room (#107). */
export async function memberRoomIdFor(publicKey: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buf(concat(utf8(MEMBER_ROOM_DOMAIN), publicKey)));
  return toBase64Url(new Uint8Array(digest));
}

export function roomIdOf(cap: Capability): Promise<string> {
  return isMemberRoom(cap) ? memberRoomIdFor(cap.publicKey) : roomIdFor(cap.publicKey);
}

export function formatCapability(cap: Capability): string {
  switch (cap.kind) {
    case 'edit': return `e1.${toBase64Url(concat(cap.seed, cap.contentKey))}`;
    case 'view': return `v1.${toBase64Url(concat(cap.publicKey, cap.contentKey))}`;
    case 'owner': return `o2.${toBase64Url(cap.seed)}`;
    case 'invite': return `i2.${toBase64Url(concat(cap.publicKey, cap.inviteSecret))}`;
    case 'member':
      return `m2.${toBase64Url(concat(cap.publicKey, cap.memberSeed, cap.xPrivate, cap.inviteSecret))}`;
  }
}

export async function parseCapability(text: string): Promise<Capability> {
  const v2 = /^([oim])2\.([A-Za-z0-9_-]+)$/.exec(text.trim());
  if (v2) {
    const raw = fromBase64Url(v2[2]);
    const want = v2[1] === 'o' ? 32 : v2[1] === 'i' ? 64 : 128;
    if (raw.length !== want) throw new Error('Link key has the wrong length');
    if (v2[1] === 'o') return { kind: 'owner', seed: raw, publicKey: await publicKeyOf(raw) };
    const publicKey = raw.slice(0, 32);
    await importVerifyKey(publicKey);
    if (v2[1] === 'i') return { kind: 'invite', publicKey, inviteSecret: raw.slice(32) };
    const memberSeed = raw.slice(32, 64);
    const xPrivate = raw.slice(64, 96);
    return {
      kind: 'member', publicKey, memberSeed, memberId: await publicKeyOf(memberSeed),
      xPrivate, xPublic: await xPublicOf(xPrivate), inviteSecret: raw.slice(96),
    };
  }
  const m = /^([ev])1\.([A-Za-z0-9_-]+)$/.exec(text.trim());
  if (!m) throw new Error('Not a Papyr link key');
  const raw = fromBase64Url(m[2]);
  if (raw.length !== 64) throw new Error('Link key has the wrong length');
  const first = raw.slice(0, 32);
  const contentKey = raw.slice(32);
  if (m[1] === 'e') {
    return { kind: 'edit', seed: first, publicKey: await publicKeyOf(first), contentKey };
  }
  // Reject a malformed public key now rather than at the first frame.
  await importVerifyKey(first);
  return { kind: 'view', publicKey: first, contentKey };
}

export interface SecureLink {
  capability: Capability;
  /** The relay the document lives on, as the sharer configured it. */
  relayUrl: string;
}

/**
 * `<appBase>/s#c=<capability>&r=<relay>`. The relay URL travels in the
 * link so that someone on another Papyr install, or on the desktop app,
 * reaches the sharer's relay rather than their own.
 */
export function buildLink(appBase: string, cap: Capability, relayUrl: string): string {
  const base = appBase.replace(/\/+$/, '');
  return `${base}/s#c=${formatCapability(cap)}&r=${encodeURIComponent(relayUrl)}`;
}

/** Accepts a whole link or just its fragment. */
export async function parseLink(input: string): Promise<SecureLink> {
  const text = input.trim();
  const hashAt = text.indexOf('#');
  const fragment = hashAt >= 0 ? text.slice(hashAt + 1) : text;
  const params = new URLSearchParams(fragment);
  const c = params.get('c');
  const r = params.get('r');
  if (!c) throw new Error('This link has no key in it. Copy the whole link.');
  if (!r) throw new Error('This link does not say which relay to use.');
  if (!/^(wss?|https?):\/\//i.test(r)) throw new Error('This link names a relay that is not a web address.');
  const capability = await parseCapability(c);
  // An owner's or member's own key is device state, never something to
  // paste: a link only ever carries an invite or a legacy key (#107).
  if (capability.kind === 'owner' || capability.kind === 'member') {
    throw new Error('This is not a share link. Ask the owner for an invite.');
  }
  return { capability, relayUrl: r };
}
