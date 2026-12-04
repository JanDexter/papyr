// Papyr relay: a self-hostable, end-to-end encrypted sync relay (#92).
//
// It forwards and stores frames it cannot read. It checks that the key a
// client presents belongs to the room and that document frames are signed
// by it (see frames.mjs). It stores the ciphertext log and replays it to
// late joiners. Optionally it serves the web build, so one process is a
// complete Papyr install.
//
//   node relay/server.mjs            # configuration via environment, see README
//
// WebSocket:  /rooms/<roomId>?pk=<base64url public key>[&t=<access token>]

import http from 'node:http';
import { promises as fs, createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createGzip } from 'node:zlib';
import { WebSocketServer } from 'ws';
import {
  KIND_AWARENESS, KIND_PROOF, KIND_SNAPSHOT, KIND_UPDATE, NONCE_BYTES, REJECT,
  S_ACK, S_AWARENESS, S_CHALLENGE, S_ENTRY, S_REJECT, S_SNAPSHOT, S_SYNCED,
  checkFrame, checkProof, u32, verifyKeyForRoom,
} from './frames.mjs';
import {
  DENIED, KIND_AUTH, KIND_LIST, REJECT_V2, S_DENIED,
  admit, checkAuth, checkList, checkMemberFrame, currentRole, memberRoomKey, membersMessage, withBinding,
} from './members.mjs';
import { RoomFullError, RoomStore, StaleSnapshotError } from './store.mjs';
import { createLogger, parseLevel, roomTag } from './log.mjs';
import { MIN_METRICS_TOKEN_LENGTH, createMetrics, serveMetrics } from './metrics.mjs';

const MiB = 1024 * 1024;

