// Server side of the frame format defined in src/p2p/frames.ts (#92).
//
// The relay never decrypts. It holds the room's public key, so it can check
// two things:
//   1. that the public key a client presents hashes to the room id it asked
//      for, so nobody can claim a room with a key of their own;
//   2. that document frames are signed by that key, so a stranger cannot
//      write to the log or fill the disk;
//   3. that the connection sending them holds the signing key (#101). A
//      signature alone is not enough: a viewer sees every signed frame go
//      by and could send it again, and the relay would store it again. So
//      each connection gets a random challenge (S_CHALLENGE) and an editor
//      answers with a proof frame signing it. Update and snapshot frames
//      from a connection without a valid proof are refused (NOT_EDITOR).
// Peers verify the same signatures themselves. These checks protect the
// relay's storage. Peers do not depend on them for correctness.

import { webcrypto as crypto } from 'node:crypto';

export const FRAME_VERSION = 1;
export const KIND_UPDATE = 0;
export const KIND_AWARENESS = 1;
export const KIND_SNAPSHOT = 2;
export const KIND_PROOF = 3;
export const NONCE_BYTES = 32;
const SIG_BYTES = 64;
const IV_BYTES = 12;
const GCM_TAG = 16;

export const S_ENTRY = 0x10;
export const S_AWARENESS = 0x11;
export const S_SNAPSHOT = 0x12;
export const S_SYNCED = 0x13;
export const S_ACK = 0x14;
export const S_REJECT = 0x15;
export const S_CHALLENGE = 0x16;

export const REJECT = {
  MALFORMED: 1,
  BAD_SIGNATURE: 2,
  TOO_LARGE: 3,
  ROOM_FULL: 4,
  STALE_SNAPSHOT: 5,
  RATE_LIMITED: 6,
  NOT_EDITOR: 7,
};

const enc = new TextEncoder();
const ROOM_DOMAIN = enc.encode('papyr-room-v1');
const FRAME_DOMAIN = enc.encode('papyr-frame-v1');
const PROOF_DOMAIN = enc.encode('papyr-proof-v1');

export const ROOM_ID_RE = /^[A-Za-z0-9_-]{43}$/;

export function concat(...parts) {
  return Buffer.concat(parts.map((p) => Buffer.from(p.buffer, p.byteOffset, p.byteLength)));
}

export function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

export function fromBase64Url(s) {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]+$/.test(s)) throw new Error('not base64url');
  return Buffer.from(s, 'base64url');
}

export async function roomIdFor(publicKey) {
  const digest = await crypto.subtle.digest('SHA-256', concat(ROOM_DOMAIN, publicKey));
  return Buffer.from(digest).toString('base64url');
}

/** Returns a verify key when `publicKeyB64` really is the key for `roomId`,
 * otherwise null. */
export async function verifyKeyForRoom(roomId, publicKeyB64) {
  if (!ROOM_ID_RE.test(roomId)) return null;
  let pk;
  try {
    pk = fromBase64Url(publicKeyB64);
  } catch {
    return null;
  }
  if (pk.length !== 32) return null;
  if ((await roomIdFor(pk)) !== roomId) return null;
  try {
    return await crypto.subtle.importKey('raw', pk, { name: 'Ed25519' }, false, ['verify']);
  } catch {
    return null;
  }
}

/**
 * Parses a client frame and, for document frames, checks the signature.
 * Returns { kind, upTo? } or { error: REJECT.* }.
 */
export async function checkFrame(roomId, verifyKey, frame) {
  if (frame.length < 2 || frame[0] !== FRAME_VERSION) return { error: REJECT.MALFORMED };
  const kind = frame[1];
  if (kind === KIND_AWARENESS) {
    if (frame.length < 2 + IV_BYTES + GCM_TAG) return { error: REJECT.MALFORMED };
    return { kind };
  }
  if (kind !== KIND_UPDATE && kind !== KIND_SNAPSHOT) return { error: REJECT.MALFORMED };
  const hl = kind === KIND_SNAPSHOT ? 6 : 2;
  if (frame.length < hl + SIG_BYTES + IV_BYTES + GCM_TAG) return { error: REJECT.MALFORMED };
  const head = frame.subarray(0, hl);
  const sig = frame.subarray(hl, hl + SIG_BYTES);
  const rest = frame.subarray(hl + SIG_BYTES); // iv || ciphertext
  const ok = await crypto.subtle.verify(
    'Ed25519', verifyKey, sig, concat(FRAME_DOMAIN, enc.encode(roomId), head, rest),
  );
  if (!ok) return { error: REJECT.BAD_SIGNATURE };
  return kind === KIND_SNAPSHOT ? { kind, upTo: head.readUInt32BE(2) } : { kind };
}

/**
 * Checks an editor's answer to this connection's challenge (#101):
 * [ver][KIND_PROOF][sig 64] over "papyr-proof-v1" || roomId || nonce. The
 * domain keeps a proof from ever being a valid frame signature and the
 * other way round; the per-connection nonce keeps a proof seen on one
 * connection from being any use on another.
 */
export async function checkProof(roomId, verifyKey, nonce, frame) {
  if (frame.length !== 2 + SIG_BYTES || frame[0] !== FRAME_VERSION || frame[1] !== KIND_PROOF) return false;
  try {
    return await crypto.subtle.verify(
      'Ed25519', verifyKey, frame.subarray(2), concat(PROOF_DOMAIN, enc.encode(roomId), nonce),
    );
  } catch {
    return false;
  }
}
