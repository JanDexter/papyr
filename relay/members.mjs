// Member-access rooms on the relay (#107). Mirrors src/p2p/frames.ts and
// src/p2p/membership.ts for the parts the relay enforces.
//
// A member room's id is SHA-256("papyr-room-v2" || ownerPublicKey). The
// relay keeps, per room, the newest member list the owner signed, and the
// invites members have taken ("bindings"). It never sees a content key.
//
// What it enforces:
//   - at connect, a challenge; the client signs it with its own key, and
//     is let in only as the owner, a listed member, or someone who took a
//     listed, unexpired, unused invite (with the invite key's signature);
//   - a list replaces the stored one only if the owner signed it and its
//     version is higher (no rollback), and its epoch is not lower;
//   - document frames must be signed by the connection's own key, carry
//     the current epoch, and come from an editor (or the owner);
//   - when a new list drops someone, their open connections are closed
//     at once, and they cannot connect again.
// Peers check the same signatures and list themselves. The relay's checks
// keep strangers and removed members out of the room and off its disk.

import { promises as fs } from 'node:fs';
import { webcrypto as crypto } from 'node:crypto';
import { ROOM_ID_RE, concat, fromBase64Url } from './frames.mjs';
import { roomTag } from './log.mjs';

export const FRAME_VERSION_2 = 2;
export const KIND_UPDATE = 0;
export const KIND_AWARENESS = 1;
export const KIND_SNAPSHOT = 2;
export const KIND_AUTH = 4;
export const KIND_LIST = 5;
export const S_MEMBERS = 0x17;
export const S_DENIED = 0x18;

export const DENIED = { NOT_MEMBER: 1, EXPIRED: 2, USED: 3, REMOVED: 4, BAD_AUTH: 5, TIMEOUT: 6 };
export const REJECT_V2 = { BAD_LIST: 8, STALE_EPOCH: 9, STALE_LIST: 10 };

const SIG = 64;
const IV = 12;
const TAG = 16;
const ID = 32;
const BIND = 32 + 32 + 64;
const enc = new TextEncoder();
const ROOM_DOMAIN = enc.encode('papyr-room-v2');
const FRAME_DOMAIN = enc.encode('papyr-frame-v1');
const AUTH_DOMAIN = enc.encode('papyr-auth-v2');
const BIND_DOMAIN = enc.encode('papyr-bind-v2');
const LIST_DOMAIN = enc.encode('papyr-list-v2');
const ID_RE = /^[A-Za-z0-9_-]{43}$/;
/** Taken invite ids remembered per room, for the "already used" answer. */
const MAX_USED = 1000;

const b64 = (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url');

function importVerify(raw) {
  return crypto.subtle.importKey('raw', raw, { name: 'Ed25519' }, false, ['verify']);
}

/** The owner's verify key when `publicKeyB64` is the key of member room
 * `roomId`, otherwise null. */
export async function memberRoomKey(roomId, publicKeyB64) {
  if (!ROOM_ID_RE.test(roomId)) return null;
  let pk;
  try {
    pk = fromBase64Url(publicKeyB64);
  } catch {
    return null;
  }
  if (pk.length !== ID) return null;
  const digest = Buffer.from(await crypto.subtle.digest('SHA-256', concat(ROOM_DOMAIN, pk))).toString('base64url');
  if (digest !== roomId) return null;
  try {
    return { verifyKey: await importVerify(pk), ownerId: b64(pk) };
  } catch {
    return null;
  }
}

/**
 * [2][4][who 32][sig 64][bind 128?]. Returns { who, verifyKey, bind } when
 * `who` signed this connection's nonce, else null.
 */
export async function checkAuth(roomId, nonce, frame) {
  if (frame.length !== 2 + ID + SIG && frame.length !== 2 + ID + SIG + BIND) return null;
  if (frame[0] !== FRAME_VERSION_2 || frame[1] !== KIND_AUTH) return null;
  const who = frame.subarray(2, 2 + ID);
  const sig = frame.subarray(2 + ID, 2 + ID + SIG);
  const tail = frame.subarray(2 + ID + SIG);
  try {
    const verifyKey = await importVerify(who);
    const ok = await crypto.subtle.verify('Ed25519', verifyKey, sig, concat(AUTH_DOMAIN, enc.encode(roomId), nonce, who, tail));
    if (!ok) return null;
    const bind = tail.length
      ? { x: b64(tail.subarray(0, 32)), invite: b64(tail.subarray(32, 64)), sig: b64(tail.subarray(64)) }
      : null;
    return { who: b64(who), verifyKey, bind };
  } catch {
    return null;
  }
}

function validId(v) {
  return typeof v === 'string' && ID_RE.test(v);
}
function validInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}
function validRole(v) {
  return v === 'editor' || v === 'viewer';
}

