/**
 * Wire format for end-to-end encrypted sync (#92).
 *
 * Client → relay, one frame per WebSocket message:
 *
 *   update     [ver][0]          [sig 64][iv 12][ciphertext]
 *   awareness  [ver][1]                  [iv 12][ciphertext]
 *   snapshot   [ver][2][upTo u32][sig 64][iv 12][ciphertext]
 *   proof      [ver][3]          [sig 64]
 *
 * The header is the bytes before `sig`. AES-GCM binds the room id and the
 * header as additional data, and the signature covers the room id, header,
 * iv and ciphertext. A frame therefore cannot be moved to another room,
 * and a snapshot's `upTo` cannot be changed without breaking both checks.
 * The signature is over the ciphertext, so the relay, which has the public
 * key but not the content key, can verify a write without being able to
 * read it.
 *
 * Awareness (cursors, names) is encrypted but not signed. Viewers show
 * presence too, and awareness is never persisted, so an unsigned cursor
 * cannot change the document.
 *
 * Proof (#101): a signature shows that a frame was made by an editor, not
 * that the connection sending it belongs to one. A viewer sees every signed
 * frame and could send it again to fill the room. So the relay opens each
 * connection with a random challenge (S_CHALLENGE), and an editor answers
 * with a proof frame signing "papyr-proof-v1" || roomId || nonce. The relay
 * stores update and snapshot frames only from a connection that has
 * proven; others get NOT_EDITOR. Viewers ignore the challenge.
 *
 * Relay → client messages are prefixed by a type byte, listed in `S_*`.
 * `relay/frames.mjs` implements the same layout for the server.
 */
import { buf, concat, readU32, u32, utf8 } from './bytes';

export const FRAME_VERSION = 1;
export const KIND_UPDATE = 0;
export const KIND_AWARENESS = 1;
export const KIND_SNAPSHOT = 2;
export const KIND_PROOF = 3;

export const SIG_BYTES = 64;
export const IV_BYTES = 12;
export const NONCE_BYTES = 32;

const FRAME_DOMAIN = 'papyr-frame-v1';
const PROOF_DOMAIN = 'papyr-proof-v1';

/** Relay → client message types. */
export const S_ENTRY = 0x10;     // [type][seq u32][frame]: a stored update
export const S_AWARENESS = 0x11; // [type][frame]
export const S_SNAPSHOT = 0x12;  // [type][base u32][frame]: covers seq < base
export const S_SYNCED = 0x13;    // [type][base u32][head u32]: history replay finished
export const S_ACK = 0x14;       // [type][seq u32]: your update/snapshot was stored
export const S_REJECT = 0x15;    // [type][code u8]: your update/snapshot was not
export const S_CHALLENGE = 0x16; // [type][nonce 32]: sign it to prove edit access

export const REJECT_CODES: Record<number, string> = {
  1: 'malformed frame',
  2: 'bad signature',
  3: 'frame too large',
  4: 'room is full',
  5: 'stale snapshot',
  6: 'rate limited',
  7: 'this connection has not proven edit access',
};

export interface FrameKeys {
  roomId: string;
  contentKey: CryptoKey;
  /** Present only for an edit capability. */
  signingKey?: CryptoKey;
  verifyKey: CryptoKey;
}

function header(kind: number, upTo?: number): Uint8Array {
  const head = new Uint8Array([FRAME_VERSION, kind]);
  return kind === KIND_SNAPSHOT ? concat(head, u32(upTo ?? 0)) : head;
}

function headerLength(kind: number): number {
  return kind === KIND_SNAPSHOT ? 6 : 2;
}

function aad(roomId: string, head: Uint8Array): Uint8Array {
  return concat(utf8(FRAME_DOMAIN), utf8(roomId), head);
}

function signedBytes(roomId: string, head: Uint8Array, iv: Uint8Array, ct: Uint8Array): Uint8Array {
  return concat(utf8(FRAME_DOMAIN), utf8(roomId), head, iv, ct);
}

