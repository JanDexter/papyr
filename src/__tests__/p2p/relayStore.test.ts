// @vitest-environment node
/**
 * The relay's on-disk log (#99). Each room keeps its log open while it is
 * loaded, so an append is one write instead of access + open + write +
 * close. That must not change what is on disk across compaction, unload
 * and restart.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RoomFullError, RoomStore } from '../../../relay/store.mjs';

let dir: string;
const limits = { maxRoomBytes: 1 << 20, maxTotalBytes: 1 << 24 };
const frame = (n: number) => Buffer.from(`frame-${n}`);
const texts = (entries: Buffer[]) => entries.map(e => e.toString());

beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'papyr-store-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function openRoom(store: RoomStore, id = 'room1') {
  const room = await store.open(id);
  room.joining -= 1; // as the server does once the peer is in `peers`
  return room;
}

describe('relay room log (#99)', () => {
  it('keeps every append, in order, across compaction, unload and restart', async () => {
    const store = new RoomStore({ dataDir: dir, ...limits });
    await store.init();
    const room = await openRoom(store);
    for (let i = 0; i < 5; i++) expect(await room.run(() => room.append(frame(i)))).toBe(i);
    await room.run(() => room.compact(3, Buffer.from('snap-0-2')));
    for (let i = 5; i < 8; i++) expect(await room.run(() => room.append(frame(i)))).toBe(i);

    // Unload and load again within the same process.
    store.maybeUnload(room);
    await room.run(() => {});
    const again = await openRoom(store);
    expect(again).not.toBe(room);
    expect(again.base).toBe(3);
    expect(texts(again.entries)).toEqual(['frame-3', 'frame-4', 'frame-5', 'frame-6', 'frame-7']);
    await again.run(() => again.append(frame(8)));
    await store.close();

    // A fresh process.
    const store2 = new RoomStore({ dataDir: dir, ...limits });
    await store2.init();
    const reloaded = await openRoom(store2);
    expect(reloaded.snapshot?.toString()).toBe('snap-0-2');
    expect(texts(reloaded.entries)).toEqual(['frame-3', 'frame-4', 'frame-5', 'frame-6', 'frame-7', 'frame-8']);
    await store2.close();
  });

  it('refuses a compaction that would take the room past MAX_ROOM_BYTES (#101)', async () => {
    const store = new RoomStore({ dataDir: dir, maxRoomBytes: 100, maxTotalBytes: 1 << 24 });
    await store.init();
    const room = await openRoom(store);
    for (let i = 0; i < 3; i++) await room.run(() => room.append(Buffer.alloc(10, i)));
    // 95 + the 10 bytes left after upTo=2 is over the 100-byte cap.
    await expect(room.run(() => room.compact(2, Buffer.alloc(95)))).rejects.toBeInstanceOf(RoomFullError);
    expect(room.base).toBe(0);
    expect(room.bytes).toBe(30);
    // Exactly at the cap is fine.
    await room.run(() => room.compact(2, Buffer.alloc(90)));
    expect(room.bytes).toBe(100);
    await store.close();
  });

  it('closes its open logs, so the data directory can be removed', async () => {
    const store = new RoomStore({ dataDir: dir, ...limits });
    await store.init();
    for (const id of ['a', 'b', 'c']) {
      const room = await openRoom(store, id);
      await room.run(() => room.append(frame(1)));
    }
    await store.close();
    // On Windows an open handle would make this fail with EBUSY/EPERM.
    await rm(dir, { recursive: true });
    await expect(readdir(dir)).rejects.toThrow();
  });
});