/** The parts of a list the relay acts on, or null if malformed. */
function parseList(json, roomId) {
  let o;
  try {
    o = JSON.parse(json);
  } catch {
    return null;
  }
  if (!o || o.v !== 2 || o.room !== roomId || !validInt(o.version) || o.version < 1 || !validInt(o.epoch)) return null;
  if (!Array.isArray(o.members) || !Array.isArray(o.invites)) return null;
  const members = [];
  for (const m of o.members) {
    if (!m || !validId(m.id) || !validRole(m.role)) return null;
    members.push({ id: m.id, role: m.role });
  }
  const invites = [];
  for (const i of o.invites) {
    if (!i || !validId(i.id) || !validRole(i.role) || !validInt(i.expires)) return null;
    invites.push({ id: i.id, role: i.role, expires: i.expires });
  }
  return { version: o.version, epoch: o.epoch, members, invites };
}

/** [2][5][sig 64][json], signed by the owner. */
export async function checkList(roomId, ownerKey, frame) {
  if (frame.length < 2 + SIG + 2 || frame[0] !== FRAME_VERSION_2 || frame[1] !== KIND_LIST) return null;
  const sig = frame.subarray(2, 2 + SIG);
  const json = frame.subarray(2 + SIG);
  let ok = false;
  try {
    ok = await crypto.subtle.verify('Ed25519', ownerKey, sig, concat(LIST_DOMAIN, enc.encode(roomId), json));
  } catch {
    ok = false;
  }
  if (!ok) return null;
  return parseList(json.toString('utf8'), roomId);
}

async function bindingSignedByInvite(roomId, b) {
  try {
    return await crypto.subtle.verify(
      'Ed25519', await importVerify(fromBase64Url(b.invite)), fromBase64Url(b.sig),
      concat(BIND_DOMAIN, enc.encode(roomId), fromBase64Url(b.member), fromBase64Url(b.x)),
    );
  } catch {
    return false;
  }
}

/** The role `who` holds now, without taking any new invite. */
export function currentRole(m, ownerId, who) {
  if (who === ownerId) return 'owner';
  if (!m.list) return null;
  const member = m.list.members.find((e) => e.id === who);
  if (member) return member.role;
  const bound = m.bindings.find((b) => b.member === who);
  if (bound) {
    const inv = m.list.invites.find((i) => i.id === bound.invite);
    if (inv) return inv.role;
  }
  return null;
}

/**
 * Decides a connection. Returns { role }, { role, binding } when it takes
 * an invite now, or { denied: DENIED.* }.
 */