export async function sealFrame(
  keys: FrameKeys, kind: number, plaintext: Uint8Array, upTo?: number,
): Promise<Uint8Array> {
  const head = header(kind, upTo);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: buf(iv), additionalData: buf(aad(keys.roomId, head)) },
    keys.contentKey, buf(plaintext),
  ));
  if (kind === KIND_AWARENESS) return concat(head, iv, ct);
  if (!keys.signingKey) throw new Error('A view link cannot write to the document');
  const sig = new Uint8Array(await crypto.subtle.sign(
    'Ed25519', keys.signingKey, buf(signedBytes(keys.roomId, head, iv, ct)),
  ));
  return concat(head, sig, iv, ct);
}

/** Answers a relay's S_CHALLENGE with this edit capability's key (#101). */
export async function sealProof(keys: FrameKeys, nonce: Uint8Array): Promise<Uint8Array> {
  if (!keys.signingKey) throw new Error('A view link cannot prove edit access');
  if (nonce.length !== NONCE_BYTES) throw new Error('bad challenge');
  const sig = new Uint8Array(await crypto.subtle.sign(
    'Ed25519', keys.signingKey, buf(concat(utf8(PROOF_DOMAIN), utf8(keys.roomId), nonce)),
  ));
  return concat(new Uint8Array([FRAME_VERSION, KIND_PROOF]), sig);
}

export interface OpenedFrame {
  kind: number;
  upTo?: number;
  plaintext: Uint8Array;
}

/**
 * Verifies (for document frames) and decrypts. Throws on anything wrong,
 * whether a wrong room, a wrong key, tampering or a missing signature. A
 * caller drops the frame rather than applying something it cannot vouch
 * for.
 */
export async function openFrame(keys: FrameKeys, frame: Uint8Array): Promise<OpenedFrame> {
  if (frame.length < 2 || frame[0] !== FRAME_VERSION) throw new Error('unknown frame version');
  const kind = frame[1];
  if (kind !== KIND_UPDATE && kind !== KIND_AWARENESS && kind !== KIND_SNAPSHOT) {
    throw new Error('unknown frame kind');
  }
  const hl = headerLength(kind);
  const signed = kind !== KIND_AWARENESS;
  const min = hl + (signed ? SIG_BYTES : 0) + IV_BYTES + 16;
  if (frame.length < min) throw new Error('frame too short');

  const head = frame.slice(0, hl);
  let at = hl;
  let sig: Uint8Array | null = null;
  if (signed) {
    sig = frame.slice(at, at + SIG_BYTES);
    at += SIG_BYTES;
  }
  const iv = frame.slice(at, at + IV_BYTES);
  const ct = frame.slice(at + IV_BYTES);

  if (sig) {
    const ok = await crypto.subtle.verify(
      'Ed25519', keys.verifyKey, buf(sig), buf(signedBytes(keys.roomId, head, iv, ct)),
    );
    if (!ok) throw new Error('bad signature');
  }
  const plaintext = new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: buf(iv), additionalData: buf(aad(keys.roomId, head)) },
    keys.contentKey, buf(ct),
  ));
  return {
    kind,
    upTo: kind === KIND_SNAPSHOT ? readU32(head, 2) : undefined,
    plaintext,
  };
}

// ── Member rooms (#107) ─────────────────────────────────────────────────
//
// Frames in a member room are version 2. Every one, presence included, is
// signed by the member who sent it, with their own key, and names the key
// epoch it was encrypted under:
//
//   update     [2][0][epoch u32][signer 32]          [sig 64][iv 12][ct]
//   awareness  [2][1][epoch u32][signer 32]          [sig 64][iv 12][ct]
//   snapshot   [2][2][epoch u32][signer 32][upTo u32][sig 64][iv 12][ct]
//   auth       [2][4][who 32][sig 64][bind 128?]
//   list       [2][5][sig 64][member list, JSON]
//
// As in version 1, AES-GCM binds the room id and header, and the signature
// covers room id, header, iv and ciphertext. The plaintext is padded before
// encryption (see padPlaintext), so the relay learns sizes only to a bucket.
//
// `auth` answers the relay's challenge: `who` signs
// "papyr-auth-v2" || roomId || nonce || who || bind. `bind` is present
// while the member has not yet been moved from the invite list into the
// member list: [member X25519 32][invite 32][invite sig 64], where the
// invite key signs "papyr-bind-v2" || roomId || member || x. That
// statement, kept by the relay, is what the owner checks before adding
// the member.

