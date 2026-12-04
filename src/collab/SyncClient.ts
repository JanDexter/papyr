import * as Y from 'yjs';
import { Awareness, encodeAwarenessUpdate, applyAwarenessUpdate } from 'y-protocols/awareness';

export type SyncStatus = 'disconnected' | 'connecting' | 'connected' | 'syncing' | 'error';

export interface SyncClientOptions {
  /** Worker base URL, e.g. "http://localhost:8787" or "https://papyr-sync.<subdomain>.workers.dev" */
  serverUrl: string;
  roomId: string;
  token: string;
  doc: Y.Doc;
  /** Optional awareness instance for cursor/presence sharing. */
  awareness?: Awareness;
  onStatusChange?: (status: SyncStatus) => void;
  onPendingChange?: (count: number) => void;
}

/** y-protocols message type prefix bytes. */
const MSG_AWARENESS = 1;

/**
 * Connects one Y.Doc to a SyncRoom over WebSocket: relays local updates out,
 * applies remote updates in, and reconnects with backoff on drop. The room
 * only ever sees opaque update bytes — this class owns all Yjs semantics.
 *
 * When an Awareness instance is provided, local awareness changes are broadcast
 * with a MSG_AWARENESS prefix byte, and incoming awareness frames are decoded
 * and applied. Awareness messages are NOT persisted by the room.
 *
 * Offline queue: when the WebSocket is disconnected, local Y.Doc updates are
 * buffered. On reconnect they are replayed after the initial state sync. The
 * pending count is exposed via onPendingChange for UI indicators.
 */
export class SyncClient {
  private ws: WebSocket | null = null;
  private readonly doc: Y.Doc;
  private readonly awareness: Awareness | null;
  private readonly options: SyncClientOptions;
  private status: SyncStatus = 'disconnected';
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closedByUser = true;

  /** Buffered updates accumulated while offline. */
  private offlineQueue: Uint8Array[] = [];

  private readonly updateHandler = (update: Uint8Array, origin: unknown) => {
    if (origin === this) return; // don't echo back updates that came from the network
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(update);
    } else {
      // Buffer for replay on reconnect
      this.offlineQueue.push(update);
      this.options.onPendingChange?.(this.offlineQueue.length);
    }
  };

  private readonly awarenessHandler = (changes: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
    if (origin === 'remote') return;
    if (!this.awareness) return;
    const changedClients = [...changes.added, ...changes.updated, ...changes.removed];
    if (changedClients.length === 0) return;
    const encoded = encodeAwarenessUpdate(this.awareness, changedClients);
    // Prefix with MSG_AWARENESS byte
    const msg = new Uint8Array(1 + encoded.length);
    msg[0] = MSG_AWARENESS;
    msg.set(encoded, 1);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(msg);
    }
    // Awareness is ephemeral — do NOT queue for offline replay
  };

  constructor(options: SyncClientOptions) {
    this.options = options;
    this.doc = options.doc;
    this.awareness = options.awareness ?? null;
    this.doc.on('update', this.updateHandler);
    if (this.awareness) {
      this.awareness.on('update', this.awarenessHandler);
    }
  }

  connect(): void {
    this.closedByUser = false;
    this.reconnectAttempt = 0;
    this.open();
  }

  disconnect(): void {
    this.closedByUser = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ws?.close();
    this.ws = null;
    this.setStatus('disconnected');
  }

  destroy(): void {
    this.disconnect();
    this.doc.off('update', this.updateHandler);
    if (this.awareness) {
      this.awareness.off('update', this.awarenessHandler);
    }
  }

  getStatus(): SyncStatus {
    return this.status;
  }

  getPendingCount(): number {
    return this.offlineQueue.length;
  }

  private open(): void {
    this.setStatus('connecting');
    const base = this.options.serverUrl.replace(/^http/, 'ws').replace(/\/$/, '');
    const url = `${base}/rooms/${encodeURIComponent(this.options.roomId)}/connect?token=${encodeURIComponent(this.options.token)}`;

    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.addEventListener('open', () => {
      this.reconnectAttempt = 0;

      // Replay offline queue first
      if (this.offlineQueue.length > 0) {
        this.setStatus('syncing');
        for (const update of this.offlineQueue) {
          ws.send(update);
        }
        this.offlineQueue = [];
        this.options.onPendingChange?.(0);
      }

      // Send full local state on (re)connect so the room catches up on
      // anything created while we were offline, same as any other update.
      this.send(Y.encodeStateAsUpdate(this.doc));
      this.setStatus('connected');

      // Broadcast current awareness state to new peers
      if (this.awareness) {
        const encoded = encodeAwarenessUpdate(this.awareness, [this.awareness.clientID]);
        const msg = new Uint8Array(1 + encoded.length);
        msg[0] = MSG_AWARENESS;
        msg.set(encoded, 1);
        ws.send(msg);
      }
    });

    ws.addEventListener('message', (ev) => {
      const data = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : null;
      if (!data || data.length === 0) return;

      const msgType = data[0];

      if (msgType === MSG_AWARENESS && this.awareness) {
        // Awareness message: strip prefix byte and apply
        const payload = data.slice(1);
        applyAwarenessUpdate(this.awareness, payload, 'remote');
        return;
      }

      // Anything else is treated as a raw Yjs doc update (backward compat
      // with the existing room which stores raw updates without prefix).
      Y.applyUpdate(this.doc, data, this);
    });

    ws.addEventListener('close', () => {
      this.ws = null;
      if (this.closedByUser) {
        this.setStatus('disconnected');
        return;
      }
      this.setStatus('disconnected');
      this.scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      // 'close' fires immediately after; that branch owns reconnect scheduling.
    });
  }

  private scheduleReconnect(): void {
    const delay = Math.min(30000, 1000 * 2 ** this.reconnectAttempt);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      if (!this.closedByUser) this.open();
    }, delay);
  }

  private send(update: Uint8Array): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(update);
    } else {
      this.offlineQueue.push(update);
      this.options.onPendingChange?.(this.offlineQueue.length);
    }
  }

  private setStatus(status: SyncStatus): void {
    this.status = status;
    this.options.onStatusChange?.(status);
  }
}
