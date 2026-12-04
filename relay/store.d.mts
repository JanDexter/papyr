// Types for the relay's room store, so the frontend test suite can drive
// it directly (#99).

export class RoomFullError extends Error {}
export class StaleSnapshotError extends Error {}

export class Room {
  readonly roomId: string;
  base: number;
  snapshot: Buffer | null;
  entries: Buffer[];
  bytes: number;
  peers: Set<unknown>;
  joining: number;
  readonly head: number;
  run<T>(fn: () => T | Promise<T>): Promise<T>;
  append(frame: Uint8Array): Promise<number>;
  compact(upTo: number, frame: Uint8Array): Promise<void>;
  closeLog(): Promise<void>;
}

export class RoomStore {
  constructor(options: { dataDir: string; maxRoomBytes: number; maxTotalBytes: number });
  totalBytes: number;
  init(): Promise<void>;
  open(roomId: string): Promise<Room>;
  abandon(room: Room): void;
  maybeUnload(room: Room): void;
  close(): Promise<void>;
}
