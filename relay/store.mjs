// Ciphertext log storage for the relay (#92).
//
// One room is two files under DATA_DIR:
//   <roomId>.snap   [base u32][snapshot frame]      covers every seq < base
//   <roomId>.log    [start u32] then [len u32][frame]...   entries from `start`
// and, for a member room (#107), a third:
//   <roomId>.members  JSON { list: owner-signed list frame, bindings }
//
// The relay cannot merge encrypted Yjs updates the way the old Durable
// Object did with Y.mergeUpdates, because it cannot read them. Compaction
// is done by an editor instead. It sends a signed snapshot of its state
// that covers the log up to `upTo`, and the relay swaps that prefix for the
// snapshot. The snapshot file is written before the log is rewritten, and
// the log records its own starting seq. A crash between the two writes
// leaves a log that starts before `base`, and loading skips the entries
// the snapshot already covers.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { u32 } from './frames.mjs';
import { roomTag } from './log.mjs';
import { emptyMembership, encodeMembership, loadMembership } from './members.mjs';

export class RoomFullError extends Error {}
export class StaleSnapshotError extends Error {}

async function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, file);
}

function encodeLog(start, entries) {
  const parts = [u32(start)];
  for (const e of entries) parts.push(u32(e.length), e);
  return Buffer.concat(parts);
}

export class Room {
  constructor(store, roomId) {
    this.store = store;
    this.roomId = roomId;
    this.base = 0;
    this.snapshot = null;
    this.entries = [];
    this.bytes = 0;
    this.peers = new Set();
    // Peers past the upgrade checks but not yet in `peers`. Counted so the
    // room is not unloaded under them; a second load would split the room
    // into two in-memory copies with diverging seq numbers.
    this.joining = 0;
    // Every mutation and every read-then-send runs through this chain, so
    // seq numbers, acks and replays are in one total order.
    this.chain = Promise.resolve();
    // The log stays open while the room is loaded (#99): an append is then
    // one write, not access + open + write + close on libuv's small thread
    // pool, which under load backed up every room's chain behind the disk.
    this.log = null;
    // Member rooms (#107): the owner-signed member list and the invites
    // members have taken. Empty for legacy rooms.
    this.membership = emptyMembership();
  }

  /** Replaces the stored member list and bindings (#107), atomically, and
   * within the storage cap like everything else the relay keeps. */
  async saveMembership(next) {
    const data = encodeMembership(next);
    const delta = data.length - this.membership.bytes;
    if (delta > 0 && !this.store.reserve(delta)) throw new RoomFullError();
    try {
      await writeAtomic(this.file('members'), data);
    } catch (e) {
      if (delta > 0) this.store.release(delta);
      throw e;
    }
    if (delta < 0) this.store.release(-delta);
    this.membership = { ...next, bytes: data.length };
  }

  /** The open log, created with its header (the seq of its first entry)
   * if there is none on disk yet. */
  async openLog() {
    if (this.log) return this.log;
    const handle = await fs.open(this.file('log'), 'a');
    try {
      if ((await handle.stat()).size === 0) await handle.write(u32(this.base));
    } catch (e) {
      await handle.close();
      throw e;
    }
    this.log = handle;
    return handle;
  }

  /** Closes the log. Done before the file is replaced, and on unload. */
  async closeLog() {
    const handle = this.log;
    this.log = null;
    if (handle) await handle.close();
  }

  get head() {
    return this.base + this.entries.length;
  }

  file(ext) {
    return path.join(this.store.dataDir, `${this.roomId}.${ext}`);
  }

