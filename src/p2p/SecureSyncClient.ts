/**
 * Connects a Y.Doc to a Papyr relay with end-to-end encryption (#92).
 *
 * Every frame this sends is sealed before it leaves (see frames.ts), and
 * every frame it receives is verified and decrypted before Yjs sees it.
 * Whatever the relay or another peer sends, an update without a valid
 * signature from a key allowed to edit is never applied.
 *
 * Two kinds of room (#107):
 *  - legacy (`e1.`/`v1.` links): frames are signed with the room key that
 *    every editor shares, and presence is unsigned;
 *  - member rooms (owner `o2.`, member `m2.`): the client answers the
 *    relay's challenge with its own key, receives the owner-signed member
 *    list, and signs every frame, presence included, with its own key.
 *    Content keys come from the list and change when someone is removed.
 *    See memberAccess.ts.
 *
 * Delivery: local updates wait in `pending` until the relay acknowledges
 * them, and are resent, merged into one, after a reconnect. A dropped
 * connection loses nothing. Updates are batched for a short window, so
 * typing produces a few frames a second rather than one per keystroke.
 *
 * Compaction: the relay cannot merge ciphertext. Once the log holds more
 * than `compactAfter` entries, an editor that has applied all of them
 * sends a signed snapshot, and the relay replaces the log with it. Viewers
 * never do this, because they cannot sign.
 */
import * as Y from 'yjs';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import { readU32, toBase64Url } from './bytes';
import {
  importContentKey, importSigningKey, importVerifyKey, isMemberRoom, roomIdFor, type Capability,
} from './capability';
import {
  DENIED_CODES, KIND_AWARENESS, KIND_SNAPSHOT, KIND_UPDATE, REJECT_CODES,
  S_ACK, S_AWARENESS, S_CHALLENGE, S_DENIED, S_ENTRY, S_MEMBERS, S_REJECT, S_SNAPSHOT, S_SYNCED,
  openFrame, openMemberFrame, sealFrame, sealMemberFrame, sealProof, type FrameKeys, type OpenedFrame,
} from './frames';
import { MemberAccess, type MembershipView } from './memberAccess';

export type SecureSyncStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface SecureSyncClientOptions {
  relayUrl: string;
  capability: Capability;
  doc: Y.Doc;
  awareness?: Awareness;
  onStatusChange?: (status: SecureSyncStatus) => void;
  /** First history replay of this session has been applied. */
  onSynced?: () => void;
  /** A problem worth telling the user about, such as frames that failed
   * verification or the relay refusing a write. */
  onWarning?: (message: string) => void;
  /** Batch window for local updates, ms. */
  batchMs?: number;
  /** Log length that prompts an editor to compact. */
  compactAfter?: number;
  /** State saved from an earlier session (see projectSession.ts). The doc
   * state is applied as already-known; the pending updates are sent again,
   * since the relay may never have stored them. `listFrame` is the newest
   * member list seen before (#107), so a relay cannot roll it back across
   * a reload either. */
  restored?: { state?: Uint8Array; pending?: Uint8Array[]; listFrame?: Uint8Array };
  /** Called whenever the set of unacknowledged updates changes, so it can
   * be saved. An edit made offline then survives a reload. */
  onPendingChange?: (pending: readonly Uint8Array[]) => void;
  /** Member rooms (#107): the verified member list changed. */
  onMembership?: (view: MembershipView, listFrame: Uint8Array | null) => void;
  /** Member rooms: the relay refused this device. It does not retry. */
  onDenied?: (message: string, code: number) => void;
  /** The owner's own label in a new room's first member list. */
  ownerLabel?: string;
  /** Injected for tests. */
  WebSocketImpl?: typeof WebSocket;
}

/** WebSocket.OPEN, spelled out: the global is missing on Node 20, where
 * the tests run against the `ws` package. */
const WS_OPEN = 1;
/** Reject codes that mean "the room moved to a new key epoch" (#107). */
const REJECT_STALE_EPOCH = 9;

type Inflight =
  | { kind: 'update'; count: number }
  | { kind: 'snapshot' }
  | { kind: 'list'; resolve: () => void; reject: (e: Error) => void };