export const FRAME_VERSION_2 = 2;
export const KIND_AUTH = 4;
export const KIND_LIST = 5;
export const ID_BYTES = 32;
export const BIND_BYTES = 32 + 32 + 64;

export const S_MEMBERS = 0x17; // [type][json { list: b64 | null, bindings }]
export const S_DENIED = 0x18;  // [type][code u8], then the relay closes

REJECT_CODES[8] = 'the relay refused the member list';
REJECT_CODES[9] = 'the document moved to a new key';
REJECT_CODES[10] = 'an older member list';

/** Why the relay refused this connection (#107), in words for the user. */
export const DENIED_CODES: Record<number, string> = {
  1: 'You are not a member of this document. Ask the owner for an invite.',
  2: 'This invite has expired. Ask the owner for a new one.',
  3: 'This invite has already been used. Each invite works once; ask the owner for your own.',
  4: 'The owner removed you from this document. You keep the copy you already have, but you no longer receive changes.',
  5: 'The relay could not check the key of this device.',
  6: 'The relay waited too long for this device to identify itself.',
};
export const DENIED_REMOVED = 4;

const AUTH_DOMAIN = 'papyr-auth-v2';
const BIND_DOMAIN = 'papyr-bind-v2';

/** Smallest padded size, and the step above which buckets stop doubling. */
const PAD_MIN = 256;
const PAD_STEP = 64 * 1024;

/** The size `n` bytes are padded to: 256, then powers of two up to 64 KiB,
 * then multiples of 64 KiB. Doubling for ever would nearly double a large
 * snapshot and could push it over the relay's frame cap. */
export function paddedSize(n: number): number {
  if (n <= PAD_MIN) return PAD_MIN;
  if (n <= PAD_STEP) {
    let size = PAD_MIN;
    while (size < n) size *= 2;
    return size;
  }
  return Math.ceil(n / PAD_STEP) * PAD_STEP;
}

/** [length u32][plaintext][zeros] up to the bucket (#107). The relay sees
 * ciphertext lengths only to that granularity, not keystroke sizes. */
export function padPlaintext(plaintext: Uint8Array): Uint8Array {
  const out = new Uint8Array(paddedSize(plaintext.length + 4));
  new DataView(out.buffer).setUint32(0, plaintext.length, false);
  out.set(plaintext, 4);
  return out;
}

export function unpadPlaintext(padded: Uint8Array): Uint8Array {
  if (padded.length < 4) throw new Error('padding too short');
  const n = readU32(padded, 0);
  if (n > padded.length - 4) throw new Error('bad padding');
  for (let i = 4 + n; i < padded.length; i++) if (padded[i] !== 0) throw new Error('bad padding');
  return padded.slice(4, 4 + n);
}

export interface MemberSealKeys {
  roomId: string;
  epoch: number;
  contentKey: CryptoKey;
  signerId: Uint8Array;
  signingKey: CryptoKey;
}

function memberHeader(kind: number, epoch: number, signer: Uint8Array, upTo?: number): Uint8Array {
  const head = concat(new Uint8Array([FRAME_VERSION_2, kind]), u32(epoch), signer);
  return kind === KIND_SNAPSHOT ? concat(head, u32(upTo ?? 0)) : head;
}

export function memberHeaderLength(kind: number): number {
  return 2 + 4 + ID_BYTES + (kind === KIND_SNAPSHOT ? 4 : 0);
}

export async function sealMemberFrame(
  keys: MemberSealKeys, kind: number, plaintext: Uint8Array, upTo?: number,
): Promise<Uint8Array> {
  if (kind !== KIND_UPDATE && kind !== KIND_AWARENESS && kind !== KIND_SNAPSHOT) throw new Error('bad kind');
  const head = memberHeader(kind, keys.epoch, keys.signerId, upTo);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: buf(iv), additionalData: buf(aad(keys.roomId, head)) },
    keys.contentKey, buf(padPlaintext(plaintext)),
  ));
  const sig = new Uint8Array(await crypto.subtle.sign(
    'Ed25519', keys.signingKey, buf(signedBytes(keys.roomId, head, iv, ct)),
  ));
  return concat(head, sig, iv, ct);
}