export async function admit(m, roomId, ownerId, auth, now) {
  const role = currentRole(m, ownerId, auth.who);
  if (role) return { role };
  if (!m.list || !auth.bind) return { denied: DENIED.NOT_MEMBER };
  const inv = m.list.invites.find((i) => i.id === auth.bind.invite);
  // Once the owner has moved a member in, the invite is gone from the list;
  // `used` still tells a second taker why they are refused.
  if (!inv) return { denied: m.used.includes(auth.bind.invite) ? DENIED.USED : DENIED.NOT_MEMBER };
  if (m.bindings.some((b) => b.invite === inv.id)) return { denied: DENIED.USED };
  if (inv.expires && now > inv.expires) return { denied: DENIED.EXPIRED };
  const binding = { invite: inv.id, member: auth.who, x: auth.bind.x, sig: auth.bind.sig };
  if (!(await bindingSignedByInvite(roomId, binding))) return { denied: DENIED.BAD_AUTH };
  return { role: inv.role, binding };
}

/** The membership after `binding` was taken. */
export function withBinding(m, binding) {
  return { ...m, bindings: [...m.bindings, binding], used: [...m.used, binding.invite].slice(-MAX_USED) };
}

/** A version-2 document or presence frame, signed by `signerId` (the
 * connection's own key). Returns { kind, epoch, upTo? } or { error }. */
export async function checkMemberFrame(roomId, verifyKey, signerId, frame, malformed, badSignature) {
  if (frame.length < 2 || frame[0] !== FRAME_VERSION_2) return { error: malformed };
  const kind = frame[1];
  if (kind !== KIND_UPDATE && kind !== KIND_AWARENESS && kind !== KIND_SNAPSHOT) return { error: malformed };
  const hl = 2 + 4 + ID + (kind === KIND_SNAPSHOT ? 4 : 0);
  if (frame.length < hl + SIG + IV + TAG) return { error: malformed };
  const head = frame.subarray(0, hl);
  if (b64(head.subarray(6, 6 + ID)) !== signerId) return { error: badSignature };
  const ok = await crypto.subtle.verify(
    'Ed25519', verifyKey, frame.subarray(hl, hl + SIG), concat(FRAME_DOMAIN, enc.encode(roomId), head, frame.subarray(hl + SIG)),
  );
  if (!ok) return { error: badSignature };
  const epoch = head.readUInt32BE(2);
  return kind === KIND_SNAPSHOT ? { kind, epoch, upTo: head.readUInt32BE(6 + ID) } : { kind, epoch };
}

/** [S_MEMBERS][json]: what a member needs to check who is who. */
export function membersMessage(m) {
  const json = JSON.stringify({ list: m.listFrame ? m.listFrame.toString('base64url') : null, bindings: m.bindings });
  return Buffer.concat([Buffer.from([S_MEMBERS]), Buffer.from(json, 'utf8')]);
}

export function emptyMembership() {
  return { listFrame: null, list: null, bindings: [], used: [], bytes: 0 };
}

/** `<room>.members`: { list: base64url frame, bindings }. */
export async function loadMembership(file, roomId, log) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return emptyMembership();
    throw e;
  }
  const m = emptyMembership();
  m.bytes = Buffer.byteLength(text);
  try {
    const o = JSON.parse(text);
    if (typeof o.list === 'string') {
      m.listFrame = Buffer.from(o.list, 'base64url');
      m.list = parseList(m.listFrame.subarray(2 + SIG).toString('utf8'), roomId);
      if (!m.list) m.listFrame = null;
    }
    if (Array.isArray(o.used)) m.used = o.used.filter(validId).slice(-MAX_USED);
    if (Array.isArray(o.bindings)) {
      m.bindings = o.bindings.filter((b) => b && validId(b.invite) && validId(b.member) && validId(b.x) && typeof b.sig === 'string');
    }
  } catch {
    // Through the relay's logger, which names a room only by its tag (#112).
    log?.warn('unreadable member list; the room admits only its owner until a new one arrives', {
      event: 'member_list_unreadable', room: roomTag(roomId),
    });
  }
  return m;
}

export function encodeMembership(m) {
  return Buffer.from(JSON.stringify({
    list: m.listFrame ? m.listFrame.toString('base64url') : null, bindings: m.bindings, used: m.used,
  }), 'utf8');
}