  run(fn) {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => {});
    return next;
  }

  async load() {
    this.membership = await loadMembership(this.file('members'), this.roomId, this.store.log);
    let snapBytes = 0;
    try {
      const snap = await fs.readFile(this.file('snap'));
      if (snap.length >= 4) {
        this.base = snap.readUInt32BE(0);
        this.snapshot = snap.subarray(4);
        snapBytes = this.snapshot.length;
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }

    let log = null;
    try {
      log = await fs.readFile(this.file('log'));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    let clean = true;
    if (log && log.length >= 4) {
      const start = log.readUInt32BE(0);
      let at = 4;
      let seq = start;
      while (at + 4 <= log.length) {
        const len = log.readUInt32BE(at);
        if (at + 4 + len > log.length) break; // torn final append
        const entry = log.subarray(at + 4, at + 4 + len);
        if (seq >= this.base) this.entries.push(entry);
        at += 4 + len;
        seq += 1;
      }
      if (at !== log.length) clean = false;
      if (start > this.base) {
        // Entries between base and start are missing. Serving the rest as
        // if contiguous would hand out wrong seq numbers, so start over
        // from the snapshot alone.
        this.store.log?.warn('room log does not follow its snapshot; dropping log', {
          event: 'room_log_dropped', room: roomTag(this.roomId), start, base: this.base,
        });
        this.entries = [];
        clean = false;
      } else if (start < this.base) {
        clean = false; // crash between snapshot and log rewrite
      }
    }
    if (!clean) {
      await this.closeLog();
      await writeAtomic(this.file('log'), encodeLog(this.base, this.entries));
    }
    this.bytes = snapBytes + this.entries.reduce((n, e) => n + e.length, 0);
  }

  /** Appends a verified update frame and returns its seq. */
  async append(frame) {
    if (this.bytes + frame.length > this.store.maxRoomBytes) throw new RoomFullError();
    if (!this.store.reserve(frame.length)) throw new RoomFullError();
    const record = Buffer.concat([u32(frame.length), frame]);
    try {
      const log = await this.openLog();
      await log.write(record);
    } catch (e) {
      this.store.release(frame.length);
      throw e;
    }
    const seq = this.head;
    this.entries.push(Buffer.from(frame));
    this.bytes += frame.length;
    return seq;
  }

  /** Replaces the log prefix below `upTo` with a verified snapshot frame. */
  async compact(upTo, frame) {
    // `upTo <= base` is an old snapshot replayed, or a slower editor that
    // compacted the same range. Accepting it could roll the room back.
    if (upTo <= this.base || upTo > this.head) throw new StaleSnapshotError();
    const remaining = this.entries.slice(upTo - this.base);
    const before = this.bytes;
    const after = frame.length + remaining.reduce((n, e) => n + e.length, 0);
    // The per-room cap holds for snapshots too (#101): otherwise an editor
    // could grow one room to MAX_SNAPSHOT_BYTES past MAX_ROOM_BYTES. A
    // compaction that shrinks the room is always allowed, even when the
    // room is already over a cap that was lowered since.
    if (after > before && after > this.store.maxRoomBytes) throw new RoomFullError();
    if (after > before && !this.store.reserve(after - before)) throw new RoomFullError();
    await writeAtomic(this.file('snap'), Buffer.concat([u32(upTo), frame]));
    // Windows cannot replace a file that is open; the next append reopens.
    await this.closeLog();
    await writeAtomic(this.file('log'), encodeLog(upTo, remaining));
    this.base = upTo;
    this.snapshot = Buffer.from(frame);
    this.entries = remaining;
    this.bytes = after;
    if (after < before) this.store.release(before - after);
  }
}

export class RoomStore {
  constructor({ dataDir, maxRoomBytes, maxTotalBytes, log }) {
    this.dataDir = dataDir;
    // The relay's structured logger (#112); none when the store is used
    // on its own, as the store tests do.
    this.log = log ?? null;
    this.maxRoomBytes = maxRoomBytes;
    this.maxTotalBytes = maxTotalBytes;
    this.totalBytes = 0;
    this.rooms = new Map();
  }

  /** Counts what is already on disk, so the global cap holds across
   * restarts. */
  async init() {
    await fs.mkdir(this.dataDir, { recursive: true });
    let total = 0;
    for (const name of await fs.readdir(this.dataDir)) {
      if (!/\.(snap|log|members)$/.test(name)) continue;
      total += (await fs.stat(path.join(this.dataDir, name))).size;
    }
    this.totalBytes = total;
  }

  reserve(n) {
    if (this.totalBytes + n > this.maxTotalBytes) return false;
    this.totalBytes += n;
    return true;
  }

  release(n) {
    this.totalBytes = Math.max(0, this.totalBytes - n);
  }

  /** Loads the room the first time any peer joins it. Concurrent joins
   * share one load. */
  async open(roomId) {
    let entry = this.rooms.get(roomId);
    if (!entry) {
      const room = new Room(this, roomId);
      entry = { room, ready: room.load().then(() => room) };
      entry.ready.catch(() => this.rooms.delete(roomId));
      this.rooms.set(roomId, entry);
    }
    entry.room.joining += 1;
    try {
      return await entry.ready;
    } catch (e) {
      entry.room.joining -= 1;
      throw e;
    }
  }

  /** Undoes `open` for a peer that was turned away before joining. */
  abandon(room) {
    room.joining -= 1;
    this.maybeUnload(room);
  }

  /** Drops a room from memory once its last peer has gone. */
  maybeUnload(room) {
    if (room.peers.size > 0 || room.joining > 0) return;
    room.run(async () => {
      if (room.peers.size === 0 && room.joining === 0 && this.rooms.get(room.roomId)?.room === room) {
        this.rooms.delete(room.roomId);
        await room.closeLog();
      }
    });
  }

  /** Closes every loaded room's log, after its pending work. */
  async close() {
    const rooms = [...this.rooms.values()].map(e => e.room);
    await Promise.all(rooms.map(room => room.run(() => room.closeLog())));
  }
}