export interface ParsedMemberFrame {
  kind: number;
  epoch: number;
  signer: Uint8Array;
  upTo?: number;
  head: Uint8Array;
  sig: Uint8Array;
  iv: Uint8Array;
  ct: Uint8Array;
}

export function parseMemberFrame(frame: Uint8Array): ParsedMemberFrame {
  if (frame.length < 2 || frame[0] !== FRAME_VERSION_2) throw new Error('unknown frame version');
  const kind = frame[1];
  if (kind !== KIND_UPDATE && kind !== KIND_AWARENESS && kind !== KIND_SNAPSHOT) throw new Error('unknown frame kind');
  const hl = memberHeaderLength(kind);
  if (frame.length < hl + SIG_BYTES + IV_BYTES + 16) throw new Error('frame too short');
  const head = frame.slice(0, hl);
  return {
    kind,
    epoch: readU32(head, 2),
    signer: head.slice(6, 6 + ID_BYTES),
    upTo: kind === KIND_SNAPSHOT ? readU32(head, 6 + ID_BYTES) : undefined,
    head,
    sig: frame.slice(hl, hl + SIG_BYTES),
    iv: frame.slice(hl + SIG_BYTES, hl + SIG_BYTES + IV_BYTES),
    ct: frame.slice(hl + SIG_BYTES + IV_BYTES),
  };
}

/** What a reader needs to accept one frame: the signer's key, if the
 * signer may send this kind of frame at this epoch, and that epoch's
 * content key. Returning null drops the frame. */
export type MemberFrameResolver = (
  signer: Uint8Array, kind: number, epoch: number,
) => Promise<{ verifyKey: CryptoKey; contentKey: CryptoKey } | null>;

export interface OpenedMemberFrame extends OpenedFrame {
  epoch: number;
  signer: Uint8Array;
}

/** Verifies the sender, decrypts and strips the padding. Throws on
 * anything wrong; the caller drops the frame. */
export async function openMemberFrame(
  roomId: string, frame: Uint8Array, resolve: MemberFrameResolver,
): Promise<OpenedMemberFrame> {
  const f = parseMemberFrame(frame);
  const keys = await resolve(f.signer, f.kind, f.epoch);
  if (!keys) throw new Error('sender is not allowed to send this');
  const ok = await crypto.subtle.verify('Ed25519', keys.verifyKey, buf(f.sig), buf(signedBytes(roomId, f.head, f.iv, f.ct)));
  if (!ok) throw new Error('bad signature');
  const padded = new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: buf(f.iv), additionalData: buf(aad(roomId, f.head)) }, keys.contentKey, buf(f.ct),
  ));
  return { kind: f.kind, upTo: f.upTo, epoch: f.epoch, signer: f.signer, plaintext: unpadPlaintext(padded) };
}

export function bindStatement(roomId: string, member: Uint8Array, x: Uint8Array): Uint8Array {
  return concat(utf8(BIND_DOMAIN), utf8(roomId), member, x);
}

/** The invite's statement that `member` (with X25519 key `x`) took it. */
export async function sealBind(
  roomId: string, member: Uint8Array, x: Uint8Array, invite: Uint8Array, inviteKey: CryptoKey,
): Promise<Uint8Array> {
  const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', inviteKey, buf(bindStatement(roomId, member, x))));
  return concat(x, invite, sig);
}

/** Answers S_CHALLENGE in a member room (#107). */
export async function sealAuth(
  roomId: string, nonce: Uint8Array, who: Uint8Array, signingKey: CryptoKey, bind?: Uint8Array,
): Promise<Uint8Array> {
  if (nonce.length !== NONCE_BYTES) throw new Error('bad challenge');
  const tail = bind ?? new Uint8Array(0);
  const sig = new Uint8Array(await crypto.subtle.sign(
    'Ed25519', signingKey, buf(concat(utf8(AUTH_DOMAIN), utf8(roomId), nonce, who, tail)),
  ));
  return concat(new Uint8Array([FRAME_VERSION_2, KIND_AUTH]), who, sig, tail);
}
