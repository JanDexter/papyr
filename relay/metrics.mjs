// Prometheus metrics for the relay (#112).
//
// GET /metrics serves the text exposition format. It is off unless
// METRICS_TOKEN is set, and then every request must carry
// `Authorization: Bearer <METRICS_TOKEN>`. One scheme, no exceptions: a
// loopback-only mode would not work in a container anyway (Docker's port
// forwarding and Caddy both connect from non-loopback addresses), and an
// "allow from this network" rule is easy to get wrong behind a proxy.
// The bundled Caddyfile also refuses /metrics, so a token leak alone does
// not expose it to the internet.
//
// Nothing here is labelled by room, client address or token: labels are
// fixed, small sets (frame kind, reject reason, HTTP status), so the
// series count stays bounded whatever clients send.

import { promises as fs } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { REJECT } from './frames.mjs';

/** Shorter tokens are refused at start-up: a metrics token guards
 * operational data, and a guessable one guards nothing. */
export const MIN_METRICS_TOKEN_LENGTH = 16;

const KIND_NAMES = ['update', 'awareness', 'snapshot', 'proof'];
const REJECT_NAMES = Object.fromEntries(Object.entries(REJECT).map(([k, v]) => [v, k.toLowerCase()]));

export function frameKindName(kind) {
  return KIND_NAMES[kind] ?? 'other';
}

export function rejectReasonName(code) {
  return REJECT_NAMES[code] ?? 'other';
}

class Counter {
  constructor(name, help, label) {
    this.name = name;
    this.help = help;
    this.label = label;
    this.values = new Map();
  }

  inc(labelValue = '', by = 1) {
    this.values.set(labelValue, (this.values.get(labelValue) ?? 0) + by);
  }

  get(labelValue = '') {
    return this.values.get(labelValue) ?? 0;
  }

  render(out) {
    out.push(`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`);
    if (!this.label) {
      out.push(`${this.name} ${this.get()}`);
      return;
    }
    for (const [v, n] of [...this.values].sort(([a], [b]) => String(a).localeCompare(String(b)))) {
      out.push(`${this.name}{${this.label}="${v}"} ${n}`);
    }
  }
}

function gauge(out, name, help, value) {
  out.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${value}`);
}

/** Rooms with a file on disk. Read at scrape time rather than tracked, so
 * it is right after a restore or a manual cleanup too. */
async function roomsOnDisk(dataDir) {
  const ids = new Set();
  for (const name of await fs.readdir(dataDir).catch(() => [])) {
    const m = /^(.+)\.(snap|log)$/.exec(name);
    if (m) ids.add(m[1]);
  }
  return ids.size;
}

export function createMetrics() {
  const startedAt = Date.now();
  const c = {
    framesReceived: new Counter('papyr_relay_frames_received_total', 'Binary frames received from clients, by frame kind.', 'kind'),
    framesRejected: new Counter('papyr_relay_frames_rejected_total', 'Frames refused by the relay, by reject reason.', 'reason'),
    bytesIn: new Counter('papyr_relay_bytes_received_total', 'Bytes of WebSocket messages received from clients.'),
    bytesOut: new Counter('papyr_relay_bytes_sent_total', 'Bytes of WebSocket messages handed to client sockets.'),
    terminated: new Counter('papyr_relay_connections_terminated_total', 'Connections the relay dropped, by cause (stall, backlog, heartbeat).', 'cause'),
    upgradeRejects: new Counter('papyr_relay_upgrade_rejects_total', 'WebSocket upgrades refused, by HTTP status.', 'status'),
    connections: new Counter('papyr_relay_connections_accepted_total', 'WebSocket connections accepted.'),
  };
  // Label sets that exist from the first scrape, so a rate() over them has
  // a zero to start from instead of a missing series.
  for (const k of [...KIND_NAMES, 'other']) c.framesReceived.inc(k, 0);
  for (const r of Object.values(REJECT_NAMES)) c.framesRejected.inc(r, 0);
  for (const cause of ['stall', 'backlog', 'heartbeat']) c.terminated.inc(cause, 0);

  return {
    counters: c,
    frameReceived(kind, bytes) {
      c.framesReceived.inc(frameKindName(kind));
      c.bytesIn.inc('', bytes);
    },
    frameRejected(code) {
      c.framesRejected.inc(rejectReasonName(code));
    },
    bytesSent(n) {
      c.bytesOut.inc('', n);
    },
    terminated(cause) {
      c.terminated.inc(cause);
    },
    upgradeRejected(status) {
      c.upgradeRejects.inc(String(status));
    },
    connectionAccepted() {
      c.connections.inc();
    },

    /**
     * @param {{ openConnections: number, pendingUpgrades: number,
     *   loadedRooms: number, storedBytes: number, dataDir: string,
     *   maxTotalBytes: number, maxConnections: number }} state
     */
    async render(state) {
      const out = [];
      gauge(out, 'papyr_relay_open_connections', 'Open WebSocket connections.', state.openConnections);
      gauge(out, 'papyr_relay_pending_upgrades', 'Upgrades past the cheap checks, not yet open.', state.pendingUpgrades);
      gauge(out, 'papyr_relay_max_connections', 'MAX_CONNECTIONS.', state.maxConnections);
      gauge(out, 'papyr_relay_loaded_rooms', 'Rooms held in memory (with at least one peer).', state.loadedRooms);
      gauge(out, 'papyr_relay_rooms_on_disk', 'Rooms with a snapshot or log file in DATA_DIR.', await roomsOnDisk(state.dataDir));
      gauge(out, 'papyr_relay_stored_bytes', 'Bytes of room files, as counted against MAX_TOTAL_BYTES.', state.storedBytes);
      gauge(out, 'papyr_relay_max_total_bytes', 'MAX_TOTAL_BYTES.', state.maxTotalBytes);
      for (const counter of Object.values(c)) counter.render(out);
      const mem = process.memoryUsage();
      gauge(out, 'papyr_relay_process_resident_memory_bytes', 'Resident set size of the relay process.', mem.rss);
      gauge(out, 'papyr_relay_process_heap_used_bytes', 'V8 heap in use.', mem.heapUsed);
      gauge(out, 'papyr_relay_process_external_memory_bytes', 'Memory held outside the V8 heap (Buffers: room logs, send queues).', mem.external + (mem.arrayBuffers ?? 0));
      gauge(out, 'papyr_relay_uptime_seconds', 'Seconds since the relay started.', Math.round((Date.now() - startedAt) / 1000));
      return out.join('\n') + '\n';
    },
  };
}

/** Whether `header` (the Authorization value) carries `token`. */
export function metricsAuthorized(header, token) {
  if (!token) return false;
  const m = /^Bearer (.+)$/.exec(String(header ?? ''));
  if (!m) return false;
  const a = Buffer.from(m[1]);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Handles GET /metrics. Returns true when it answered the request.
 * Disabled (no token) answers 404, the same as any unknown path, so a
 * scan cannot tell metrics exist.
 */
export async function serveMetrics(req, res, token, metrics, state) {
  const pathname = req.url.split('?')[0];
  if (pathname !== '/metrics') return false;
  if (!token) {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not Found');
    return true;
  }
  if (!metricsAuthorized(req.headers.authorization, token)) {
    res.writeHead(401, { 'Content-Type': 'text/plain', 'WWW-Authenticate': 'Bearer' }).end('Unauthorized');
    return true;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return true;
  }
  const body = await metrics.render(state());
  res.writeHead(200, {
    'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(req.method === 'HEAD' ? undefined : body);
  return true;
}