export function configFromEnv(env = process.env) {
  const num = (name, fallback) => {
    const v = env[name];
    if (v === undefined || v === '') return fallback;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
    return n;
  };
  const maxRoomBytes = num('MAX_ROOM_BYTES', 128 * MiB);
  const maxSnapshotBytes = num('MAX_SNAPSHOT_BYTES', 16 * MiB);
  // Operations (#112): /metrics exists only with a token, and a short one
  // is refused rather than silently guarding nothing.
  const metricsToken = env.METRICS_TOKEN || '';
  if (metricsToken && metricsToken.length < MIN_METRICS_TOKEN_LENGTH) {
    throw new Error(`METRICS_TOKEN must be at least ${MIN_METRICS_TOKEN_LENGTH} characters`);
  }
  return {
    host: env.HOST || '0.0.0.0',
    port: num('PORT', 8787),
    dataDir: env.DATA_DIR || path.resolve('relay-data'),
    staticDir: env.STATIC_DIR || '',
    accessToken: env.RELAY_ACCESS_TOKEN || '',
    allowedOrigins: (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
    maxUpdateBytes: num('MAX_UPDATE_BYTES', 1 * MiB),
    maxSnapshotBytes,
    maxAwarenessBytes: num('MAX_AWARENESS_BYTES', 64 * 1024),
    // A member list holds every member's wrapped keys (#107).
    maxListBytes: num('MAX_LIST_BYTES', 256 * 1024),
    // How long a connection to a member room may take to identify itself.
    authTimeoutMs: 10000,
    maxRoomBytes,
    maxTotalBytes: num('MAX_TOTAL_BYTES', 4096 * MiB),
    maxPeersPerRoom: num('MAX_PEERS_PER_ROOM', 64),
    maxConnections: num('MAX_CONNECTIONS', 1000),
    // 0 turns the per-IP cap off (#101).
    maxConnectionsPerIp: num('MAX_CONNECTIONS_PER_IP', 32),
    // Only behind a proxy that appends the client address to
    // X-Forwarded-For (the bundled Caddy does). Anywhere else the header is
    // the client's to write, so trusting it would void the per-IP cap.
    trustProxy: /^(1|true|yes|on)$/i.test(env.TRUST_PROXY || ''),
    messagesPerSecond: num('MESSAGES_PER_SECOND', 60),
    // Send queue per connection (#101), not environment settings. Below the
    // high-water mark frames are handed to the socket; above it they wait
    // as references. A peer whose socket makes no progress for
    // `sendStallMs`, or whose queue passes `maxBacklogBytes`, is dropped.
    // The backlog cap leaves room for replaying a full room plus a
    // snapshot, which a slow but working peer must be able to receive.
    sendHighWaterBytes: 1 * MiB,
    sendStallMs: 30000,
    maxBacklogBytes: maxRoomBytes + 2 * maxSnapshotBytes,
    metricsToken,
    logLevel: parseLevel(env.LOG_LEVEL),
    // Client addresses are personal data in many jurisdictions; they are
    // logged only when the operator asks for them (#112).
    logClientIp: /^(1|true|yes|on)$/i.test(env.LOG_CLIENT_IP || ''),
  };
}

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * Types worth gzipping on the way out (#35). The in-browser TeX engine's
 * files are the reason: the LaTeX format is 13.9 MB and the engine's
 * WebAssembly 1.8 MB, which gzip takes to 3.1 and 0.6 MB, and each TeX
 * package file is a small text file. Images and fonts the bundle ships are
 * already compressed and are left alone.
 */
const GZIP_TYPES = new Set([
  '.html', '.js', '.mjs', '.css', '.json', '.svg', '.txt', '.map', '.wasm',
  '.fmt', '.pfb', '.tfm', '.sty', '.cls', '.clo', '.def', '.fd', '.cfg', '.tex', '.bst', '.bib', '.enc', '.ldf',
]);

/**
 * Headers for everything the relay serves from the web build (#99).
 *
 * Secure-link keys live in the page, so injected script would mean stolen
 * keys: only this origin's own files may run, plus WebAssembly (papyr-core).
 * connect-src stays open to any ws/http(s) host because the relay and the
 * local AI server are addresses the user types in; the self-hosted E2E run
 * checks that nothing is contacted by default. Fonts are bundled, so no
 * third-party style or font host is allowed.
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' blob: data: ws: wss: http: https:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const SECURITY_HEADERS = {
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
};

function sameToken(given, expected) {
  const a = Buffer.from(String(given ?? ''));
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function serveStatic(staticDir, req, res) {
  const url = new URL(req.url, 'http://x');
  let rel;
  try {
    rel = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  // Dotfiles (.env, .git/, editor backups) are never part of the web build,
  // and a deploy that leaves one in STATIC_DIR must not publish it (#101).
  if (rel.split(/[\\/]/).some((segment) => segment.startsWith('.'))) {
    res.writeHead(404).end();
    return;
  }
  const root = path.resolve(staticDir);
  let file = path.resolve(root, '.' + rel);
  // Path traversal: anything resolving outside the build is not served.
  if (file !== root && !file.startsWith(root + path.sep)) {
    res.writeHead(404).end();
    return;
  }
  let stat = await fs.stat(file).catch(() => null);
  if (!stat || stat.isDirectory()) {
    // Single-page app: unknown paths without an extension get index.html,
    // so /s#… and /p/<id> load the app.
    if (path.extname(rel) && !stat) {
      res.writeHead(404).end();
      return;
    }
    file = path.join(root, 'index.html');
    stat = await fs.stat(file).catch(() => null);
    if (!stat) {
      res.writeHead(404).end();
      return;
    }
  }
  const ext = path.extname(file).toLowerCase();
  // A validator, so `no-cache` means "ask, and get a 304" rather than
  // "download again": the TeX engine and its tree are megabytes (#35).
  const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const headers = {
    'Content-Type': CONTENT_TYPES[ext] || 'application/octet-stream',
    ...SECURITY_HEADERS,
    ETag: etag,
    Vary: 'Accept-Encoding',
    'Cache-Control': rel.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
  };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers).end();
    return;
  }
  const gzip = GZIP_TYPES.has(ext) && stat.size > 1024
    && String(req.headers['accept-encoding'] || '').includes('gzip');
  if (gzip) headers['Content-Encoding'] = 'gzip';
  else headers['Content-Length'] = stat.size;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  // The file can vanish or become unreadable between stat and open; an
  // unheard stream error would crash the relay (#101).
  const stream = createReadStream(file);
  stream.on('error', () => res.destroy());
  if (gzip) {
    // Level 6 is the default's speed/size trade; a 14 MB format is sent
    // once per browser, then served from its IndexedDB cache.
    const z = createGzip({ level: 6 });
    z.on('error', () => res.destroy());
    stream.pipe(z).pipe(res);
  } else {
    stream.pipe(res);
  }
}

/** How often a connection with queued frames checks whether its socket
 * has drained. */
const DRAIN_POLL_MS = 20;

/**
 * Per-connection send queue (#101). ws.send() never refuses: it buffers in
 * memory for as long as the peer does not read. With the whole room
 * replayed to every joiner and every edit broadcast to every peer, a few
 * peers that never read made the relay hold gigabytes. Here frames wait as
 * references to buffers the room holds anyway (an item is a Buffer, or an
 * array of Buffers sent as one message and joined only when written), and
 * go to the socket only while its buffer is below the high-water mark.
 * Order is kept: the client matches acks and rejects to its frames in
 * order.
 */
function sendQueue(ws, config, metrics) {
  const queue = [];
  let queued = 0;
  let timer = null;
  let lastProgress = Date.now();
  let lastBuffered = 0;
  const size = (item) => (Array.isArray(item) ? item.reduce((n, b) => n + b.length, 0) : item.length);

  const stop = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    queue.length = 0;
    queued = 0;
  };
  const drop = (cause) => {
    metrics?.terminated(cause);
    stop();
    ws.terminate();
  };

  function pump() {
    timer = null;
    if (ws.readyState !== ws.OPEN) return stop();
    const now = Date.now();
    // Progress is the socket draining, or a frame handed to it.
    if (ws.bufferedAmount < lastBuffered) lastProgress = now;
    while (queue.length && ws.bufferedAmount < config.sendHighWaterBytes) {
      const item = queue.shift();
      queued -= size(item);
      metrics?.bytesSent(size(item));
      ws.send(Array.isArray(item) ? Buffer.concat(item) : item);
      lastProgress = now;
    }
    lastBuffered = ws.bufferedAmount;
    if (!queue.length) return;
    if (now - lastProgress > config.sendStallMs) return drop('stall');
    timer = setTimeout(pump, DRAIN_POLL_MS);
  }

  return {
    push(item) {
      if (ws.readyState !== ws.OPEN) return;
      queue.push(item);
      queued += size(item);
      if (queued > config.maxBacklogBytes) return drop('backlog');
      if (!timer) pump();
    },
    /** Frames are waiting, so anything optional (awareness) is skipped. */
    get backedUp() {
      return queue.length > 0 || ws.bufferedAmount >= config.sendHighWaterBytes;
    },
    stop,
  };
}

/** [type][n u32], the head of most relay messages. */
function header(type, n) {
  const b = Buffer.alloc(5);
  b[0] = type;
  b.writeUInt32BE(n >>> 0, 1);
  return b;
}

/** Token bucket per connection: `rate` messages per second, burst of 2×. */
function rateLimiter(rate) {
  if (!rate) return () => true;
  let tokens = rate * 2;
  let last = Date.now();
  return () => {
    const now = Date.now();
    tokens = Math.min(rate * 2, tokens + ((now - last) / 1000) * rate);
    last = now;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
}

export async function createRelay(config) {
  // Logs and metrics (#112). Both tokens are handed to the logger so they
  // are scrubbed even if one ever reaches a message by accident.
  const log = config.logger ?? createLogger({
    level: config.logLevel ?? 'info',
    secrets: [config.accessToken, config.metricsToken],
    write: config.logWrite,
  });
  const metrics = createMetrics();
  const store = new RoomStore({ ...config, log });
  await store.init();

  const server = http.createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok');
      return;
    }
    if (req.url === '/metrics' || req.url.startsWith('/metrics?')) {
      serveMetrics(req, res, config.metricsToken, metrics, () => ({
        openConnections: wss.clients.size,
        pendingUpgrades,
        loadedRooms: store.rooms.size,
        storedBytes: store.totalBytes,
        dataDir: config.dataDir,
        maxTotalBytes: config.maxTotalBytes,
        maxConnections: config.maxConnections,
      })).catch((e) => {
        log.error('metrics failed', { event: 'metrics_error', err: e });
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      return;
    }
    if (config.staticDir && (req.method === 'GET' || req.method === 'HEAD')) {
      serveStatic(config.staticDir, req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Papyr relay');
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: config.maxSnapshotBytes });

  // Upgrades past the cheap checks but not yet handed to ws. They count
  // toward MAX_CONNECTIONS (#101): wss.clients only grows after the awaits
  // below, so checking it alone let a burst of upgrades overshoot the cap.
  let pendingUpgrades = 0;
  /** Open and pending connections per client address (#101). */
  const perIp = new Map();

  const clientIp = (req, socket) => {
    if (config.trustProxy) {
      // The proxy appends the address it saw, so only the right-most entry
      // is not the client's own writing.
      const xff = [].concat(req.headers['x-forwarded-for'] ?? []).join(',');
      const last = xff.split(',').map((s) => s.trim()).filter(Boolean).pop();
      if (last) return last;
    }
    return socket.remoteAddress ?? '';
  };

  server.on('upgrade', async (req, socket, head) => {
    // Until ws.handleUpgrade adds its own, nothing listens for errors on
    // this socket, and a client resetting it during the awaits below was an
    // uncaught ECONNRESET that killed the relay (#101).
    socket.on('error', () => {});
    let tag = null;
    const reject = (code, text, reason) => {
      // Counted and logged without the URL: its query holds the access
      // token and the room's public key (#112).
      metrics.upgradeRejected(code);
      const fields = { event: 'upgrade_rejected', status: code, reason };
      if (tag) fields.room = tag;
      if (config.logClientIp) fields.ip = clientIp(req, socket);
      if (code >= 500) log.warn('upgrade rejected', fields);
      else log.info('upgrade rejected', fields);
      // The socket may already be gone (reset by the client).
      if (!socket.destroyed && socket.writable) {
        socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`);
      }
      socket.destroy();
    };

    // Everything this upgrade holds is released once, when its socket
    // closes, however it ends: refused, reset, or aborted inside
    // ws.handleUpgrade, which can drop the socket without calling back
    // (bad Sec-WebSocket-Version, a socket no longer readable). That case
    // used to leave room.joining raised and the room loaded for good (#101).
    let ip = null;
    let pending = false;
    let room = null;
    let handedOver = false;
    let closed = false;
    const endPending = () => {
      if (!pending) return;
      pending = false;
      pendingUpgrades -= 1;
    };
    socket.once('close', () => {
      closed = true;
      endPending();
      if (room && !handedOver) store.abandon(room);
      room = null;
      if (ip !== null) {
        const n = (perIp.get(ip) ?? 1) - 1;
        if (n > 0) perIp.set(ip, n);
        else perIp.delete(ip);
      }
    });

    try {
      const url = new URL(req.url, 'http://x');
      const m = /^\/rooms\/([A-Za-z0-9_-]{43})$/.exec(url.pathname);
      if (!m) return reject(404, 'Not Found', 'not_found');
      tag = roomTag(m[1]);
      if (config.accessToken && !sameToken(url.searchParams.get('t'), config.accessToken)) {
        return reject(401, 'Unauthorized', 'bad_token');
      }
      const origin = req.headers.origin;
      if (config.allowedOrigins.length && origin && !config.allowedOrigins.includes(origin)) {
        return reject(403, 'Forbidden', 'origin');
      }
      if (closed) return;
      if (wss.clients.size + pendingUpgrades >= config.maxConnections) return reject(503, 'Service Unavailable', 'max_connections');
      const addr = clientIp(req, socket);
      if (config.maxConnectionsPerIp && (perIp.get(addr) ?? 0) >= config.maxConnectionsPerIp) {
        return reject(429, 'Too Many Requests', 'per_ip');
      }
      ip = addr;
      perIp.set(addr, (perIp.get(addr) ?? 0) + 1);
      pending = true;
      pendingUpgrades += 1;

      const roomId = m[1];
      const pk = url.searchParams.get('pk');
      // A legacy room (#92) or a member room (#107): the room id is the
      // key hashed under one domain or the other, never both.
      const verifyKey = await verifyKeyForRoom(roomId, pk);
      const owner = verifyKey ? null : await memberRoomKey(roomId, pk);
      if (!verifyKey && !owner) return reject(403, 'Forbidden', 'bad_key');
      const opened = await store.open(roomId);
      if (closed) {
        store.abandon(opened);
        return;
      }
      room = opened;
      // Refused here, the room is released by the close handler above.
      if (room.peers.size >= config.maxPeersPerRoom) return reject(503, 'Service Unavailable', 'room_full');
      wss.handleUpgrade(req, socket, head, (ws) => {
        handedOver = true;
        endPending();
        if (owner) onMemberConnection(ws, opened, owner);
        else onConnection(ws, opened, verifyKey);
      });
    } catch (e) {
      log.error('upgrade failed', { event: 'upgrade_error', room: tag ?? undefined, err: e });
      reject(500, 'Internal Server Error', 'error');
    }
  });

  /** Stores a checked update or snapshot and answers its sender. The same
   * for legacy and member rooms. */
  async function storeDocFrame(room, checked, frame, send, rejectFrame, broadcast) {
    if (checked.kind === KIND_UPDATE) {
      let seq;
      try {
        seq = await room.append(frame);
      } catch (e) {
        if (e instanceof RoomFullError) return rejectFrame(REJECT.ROOM_FULL);
        throw e;
      }
      send(header(S_ACK, seq));
      // One stored buffer, referenced from every peer's queue.
      broadcast([header(S_ENTRY, seq), room.entries[seq - room.base]], false);
      return;
    }
    try {
      await room.compact(checked.upTo, frame);
    } catch (e) {
      if (e instanceof StaleSnapshotError) return rejectFrame(REJECT.STALE_SNAPSHOT);
      if (e instanceof RoomFullError) return rejectFrame(REJECT.ROOM_FULL);
      throw e;
    }
    send(header(S_ACK, checked.upTo));
  }

  /** Queues `item` for every peer in the room but `except`. Never waits on
   * a slow one; awareness (`optional`) skips a peer that is behind. */
  function broadcastTo(room, except, item, optional) {
    for (const peer of room.peers) {
      if (peer === except || peer.readyState !== peer.OPEN) continue;
      if (optional && peer.relayOut.backedUp) continue;
      peer.relayOut.push(item);
    }
  }

  /**
   * After a new member list (#107): everyone it no longer admits is told
   * and disconnected now, not at their next reconnect, and everyone else
   * gets the new list (and so the new key epoch).
   */
  function enforceMembership(room, ownerId) {
    const message = membersMessage(room.membership);
    for (const peer of [...room.peers]) {
      if (!peer.member) continue;
      const role = currentRole(room.membership, ownerId, peer.member.id);
      if (!role) {
        peer.revoked = true;
        room.peers.delete(peer);
        peer.relayOut.push(Buffer.from([S_DENIED, DENIED.REMOVED]));
        peer.close(4403, 'removed');
        continue;
      }
      peer.member.role = role;
      peer.relayOut.push(message);
    }
  }

  /**
   * A connection to a member room (#107). Nothing of the room is sent until
   * the client has signed the challenge with a key the member list admits:
   * no replay, no presence, no list. Writes then have to be signed by that
   * same key, so neither a stranger nor a viewer replaying an editor's
   * frames gets anything stored.
   */
  function onMemberConnection(ws, room, owner) {
    metrics.connectionAccepted();
    const tag = roomTag(room.roomId);
    log.debug('connection opened', { event: 'connection_open', room: tag, members: true });
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    const allow = rateLimiter(config.messagesPerSecond);
    const out = sendQueue(ws, config, metrics);
    ws.relayOut = out;
    const send = (item) => out.push(item);
    const nonce = randomBytes(NONCE_BYTES);
    let member = null;
    let authSeen = false;
    // store.open counted this connection as joining the room; that ends at
    // admission or close, whichever is first.
    let joining = true;
    const stopJoining = () => {
      if (!joining) return;
      joining = false;
      room.joining -= 1;
    };
    const deny = (code) => {
      send(Buffer.from([S_DENIED, code]));
      ws.close(4403, 'denied');
    };
    const authTimer = setTimeout(() => { if (!member) deny(DENIED.TIMEOUT); }, config.authTimeoutMs);
    send(Buffer.concat([Buffer.from([S_CHALLENGE]), nonce]));

    ws.on('message', (data, isBinary) => {
      if (!isBinary || ws.revoked) return;
      const frame = Buffer.isBuffer(data) ? data : Buffer.concat(data);
      const kind = frame.length > 1 ? frame[1] : -1;
      metrics.frameReceived(kind, frame.length);
      const rejectFrame = (code) => {
        metrics.frameRejected(code);
        if (kind !== KIND_AWARENESS) send(Buffer.from([S_REJECT, code]));
      };

      if (kind === KIND_AUTH && frame[0] === 2) {
        // One attempt per connection, outside the rate limit.
        if (authSeen) return;
        authSeen = true;
        room.run(async () => {
          if (ws.readyState !== ws.OPEN) return;
          const auth = await checkAuth(room.roomId, nonce, frame);
          if (!auth) return deny(DENIED.BAD_AUTH);
          const result = await admit(room.membership, room.roomId, owner.ownerId, auth, Date.now());
          if (result.denied) return deny(result.denied);
          if (result.binding) {
            await room.saveMembership(withBinding(room.membership, result.binding));
          }
          clearTimeout(authTimer);
          member = { id: auth.who, role: result.role, verifyKey: auth.verifyKey };
          ws.member = member;
          const list = membersMessage(room.membership);
          send(list);
          // The owner learns at once that an invite was taken.
          if (result.binding) broadcastTo(room, ws, list, false);
          if (room.snapshot) send([header(S_SNAPSHOT, room.base), room.snapshot]);
          room.entries.forEach((entry, i) => send([header(S_ENTRY, room.base + i), entry]));
          send(Buffer.concat([header(S_SYNCED, room.base), u32(room.head)]));
          stopJoining();
          if (ws.readyState === ws.OPEN) room.peers.add(ws);
          else store.maybeUnload(room);
        }).catch((e) => {
          log.error('member auth failed', { event: 'auth_error', room: tag, err: e });
          deny(DENIED.BAD_AUTH);
        });
        return;
      }

      if (!allow()) return void room.run(() => rejectFrame(REJECT.RATE_LIMITED));
      if (!member) return void room.run(() => rejectFrame(REJECT.NOT_EDITOR));
      const limit = kind === KIND_LIST ? config.maxListBytes
        : kind === KIND_AWARENESS ? config.maxAwarenessBytes
          : kind === KIND_SNAPSHOT ? config.maxSnapshotBytes
            : config.maxUpdateBytes;
      if (frame.length > limit) return void room.run(() => rejectFrame(REJECT.TOO_LARGE));

      room.run(async () => {
        if (ws.revoked) return;
        if (kind === KIND_LIST) {
          if (member.role !== 'owner') return rejectFrame(REJECT.NOT_EDITOR);
          const list = await checkList(room.roomId, owner.verifyKey, frame);
          if (!list) return rejectFrame(REJECT_V2.BAD_LIST);
          const current = room.membership.list;
          // No rollback: an older list, even one the owner really signed,
          // would let back in someone the owner has since removed.
          if (current && (list.version <= current.version || list.epoch < current.epoch)) {
            return rejectFrame(REJECT_V2.STALE_LIST);
          }
          const bindings = room.membership.bindings.filter((b) => list.invites.some((i) => i.id === b.invite));
          try {
            await room.saveMembership({ ...room.membership, listFrame: Buffer.from(frame), list, bindings });
          } catch (e) {
            if (e instanceof RoomFullError) return rejectFrame(REJECT.ROOM_FULL);
            throw e;
          }
          send(header(S_ACK, list.version));
          enforceMembership(room, owner.ownerId);
          return;
        }

        const checked = await checkMemberFrame(
          room.roomId, member.verifyKey, member.id, frame, REJECT.MALFORMED, REJECT.BAD_SIGNATURE,
        );
        if (checked.error) return rejectFrame(checked.error);
        const list = room.membership.list;
        if (!list) return rejectFrame(REJECT_V2.BAD_LIST);
        // Only the current epoch: a frame under an older key could be read
        // by whoever was removed when the key changed.
        if (checked.epoch !== list.epoch) return rejectFrame(REJECT_V2.STALE_EPOCH);
        if (checked.kind === KIND_AWARENESS) {
          broadcastTo(room, ws, Buffer.concat([Buffer.from([S_AWARENESS]), frame]), true);
          return;
        }
        if (member.role !== 'owner' && member.role !== 'editor') return rejectFrame(REJECT.NOT_EDITOR);
        await storeDocFrame(room, checked, frame, send, rejectFrame, (item, optional) => broadcastTo(room, ws, item, optional));
      }).catch((e) => {
        log.error('frame handling failed', { event: 'frame_error', room: tag, err: e });
        rejectFrame(REJECT.MALFORMED);
      });
    });

    ws.on('close', () => {
      log.debug('connection closed', { event: 'connection_close', room: tag });
      clearTimeout(authTimer);
      out.stop();
      room.peers.delete(ws);
      stopJoining();
      store.maybeUnload(room);
    });
    ws.on('error', () => {});
  }

  function onConnection(ws, room, verifyKey) {
    metrics.connectionAccepted();
    const tag = roomTag(room.roomId);
    log.debug('connection opened', { event: 'connection_open', room: tag });
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    const allow = rateLimiter(config.messagesPerSecond);
    const out = sendQueue(ws, config, metrics);
    ws.relayOut = out;
    const send = (item) => out.push(item);

    // Editor proof (#101). A valid signature shows a frame was made by an
    // editor, not that this connection is one: a viewer sees every signed
    // frame and could send it again, and it would be stored again. The
    // challenge goes first, before the replay, so an editor's proof reaches
    // the room chain ahead of any update it has waiting.
    const nonce = randomBytes(NONCE_BYTES);
    let writer = false;
    let proofSeen = false;
    send(Buffer.concat([Buffer.from([S_CHALLENGE]), nonce]));

    // Replay inside the room's chain, so no append can land between the
    // replay and joining the peer set (it would be missed or sent twice).
    // Queued as references to the room's buffers, not copies (#101).
    room.run(() => {
      if (room.snapshot) send([header(S_SNAPSHOT, room.base), room.snapshot]);
      room.entries.forEach((entry, i) => send([header(S_ENTRY, room.base + i), entry]));
      send(Buffer.concat([header(S_SYNCED, room.base), u32(room.head)]));
      room.joining -= 1;
      // A socket that closed while queued must not be added, or the room
      // would never unload.
      if (ws.readyState === ws.OPEN) room.peers.add(ws);
      else store.maybeUnload(room);
    });

    /** Queues `item` for every other peer. Never waits on a slow one. */
    const broadcast = (item, optional) => {
      for (const peer of room.peers) {
        if (peer === ws || peer.readyState !== peer.OPEN) continue;
        // Awareness is ephemeral: a peer that is behind skips it rather
        // than queueing cursors it would show late anyway.
        if (optional && peer.relayOut.backedUp) continue;
        peer.relayOut.push(item);
      }
    };

    ws.on('message', (data, isBinary) => {
      if (!isBinary) return;
      const frame = Buffer.isBuffer(data) ? data : Buffer.concat(data);
      const kind = frame.length > 1 ? frame[1] : -1;
      metrics.frameReceived(kind, frame.length);
      if (kind === KIND_PROOF) {
        // One attempt per connection, outside the rate limit so an editor's
        // proof is never dropped; later ones are ignored unverified. Through
        // the room chain, so it is settled before this connection's next
        // frame is checked. No reply: the client does not count the proof
        // among the frames it expects answers for.
        if (proofSeen) return;
        proofSeen = true;
        room.run(async () => {
          writer = await checkProof(room.roomId, verifyKey, nonce, frame);
        });
        return;
      }
      const rejectFrame = (code) => {
        metrics.frameRejected(code);
        // Awareness is fire-and-forget; only document frames get a reply,
        // since the sender is waiting on one per frame, in order.
        if (kind !== KIND_AWARENESS) send(Buffer.from([S_REJECT, code]));
      };
      // Early refusals still go through the room chain: the client matches
      // replies to its frames in order, so a refusal sent straight away
      // would overtake the ack of an earlier frame still being verified.
      if (!allow()) return void room.run(() => rejectFrame(REJECT.RATE_LIMITED));
      const limit = kind === KIND_AWARENESS ? config.maxAwarenessBytes
        : kind === KIND_SNAPSHOT ? config.maxSnapshotBytes
          : config.maxUpdateBytes;
      if (frame.length > limit) return void room.run(() => rejectFrame(REJECT.TOO_LARGE));

      room.run(async () => {
        const checked = await checkFrame(room.roomId, verifyKey, frame);
        if (checked.error) return rejectFrame(checked.error);

        if (checked.kind === KIND_AWARENESS) {
          broadcast(Buffer.concat([Buffer.from([S_AWARENESS]), frame]), true);
          return;
        }

        // Correctly signed, but from a connection that has not proven it
        // holds the signing key: a viewer replaying an editor's frame (#101).
        if (!writer) return rejectFrame(REJECT.NOT_EDITOR);

        await storeDocFrame(room, checked, frame, send, rejectFrame, broadcast);
      }).catch((e) => {
        log.error('frame handling failed', { event: 'frame_error', room: tag, err: e });
        rejectFrame(REJECT.MALFORMED);
      });
    });

    ws.on('close', () => {
      log.debug('connection closed', { event: 'connection_close', room: tag });
      out.stop();
      room.peers.delete(ws);
      store.maybeUnload(room);
    });
    ws.on('error', () => {});
  }

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        metrics.terminated('heartbeat');
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000);
  heartbeat.unref();

  await new Promise((resolve) => server.listen(config.port, config.host, resolve));

  return {
    server,
    store,
    metrics,
    log,
    get port() {
      return server.address().port;
    },
    async close() {
      clearInterval(heartbeat);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      await new Promise((resolve) => server.close(resolve));
      await store.close();
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  let config;
  try {
    config = configFromEnv();
  } catch (e) {
    // A bad setting is the operator's to fix: say which, then stop.
    createLogger().error('invalid configuration', { event: 'config_error', err: e });
    process.exit(1);
  }
  const relay = await createRelay(config);
  // What an operator needs to confirm the settings took, and nothing
  // secret: whether a token is set, never the token (#112).
  relay.log.info('relay listening', {
    event: 'start',
    config: {
      host: config.host,
      port: relay.port,
      dataDir: config.dataDir,
      staticDir: config.staticDir || null,
      accessTokenRequired: Boolean(config.accessToken),
      metricsEnabled: Boolean(config.metricsToken),
      allowedOrigins: config.allowedOrigins,
      trustProxy: config.trustProxy,
      maxRoomBytes: config.maxRoomBytes,
      maxTotalBytes: config.maxTotalBytes,
      maxConnections: config.maxConnections,
      maxConnectionsPerIp: config.maxConnectionsPerIp,
      maxPeersPerRoom: config.maxPeersPerRoom,
      messagesPerSecond: config.messagesPerSecond,
      logLevel: config.logLevel,
      logClientIp: config.logClientIp,
      storedBytes: relay.store.totalBytes,
    },
  });
  let stopping = false;
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    relay.log.info('relay stopping', { event: 'stop', signal });
    await relay.close();
    process.exit(0);
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
  // A parent that spawned the relay with an IPC channel (tests, process
  // managers) can stop it cleanly on Windows, where kill() is no signal.
  if (process.send) process.on('message', (m) => { if (m === 'shutdown') stop('ipc'); });
  process.on('uncaughtException', (e) => {
    relay.log.error('uncaught exception, exiting', { event: 'fatal', err: e });
    process.exit(1);
  });
}
