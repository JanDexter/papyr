import { describe, it, expect } from 'vitest';
import {
  generateEditCapability, importContentKey, importSigningKey, importVerifyKey, roomIdFor,
  type EditCapability,
} from '../../p2p/capability';
import {
  KIND_AWARENESS, KIND_SNAPSHOT, KIND_UPDATE, openFrame, sealFrame, type FrameKeys,
} from '../../p2p/frames';
import { utf8 } from '../../p2p/bytes';

async function keysFor(cap: EditCapability, writable = true): Promise<FrameKeys> {
  return {
    roomId: await roomIdFor(cap.publicKey),
    contentKey: await importContentKey(cap.contentKey),
    verifyKey: await importVerifyKey(cap.publicKey),
    signingKey: writable ? await importSigningKey(cap.seed) : undefined,
  };
}

describe('encrypted frames (#92)', () => {
  it('seals and opens an update, and the ciphertext does not contain the text', async () => {
    const keys = await keysFor(await generateEditCapability());
    const secret = utf8('\\section{Unpublished results}');
    const frame = await sealFrame(keys, KIND_UPDATE, secret);
    expect(Buffer.from(frame).includes(Buffer.from(secret))).toBe(false);
    const opened = await openFrame(keys, frame);
    expect(opened.kind).toBe(KIND_UPDATE);
    expect(new TextDecoder().decode(opened.plaintext)).toBe('\\section{Unpublished results}');
  });

  it('refuses to sign without an edit key', async () => {
    const keys = await keysFor(await generateEditCapability(), false);
    await expect(sealFrame(keys, KIND_UPDATE, utf8('x'))).rejects.toThrow(/view link/);
    // Awareness needs no signature: viewers still show their cursor.
    const aw = await sealFrame(keys, KIND_AWARENESS, utf8('cursor'));
    expect((await openFrame(keys, aw)).kind).toBe(KIND_AWARENESS);
  });

  it('rejects any flipped byte', async () => {
    const keys = await keysFor(await generateEditCapability());
    const frame = await sealFrame(keys, KIND_UPDATE, utf8('hello world'));
    for (let i = 2; i < frame.length; i += 7) {
      const bad = frame.slice();
      bad[i] ^= 0x01;
      await expect(openFrame(keys, bad)).rejects.toThrow();
    }
  });

  it('rejects a frame moved to another room', async () => {
    const cap = await generateEditCapability();
    const keys = await keysFor(cap);
    const frame = await sealFrame(keys, KIND_UPDATE, utf8('x'));
    await expect(openFrame({ ...keys, roomId: 'A'.repeat(43) }, frame)).rejects.toThrow();
  });

  it('rejects an update signed by a different edit key with the same content key', async () => {
    // A viewer who knows the content key makes their own signing key and
    // signs an edit with it. The room's verify key must not accept it.
    const cap = await generateEditCapability();
    const forger = await generateEditCapability();
    const roomKeys = await keysFor(cap);
    const forged = await sealFrame(
      { ...roomKeys, signingKey: await importSigningKey(forger.seed) }, KIND_UPDATE, utf8('vandalism'),
    );
    await expect(openFrame(roomKeys, forged)).rejects.toThrow(/signature/);
  });

  it('binds upTo into a snapshot', async () => {
    const keys = await keysFor(await generateEditCapability());
    const frame = await sealFrame(keys, KIND_SNAPSHOT, utf8('state'), 500);
    expect((await openFrame(keys, frame)).upTo).toBe(500);
    const bumped = frame.slice();
    bumped[5] = (bumped[5] + 1) & 0xff; // low byte of upTo
    await expect(openFrame(keys, bumped)).rejects.toThrow();
  });

  it('rejects an unsigned frame claiming to be an update', async () => {
    const keys = await keysFor(await generateEditCapability());
    const aw = await sealFrame(keys, KIND_AWARENESS, utf8('x'.repeat(80)));
    const relabelled = aw.slice();
    relabelled[1] = KIND_UPDATE;
    await expect(openFrame(keys, relabelled)).rejects.toThrow();
  });
});