/** `wss://host/base?t=x` + room → `wss://host/base/rooms/<id>?t=x&pk=…`.
 * The relay URL may carry an access token. It is kept, and the room path is
 * appended to whatever path the relay sits under. */
export function roomUrl(relayUrl: string, roomId: string, publicKey: Uint8Array): string {
  const url = new URL(relayUrl.replace(/^http/i, 'ws'));
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new Error('Relay URL must use ws:// or wss://');
  }
  if (!/^[A-Za-z0-9_-]+$/.test(roomId)) {
    throw new Error('Invalid room identifier');
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/rooms/${encodeURIComponent(roomId)}`;
  url.searchParams.set('pk', toBase64Url(publicKey));
  url.hash = '';
  return url.toString();
}

/** The version in a signed list frame ([2][5][sig 64][json]). */
function listVersionOf(frame: Uint8Array): number {
  return Number(JSON.parse(new TextDecoder().decode(frame.subarray(66))).version) || 0;
}

export class SecureSyncClient {
  private readonly opts: SecureSyncClientOptions;
  private readonly doc: Y.Doc;
  private readonly awareness: Awareness | null;
  private keys: FrameKeys | null = null;
  private keysReady: Promise<FrameKeys | null> | null = null;
  /** Member rooms only (#107). */
  private access: MemberAccess | null = null;
  private roomId = '';

  private ws: WebSocket | null = null;
  private status: SecureSyncStatus = 'disconnected';
  private closedByUser = true;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  /** Local updates not yet acknowledged by the relay, oldest first. */
  private pending: Uint8Array[] = [];
  /** How many of `pending` are in frames already on the wire. */
  private sentCount = 0;
  private inflight: Inflight[] = [];
  private batchTimer: ReturnType<typeof setTimeout> | null = null;

  /** Every seq below this has been applied (relay log position). */
  private applied = 0;
  private base = 0;
  private synced = false;
  private everSynced = false;
  private compactTimer: ReturnType<typeof setTimeout> | null = null;
  private dropped = 0;

  /** Incoming messages are processed strictly in order, since decryption
   * is async and `applied` must advance contiguously. */
  private inbox: Promise<void> = Promise.resolve();
  /** Outgoing frames are sealed in order for the same reason. */
  private outbox: Promise<void> = Promise.resolve();
  /** Bumped per socket, so work queued for a dead socket is discarded. */
  private generation = 0;
  /** Document frames may go out on this socket: the challenge has been
   * answered (legacy, #101), or the relay has admitted this device and its
   * keys are in hand (member rooms, #107). */
  private proofSent = false;
  /** The relay refused this device (#107), with its reason. */
  private deniedMessage: string | null = null;
  /** The owner is moving taken invites into the member list. */
  private accepting = false;
  /** Owner list changes, one after another (#107). */
  private listChain: Promise<unknown> = Promise.resolve();

  private readonly onDocUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === this) return;
    // Read-only: the editor is locked; never sign. In a member room the
    // role may not be known yet, and an editor's first keystrokes are kept.
    if (!this.mayQueueEdits) return;
    this.pending.push(update);
    this.opts.onPendingChange?.(this.pending);
    this.scheduleFlush();
  };

  private readonly onAwarenessUpdate = (
    changes: { added: number[]; updated: number[]; removed: number[] }, origin: unknown,
  ) => {
    if (origin === 'remote' || !this.awareness) return;
    const ids = [...changes.added, ...changes.updated, ...changes.removed];
    if (ids.length) this.sendAwareness(encodeAwarenessUpdate(this.awareness, ids));
  };

  constructor(opts: SecureSyncClientOptions) {
    this.opts = opts;
    this.doc = opts.doc;
    this.awareness = opts.awareness ?? null;
    if (opts.capability.kind === 'invite') {
      throw new Error('An invite has to be turned into a member identity first (see join.ts).');
    }
    if (opts.restored?.state) Y.applyUpdate(this.doc, opts.restored.state, this);
    if (this.mayQueueEdits && opts.restored?.pending?.length) {
      for (const u of opts.restored.pending) Y.applyUpdate(this.doc, u, this);
      this.pending.push(...opts.restored.pending);
    }
    this.doc.on('update', this.onDocUpdate);
    this.awareness?.on('update', this.onAwarenessUpdate);
  }

  get memberRoom(): boolean {
    return isMemberRoom(this.opts.capability);
  }

  /** Whether this device may change the document. In a member room that
   * is the role the owner's list gives it, which can change (#107). */
  get canWrite(): boolean {
    const kind = this.opts.capability.kind;
    if (kind === 'edit') return true;
    if (kind === 'view') return false;
    if (kind === 'owner') return true;
    return this.access?.canWrite ?? false;
  }

  private get mayQueueEdits(): boolean {
    const kind = this.opts.capability.kind;
    if (kind === 'edit' || kind === 'owner') return true;
    if (kind === 'view') return false;
    return this.access ? this.access.mayQueueEdits : true;
  }

  /** Member rooms: the verified member list, as this device sees it. */
  membership(): MembershipView | null {
    return this.access?.view() ?? null;
  }

  /** Member rooms: the state the owner's list operations work on. */
  memberAccess(): MemberAccess | null {
    return this.access;
  }

  denied(): string | null {
    return this.deniedMessage;
  }

  private prepareKeys(): Promise<FrameKeys | null> {
    if (!this.keysReady) {
      const cap = this.opts.capability;
      this.keysReady = (async () => {
        if (cap.kind === 'owner' || cap.kind === 'member') {
          this.access = await MemberAccess.create(cap, this.opts.restored?.listFrame);
          this.roomId = this.access.roomId;
          return null;
        }
        if (cap.kind !== 'edit' && cap.kind !== 'view') throw new Error('unsupported capability');
        const keys: FrameKeys = {
          roomId: await roomIdFor(cap.publicKey),
          contentKey: await importContentKey(cap.contentKey),
          verifyKey: await importVerifyKey(cap.publicKey),
          signingKey: cap.kind === 'edit' ? await importSigningKey(cap.seed) : undefined,
        };
        this.keys = keys;
        this.roomId = keys.roomId;
        return keys;
      })();
    }
    return this.keysReady;
  }

  getStatus(): SecureSyncStatus {
    return this.status;
  }

  isSynced(): boolean {
    return this.synced;
  }

  pendingCount(): number {
    return this.pending.length;
  }

  connect(): void {
    if (this.deniedMessage) return;
    this.closedByUser = false;
    this.reconnectAttempt = 0;
    void this.open();
  }

  disconnect(): void {
    this.closedByUser = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.generation += 1;
    this.ws?.close();
    this.ws = null;
    this.failInflightLists('disconnected');
    this.setStatus('disconnected');
  }

  destroy(): void {
    this.disconnect();
    if (this.batchTimer) clearTimeout(this.batchTimer);
    if (this.compactTimer) clearTimeout(this.compactTimer);
    this.doc.off('update', this.onDocUpdate);
    this.awareness?.off('update', this.onAwarenessUpdate);
  }

  private setStatus(s: SecureSyncStatus) {
    if (this.status === s) return;
    this.status = s;
    this.opts.onStatusChange?.(s);
  }

  private failInflightLists(reason: string) {
    for (const i of this.inflight) if (i.kind === 'list') i.reject(new Error(reason));
    this.inflight = this.inflight.filter(i => i.kind !== 'list');
  }

  private async open(): Promise<void> {
    this.setStatus('connecting');
    try {
      await this.prepareKeys();
    } catch (e) {
      this.opts.onWarning?.(`This link's keys could not be loaded: ${String(e)}`);
      this.setStatus('error');
      return;
    }
    if (this.closedByUser) return;

    const generation = ++this.generation;
    const WS = this.opts.WebSocketImpl ?? WebSocket;
    let ws: WebSocket;
    try {
      ws = new WS(roomUrl(this.opts.relayUrl, this.roomId, this.opts.capability.publicKey));
    } catch (e) {
      this.opts.onWarning?.(`The relay address is not usable: ${String(e)}`);
      this.setStatus('error');
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.synced = false;
    this.failInflightLists('reconnected');
    this.inflight = [];
    this.sentCount = 0;
    this.proofSent = false;

    ws.addEventListener('open', () => {
      if (generation !== this.generation) return;
      this.reconnectAttempt = 0;
      this.setStatus('connected');
      // A member room shows nothing, presence included, before the relay
      // has admitted this device; presence goes out on admission (#107).
      if (this.awareness && !this.memberRoom) {
        this.sendAwareness(encodeAwarenessUpdate(this.awareness, [this.awareness.clientID]));
      }
      // Unacknowledged updates are not sent yet: the relay refuses them
      // until this connection has answered its challenge (#101), which is
      // the first message it sends. See S_CHALLENGE in handle().
    });

    ws.addEventListener('message', (ev: MessageEvent) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      const data = new Uint8Array(ev.data);
      this.inbox = this.inbox.then(() => {
        if (generation !== this.generation) return;
        return this.handle(data);
      }).catch(e => console.warn('[secure-sync] message handling failed:', e));
    });

    // 'close' follows every 'error' and owns reconnecting. The listener must
    // exist anyway: the `ws` package throws on an unheard error event.
    ws.addEventListener('error', () => {});

    ws.addEventListener('close', () => {
      if (generation !== this.generation) return;
      this.ws = null;
      this.synced = false;
      this.failInflightLists('connection closed');
      this.setStatus(this.closedByUser ? (this.deniedMessage ? 'error' : 'disconnected') : 'error');
      if (!this.closedByUser) this.scheduleReconnect();
    });
  }

  private scheduleReconnect(delay = Math.min(30000, 1000 * 2 ** this.reconnectAttempt)) {
    this.reconnectAttempt += 1;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      if (!this.closedByUser) void this.open();
    }, delay);
  }

  /** Drops this socket and connects again at once. Everything not yet
   * acknowledged is resent on the new one. */
  private restart() {
    this.generation += 1;
    this.ws?.close();
    this.ws = null;
    this.synced = false;
    this.failInflightLists('reconnecting');
    if (!this.closedByUser) this.scheduleReconnect(50);
  }

  private async handle(data: Uint8Array): Promise<void> {
    const type = data[0];
    switch (type) {
      case S_CHALLENGE: {
        const ws = this.ws;
        if (!ws || ws.readyState !== WS_OPEN || this.proofSent) return;
        const nonce = data.slice(1);
        const generation = this.generation;
        if (this.access) {
          // Member room (#107): everyone answers, with their own key.
          const access = this.access;
          this.outbox = this.outbox.then(async () => {
            const auth = await access.authFrame(nonce);
            if (generation === this.generation && ws.readyState === WS_OPEN) ws.send(auth);
          }).catch(e => console.warn('[secure-sync] could not answer the relay challenge:', e));
          return;
        }
        // Viewers have nothing to prove with and ignore it.
        if (!this.canWrite) return;
        const keys = this.keys!;
        this.proofSent = true;
        // Through the outbox, so the proof is on the wire before any update
        // queued after it; the relay settles it before reading the next frame.
        this.outbox = this.outbox.then(async () => {
          const proof = await sealProof(keys, nonce);
          if (generation === this.generation && ws.readyState === WS_OPEN) ws.send(proof);
        }).catch(e => console.warn('[secure-sync] could not answer the relay challenge:', e));
        // Anything unacknowledged from before goes again, merged. Yjs updates
        // are idempotent, so a frame the relay stored just before the drop is
        // harmless to repeat.
        this.flush();
        return;
      }
      case S_MEMBERS: {
        if (!this.access) return;
        await this.onMembers(data.subarray(1));
        return;
      }
      case S_DENIED: {
        const code = data[1];
        // The relay closes the socket next. Retrying would only be refused
        // again, so this client stops; the session tells the user why.
        const known = this.access?.list?.members.some(m => m.id === this.access?.selfId);
        this.deniedMessage = code === 1 && known ? DENIED_CODES[4] : (DENIED_CODES[code] ?? `Refused by the relay (code ${code}).`);
        this.closedByUser = true;
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.generation += 1;
        this.ws?.close();
        this.ws = null;
        this.synced = false;
        this.failInflightLists(this.deniedMessage);
        this.setStatus('error');
        this.opts.onDenied?.(this.deniedMessage, code);
        return;
      }
      case S_SNAPSHOT: {
        const base = readU32(data, 1);
        const frame = data.subarray(5);
        try {
          const opened = await this.openDoc(frame);
          if (opened.kind !== KIND_SNAPSHOT || opened.upTo !== base) throw new Error('snapshot mismatch');
          Y.applyUpdate(this.doc, opened.plaintext, this);
        } catch {
          this.noteDropped();
          return;
        }
        this.base = base;
        this.applied = Math.max(this.applied, base);
        return;
      }
      case S_ENTRY: {
        const seq = readU32(data, 1);
        await this.applyEntry(seq, data.subarray(5));
        return;
      }
      case S_SYNCED: {
        this.base = readU32(data, 1);
        const head = readU32(data, 5);
        // A relay that lost data (restored from backup, say) can report a
        // head below what this client applied before. Counting from the
        // relay's numbers keeps compaction honest.
        this.applied = head;
        this.synced = true;
        // A relay that predates the challenge (#101) never sends one; it
        // takes updates without a proof, so stop waiting for it. A member
        // room is always on a relay that has one.
        if (!this.proofSent && !this.access) {
          this.proofSent = true;
          this.flush();
        }
        // An empty room while this editor holds content means the relay is
        // new or lost its data. The state restored at startup was taken as
        // already stored, so it would otherwise never reach the relay.
        if (this.canWrite && head === 0 && this.base === 0 && this.pending.length === 0
          && Y.encodeStateVector(this.doc).length > 1) {
          this.pending.push(Y.encodeStateAsUpdate(this.doc));
          this.opts.onPendingChange?.(this.pending);
          this.flush();
        }
        if (!this.everSynced) {
          this.everSynced = true;
          this.opts.onSynced?.();
        }
        this.maybeCompact();
        return;
      }
      case S_AWARENESS: {
        if (!this.awareness) return;
        try {
          if (this.access) {
            // Signed presence (#107): from a current member only, for the
            // awareness clients that member speaks for, under the name the
            // owner gave them.
            const opened = await openMemberFrame(this.roomId, data.subarray(1), this.access.resolver);
            if (opened.kind !== KIND_AWARENESS) return;
            const update = this.access.filterAwareness(opened.signer, opened.plaintext);
            if (update) applyAwarenessUpdate(this.awareness, update, 'remote');
            return;
          }
          const opened = await openFrame(this.keys!, data.subarray(1));
          if (opened.kind !== KIND_AWARENESS) return;
          applyAwarenessUpdate(this.awareness, opened.plaintext, 'remote');
        } catch {
          // A cursor from someone without the keys; ignore.
        }
        return;
      }
      case S_ACK: {
        const seq = readU32(data, 1);
        const done = this.inflight.shift();
        if (!done) return;
        if (done.kind === 'update') {
          this.pending.splice(0, done.count);
          this.sentCount -= done.count;
          this.opts.onPendingChange?.(this.pending);
          if (seq === this.applied) this.applied = seq + 1;
        } else if (done.kind === 'snapshot') {
          this.base = Math.max(this.base, seq);
        } else {
          done.resolve();
        }
        this.maybeCompact();
        return;
      }
      case S_REJECT: {
        const code = data[1];
        const done = this.inflight.shift();
        if (!done) return;
        if (done.kind === 'list') {
          done.reject(new Error(`The relay refused the member list: ${REJECT_CODES[code] ?? `code ${code}`}.`));
          return;
        }
        if (code === REJECT_STALE_EPOCH) {
          // Sealed under the key from before a member was removed (#107).
          // Nothing is lost: reconnect, take the new list, and send it all
          // again under the new key.
          this.restart();
          return;
        }
        if (done.kind === 'update') {
          // Not retried: a refused frame is refused again, and resending it
          // forever would hide the problem. The edits stay in this copy and
          // in the next snapshot this editor sends.
          this.pending.splice(0, done.count);
          this.sentCount -= done.count;
          this.opts.onPendingChange?.(this.pending);
          this.opts.onWarning?.(`The relay refused an edit: ${REJECT_CODES[code] ?? `code ${code}`}.`);
        }
        return;
      }
      default:
        return;
    }
  }

  /** Member rooms (#107): the relay admitted this device, or the list
   * changed. */
  private async onMembers(body: Uint8Array) {
    const access = this.access!;
    let message: { list: string | null; bindings: [] };
    try {
      message = JSON.parse(new TextDecoder().decode(body));
      await access.apply(message);
    } catch (e) {
      this.opts.onWarning?.(`The relay sent a member list that does not check out: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (access.relayBehind && access.isOwner && access.listFrame) {
      // The relay lost the list or serves an older one. The owner's copy is
      // signed and newer, so it goes back.
      void this.publishList(access.listFrame).catch(() => {});
    } else if (access.relayBehind) {
      this.opts.onWarning?.('The relay served an older member list than this device has seen. It was ignored.');
    }
    if (!access.list && access.isOwner) {
      // A new room: its first list, with the first content key. Not awaited:
      // the relay's answer comes through this same inbox. Its S_MEMBERS
      // then admits this client properly.
      const warn = (e: unknown) => this.opts.onWarning?.(
        `Could not set up the member list: ${e instanceof Error ? e.message : String(e)}`,
      );
      if (!this.accepting) {
        this.accepting = true;
        this.changeList(async a => (a.list ? null : { frame: await a.createInitialList(this.opts.ownerLabel ?? 'Owner'), result: true }))
          .catch(warn)
          .finally(() => { this.accepting = false; });
      }
      return;
    }
    if (access.role === 'viewer' && this.pending.length) {
      this.pending = [];
      this.sentCount = 0;
      this.opts.onPendingChange?.(this.pending);
    }
    if (access.list && access.role && !access.ready) {
      this.opts.onWarning?.('The member list holds no key this device can open. Ask the owner to invite you again.');
    }
    this.opts.onMembership?.(access.view(), access.listFrame);
    // Someone took an invite. The owner's client moves them into the list,
    // with the content keys wrapped to their own X25519 key, so the invite
    // secret in their link stops mattering.
    if (access.isOwner && access.bindings.length && !this.accepting) {
      this.accepting = true;
      this.changeList(async a => {
        const frame = await a.acceptPending();
        return frame ? { frame, result: true } : null;
      })
        .catch(() => { /* retried on the next member list */ })
        .finally(() => { this.accepting = false; });
    }
    if (access.ready && !this.proofSent) {
      this.proofSent = true;
      if (this.awareness) this.sendAwareness(encodeAwarenessUpdate(this.awareness, [this.awareness.clientID]));
      this.flush();
    }
  }

  /**
   * Member rooms, owner only: builds a new list from the newest one and
   * publishes it, one change at a time. Two changes built from the same
   * version (accepting a member while the owner creates an invite, say)
   * would otherwise make the relay refuse the second as not newer. Resolves
   * once this client has the published version back from the relay.
   */
  changeList<T>(build: (access: MemberAccess) => Promise<{ frame: Uint8Array; result: T } | null>): Promise<T | null> {
    const run = async (): Promise<T | null> => {
      const access = this.access;
      if (!access) throw new Error('Not a member room.');
      for (let attempt = 0; ; attempt++) {
        const before = access.list?.version ?? 0;
        const built = await build(access);
        if (!built) return null;
        const version = listVersionOf(built.frame);
        try {
          await this.publishList(built.frame);
        } catch (e) {
          // Someone else's change got there first: wait for it, then rebuild.
          if (attempt < 2 && /older member list/.test(String(e))) {
            await this.untilListVersion(before + 1, 3000).catch(() => {});
            continue;
          }
          throw e;
        }
        await this.untilListVersion(version);
        return built.result;
      }
    };
    const p = this.listChain.then(run, run);
    this.listChain = p.catch(() => {});
    return p;
  }

  private async untilListVersion(version: number, ms = 10000): Promise<void> {
    const start = Date.now();
    while ((this.access?.list?.version ?? 0) < version) {
      if (Date.now() - start > ms) throw new Error('The relay did not confirm the change. Try again.');
      await new Promise(r => setTimeout(r, 20));
    }
  }

  /** Member rooms: sends an owner-signed list. Resolves once the relay has
   * stored it. */
  publishList(frame: Uint8Array): Promise<void> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WS_OPEN) return Promise.reject(new Error('Not connected to the relay.'));
    return new Promise<void>((resolve, reject) => {
      this.inflight.push({ kind: 'list', resolve, reject });
      const generation = this.generation;
      this.outbox = this.outbox.then(() => {
        if (generation === this.generation && ws.readyState === WS_OPEN) ws.send(frame);
      });
    });
  }

  private openDoc(frame: Uint8Array): Promise<OpenedFrame> {
    if (this.access) return openMemberFrame(this.roomId, frame, this.access.resolver);
    return openFrame(this.keys!, frame);
  }

  private seal(kind: number, plaintext: Uint8Array, upTo?: number): Promise<Uint8Array> {
    if (this.access) return sealMemberFrame(this.access.sealKeys(), kind, plaintext, upTo);
    return sealFrame(this.keys!, kind, plaintext, upTo);
  }

  private async applyEntry(seq: number, frame: Uint8Array) {
    if (seq < this.applied) return; // already covered by snapshot or replay
    try {
      const opened = await this.openDoc(frame);
      if (opened.kind !== KIND_UPDATE) throw new Error('not an update');
      Y.applyUpdate(this.doc, opened.plaintext, this);
    } catch {
      this.noteDropped();
    }
    this.applied = seq + 1;
    this.maybeCompact();
  }

  private noteDropped() {
    this.dropped += 1;
    if (this.dropped === 1 || this.dropped % 50 === 0) {
      this.opts.onWarning?.(
        `${this.dropped} update(s) failed verification and were ignored. `
        + 'Someone is sending frames without a key allowed to edit this document.',
      );
    }
  }

  private scheduleFlush() {
    if (this.batchTimer) return;
    this.batchTimer = setTimeout(() => {
      this.batchTimer = null;
      this.flush();
    }, this.opts.batchMs ?? 80);
  }

  /** Seals and sends every pending update not yet on the wire, as one frame. */
  private flush() {
    const ws = this.ws;
    if (!ws || ws.readyState !== WS_OPEN || !this.canWrite) return;
    // Before the proof (or admission), the relay would refuse it; the
    // challenge or member handler flushes once that is done.
    if (!this.proofSent) return;
    const count = this.pending.length - this.sentCount;
    if (count <= 0) return;
    const batch = this.pending.slice(this.sentCount);
    this.sentCount += count;
    this.inflight.push({ kind: 'update', count });
    const generation = this.generation;
    this.outbox = this.outbox.then(async () => {
      const update = batch.length === 1 ? batch[0] : Y.mergeUpdates(batch);
      const frame = await this.seal(KIND_UPDATE, update);
      if (generation === this.generation && ws.readyState === WS_OPEN) ws.send(frame);
    }).catch(e => console.warn('[secure-sync] could not send update:', e));
  }

  private sendAwareness(update: Uint8Array) {
    const ws = this.ws;
    if (!ws || ws.readyState !== WS_OPEN) return; // ephemeral: never queued
    if (this.memberRoom && !this.proofSent) return; // not admitted yet (#107)
    const generation = this.generation;
    this.outbox = this.outbox.then(async () => {
      await this.prepareKeys();
      const frame = await this.seal(KIND_AWARENESS, update);
      if (generation === this.generation && ws.readyState === WS_OPEN) ws.send(frame);
    }).catch(() => {});
  }

  private maybeCompact() {
    if (!this.canWrite || !this.synced || this.compactTimer) return;
    if (this.inflight.some(i => i.kind === 'snapshot')) return;
    const threshold = this.opts.compactAfter ?? 400;
    if (this.applied - this.base < threshold) return;
    // Jitter, so several editors who all see the threshold do not all
    // upload a snapshot at once; whoever goes second is rejected as stale.
    this.compactTimer = setTimeout(() => {
      this.compactTimer = null;
      this.sendSnapshot();
    }, Math.random() * 2000);
  }

  private sendSnapshot() {
    const ws = this.ws;
    if (!ws || ws.readyState !== WS_OPEN || !this.synced || !this.proofSent) return;
    const upTo = this.applied;
    if (upTo - this.base < (this.opts.compactAfter ?? 400)) return;
    // The state may include local edits not yet acknowledged. That is fine,
    // since a snapshot only has to cover everything below `upTo`, and those
    // edits arrive again as their own entries.
    const state = Y.encodeStateAsUpdate(this.doc);
    this.inflight.push({ kind: 'snapshot' });
    const generation = this.generation;
    this.outbox = this.outbox.then(async () => {
      const frame = await this.seal(KIND_SNAPSHOT, state, upTo);
      if (generation === this.generation && ws.readyState === WS_OPEN) ws.send(frame);
    }).catch(e => console.warn('[secure-sync] could not send snapshot:', e));
  }
}
