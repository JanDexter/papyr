// @vitest-environment node
/**
 * Operating a self-hosted relay (#112): the /metrics endpoint and its
 * token, and structured logs that never carry secrets, keys, frame
 * contents or full room ids.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import * as Y from 'yjs';
import WS from 'ws';
import { createRelay, configFromEnv } from '../../../relay/server.mjs';
import { createLogger } from '../../../relay/log.mjs';
import { generateEditCapability, roomIdFor, type EditCapability } from '../../p2p/capability';
import { SecureSyncClient, roomUrl } from '../../p2p/SecureSyncClient';
import { toBase64Url } from '../../p2p/bytes';

type Relay = Awaited<ReturnType<typeof createRelay>>;

const ACCESS_TOKEN = 'access-token-7f3a9c2e5b1d4f60';
const METRICS_TOKEN = 'metrics-token-1b8e6d4c2a907f35';

let dataDir: string;
let relay: Relay | undefined;
let base: string;
let logLines: string[];
const live: SecureSyncClient[] = [];
const sockets: WS[] = [];

async function startRelay(env: Record<string, string> = {}) {
  logLines = [];
  relay = await createRelay({
    ...configFromEnv({ PORT: '0', HOST: '127.0.0.1', DATA_DIR: dataDir, ...env }),
    logWrite: (line: string) => { logLines.push(line); },
  });
  base = `127.0.0.1:${relay.port}`;
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'papyr-relay-ops-'));
});

afterEach(async () => {
  for (const c of live.splice(0)) c.destroy();
  for (const s of sockets.splice(0)) s.terminate();
  await relay?.close();
  relay = undefined;
  await rm(dataDir, { recursive: true, force: true });
});

async function waitFor(cond: () => boolean | Promise<boolean>, ms = 5000) {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 10));
  }
}

function join(capability: EditCapability, token?: string) {
  const doc = new Y.Doc();
  let synced = false;
  const client = new SecureSyncClient({
    relayUrl: `ws://${base}${token ? `/?t=${token}` : ''}`,
    capability, doc,
    WebSocketImpl: WS as unknown as typeof WebSocket,
    batchMs: 5,
    onSynced: () => { synced = true; },
  });
  live.push(client);
  client.connect();
  return { doc, client, text: doc.getText('t'), isSynced: () => synced };
}

function handshake(url: string) {
  return new Promise<number>((res) => {
    const ws = new WS(url);
    sockets.push(ws);
    ws.on('unexpected-response', (_req, r) => res(r.statusCode ?? 0));
    ws.on('open', () => res(101));
    ws.on('error', () => res(-1));
  });
}

async function scrape(auth?: string) {
  const r = await fetch(`http://${base}/metrics`, auth ? { headers: { Authorization: auth } } : {});
  return { status: r.status, type: r.headers.get('content-type'), body: await r.text() };
}

/** The value of one sample line, e.g. `papyr_relay_frames_received_total{kind="update"}`. */
function sample(body: string, series: string): number {
  const line = body.split('\n').find(l => l.startsWith(series + ' '));
  if (!line) throw new Error(`no series ${series}`);
  return Number(line.slice(series.length + 1));
}

describe('relay /metrics (#112)', () => {
  it('does not exist unless METRICS_TOKEN is set, also with the web build served', async () => {
    await startRelay({ STATIC_DIR: dataDir });
    expect((await scrape()).status).toBe(404);
    expect((await scrape(`Bearer ${METRICS_TOKEN}`)).status).toBe(404);
  });

  it('requires the bearer token', async () => {
    await startRelay({ METRICS_TOKEN });
    expect((await scrape()).status).toBe(401);
    expect((await scrape(`Bearer ${METRICS_TOKEN}x`)).status).toBe(401);
    expect((await scrape(METRICS_TOKEN)).status).toBe(401);
    // The relay access token is not a metrics token.
    expect((await scrape(`Bearer ${ACCESS_TOKEN}`)).status).toBe(401);
    const ok = await scrape(`Bearer ${METRICS_TOKEN}`);
    expect(ok.status).toBe(200);
    expect(ok.type).toMatch(/^text\/plain; version=0\.0\.4/);
    expect(ok.body).toMatch(/# TYPE papyr_relay_open_connections gauge/);
  });

  it('refuses a short METRICS_TOKEN at start-up', () => {
    expect(() => configFromEnv({ METRICS_TOKEN: 'short' })).toThrow(/METRICS_TOKEN/);
  });

  it('counts connections, frames, rejects, rooms and bytes', async () => {
    await startRelay({ METRICS_TOKEN, RELAY_ACCESS_TOKEN: ACCESS_TOKEN });
    const auth = `Bearer ${METRICS_TOKEN}`;
    const before = (await scrape(auth)).body;
    expect(sample(before, 'papyr_relay_open_connections')).toBe(0);
    expect(sample(before, 'papyr_relay_rooms_on_disk')).toBe(0);
    expect(sample(before, 'papyr_relay_frames_received_total{kind="update"}')).toBe(0);
    expect(sample(before, 'papyr_relay_frames_rejected_total{reason="malformed"}')).toBe(0);

    const cap = await generateEditCapability();
    const roomId = await roomIdFor(cap.publicKey);
    expect(await handshake(roomUrl(`ws://${base}`, roomId, cap.publicKey))).toBe(401);
    expect(await handshake(`ws://${base}/rooms/nope?t=${ACCESS_TOKEN}`)).toBe(404);

    const a = join(cap, ACCESS_TOKEN);
    await waitFor(() => a.isSynced());
    a.text.insert(0, 'counted');
    await waitFor(() => a.client.pendingCount() === 0);

    // Garbage from a raw socket: refused as malformed.
    const raw = new WS(`ws://${base}/rooms/${roomId}?pk=${toBase64Url(cap.publicKey)}&t=${ACCESS_TOKEN}`);
    sockets.push(raw);
    await new Promise<void>((res, rej) => { raw.once('open', () => res()); raw.once('error', rej); });
    raw.send(Buffer.from([1, 9, 9, 9]));

    let body = '';
    await waitFor(async () => {
      body = (await scrape(auth)).body;
      return sample(body, 'papyr_relay_frames_rejected_total{reason="malformed"}') === 1;
    });
    expect(sample(body, 'papyr_relay_open_connections')).toBe(2);
    expect(sample(body, 'papyr_relay_connections_accepted_total')).toBe(2);
    expect(sample(body, 'papyr_relay_loaded_rooms')).toBe(1);
    expect(sample(body, 'papyr_relay_rooms_on_disk')).toBe(1);
    expect(sample(body, 'papyr_relay_stored_bytes')).toBeGreaterThan(0);
    expect(sample(body, 'papyr_relay_frames_received_total{kind="update"}')).toBeGreaterThanOrEqual(1);
    expect(sample(body, 'papyr_relay_frames_received_total{kind="proof"}')).toBe(1);
    expect(sample(body, 'papyr_relay_frames_received_total{kind="other"}')).toBe(1);
    expect(sample(body, 'papyr_relay_upgrade_rejects_total{status="401"}')).toBe(1);
    expect(sample(body, 'papyr_relay_upgrade_rejects_total{status="404"}')).toBe(1);
    expect(sample(body, 'papyr_relay_bytes_received_total')).toBeGreaterThan(0);
    expect(sample(body, 'papyr_relay_bytes_sent_total')).toBeGreaterThan(0);
    expect(sample(body, 'papyr_relay_process_resident_memory_bytes')).toBeGreaterThan(0);
    expect(sample(body, 'papyr_relay_connections_terminated_total{cause="heartbeat"}')).toBe(0);
    // No series is labelled by room.
    expect(body).not.toContain(roomId);
    expect(body).not.toContain(ACCESS_TOKEN);
  });
});

describe('relay logs (#112)', () => {
  it('are JSON lines that never carry tokens, keys, room ids or content', async () => {
    await startRelay({ METRICS_TOKEN, RELAY_ACCESS_TOKEN: ACCESS_TOKEN, LOG_LEVEL: 'debug' });
    const cap = await generateEditCapability();
    const roomId = await roomIdFor(cap.publicKey);
    const pk = toBase64Url(cap.publicKey);

    // A wrong token, the right one in the wrong place, a bad key.
    expect(await handshake(roomUrl(`ws://${base}`, roomId, cap.publicKey) + '&t=wrong')).toBe(401);
    expect(await handshake(`ws://${base}/rooms/${roomId}?pk=${ACCESS_TOKEN}&t=${ACCESS_TOKEN}`)).toBe(403);
    await scrape(`Bearer ${ACCESS_TOKEN}`);
    await scrape(`Bearer ${METRICS_TOKEN}`);

    const a = join(cap, ACCESS_TOKEN);
    await waitFor(() => a.isSynced());
    a.text.insert(0, 'PLAINTEXT-SHOULD-NEVER-APPEAR');
    await waitFor(() => a.client.pendingCount() === 0);
    a.client.destroy();
    await waitFor(() => relay!.store.rooms.size === 0);

    const records = logLines.map(l => {
      expect(l.endsWith('\n')).toBe(true);
      return JSON.parse(l);
    });
    for (const r of records) {
      expect(typeof r.time).toBe('string');
      expect(['debug', 'info', 'warn', 'error']).toContain(r.level);
      expect(typeof r.msg).toBe('string');
      expect(typeof r.event).toBe('string');
    }
    const rejects = records.filter(r => r.event === 'upgrade_rejected');
    expect(rejects.map(r => r.status).sort()).toEqual([401, 403]);
    expect(rejects.every(r => typeof r.reason === 'string')).toBe(true);
    // Client addresses only with LOG_CLIENT_IP=1.
    expect(records.some(r => 'ip' in r)).toBe(false);

    const all = logLines.join('');
    for (const secret of [ACCESS_TOKEN, METRICS_TOKEN, roomId, pk, 'PLAINTEXT-SHOULD-NEVER-APPEAR',
      toBase64Url(cap.seed), toBase64Url(cap.contentKey)]) {
      expect(all).not.toContain(secret);
    }
  });

  it('log the client address only when LOG_CLIENT_IP=1', async () => {
    await startRelay({ RELAY_ACCESS_TOKEN: ACCESS_TOKEN, LOG_CLIENT_IP: '1' });
    expect(await handshake(`ws://${base}/rooms/nope`)).toBe(404);
    const reject = logLines.map(l => JSON.parse(l)).find(r => r.event === 'upgrade_rejected');
    expect(reject.ip).toBe('127.0.0.1');
  });

  it('scrub secrets and room ids that reach a log line inside an error', async () => {
    const cap = await generateEditCapability();
    const roomId = await roomIdFor(cap.publicKey);
    const lines: string[] = [];
    const log = createLogger({ secrets: [ACCESS_TOKEN], write: (l: string) => { lines.push(l); } });
    log.error('frame handling failed', {
      event: 'frame_error',
      err: new Error(`ENOENT: open '/data/${roomId}.log' from /rooms/${roomId}?t=${ACCESS_TOKEN}`),
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(roomId);
    expect(lines[0]).not.toContain(ACCESS_TOKEN);
    expect(JSON.parse(lines[0]).err.message).toMatch(/room:[0-9a-f]{8}\.log/);
  });

  it('honour LOG_LEVEL and refuse an unknown one', () => {
    const lines: string[] = [];
    const log = createLogger({ level: 'warn', write: (l: string) => { lines.push(l); } });
    log.info('quiet', { event: 'x' });
    log.warn('loud', { event: 'y' });
    expect(lines.map(l => JSON.parse(l).msg)).toEqual(['loud']);
    expect(() => configFromEnv({ LOG_LEVEL: 'chatty' })).toThrow(/LOG_LEVEL/);
  });

  it('name the bad setting when the configuration is refused, without echoing its value', async () => {
    // A rejected setting is the operator's to fix, so the line has to say
    // which one. It once read "[object Object]" (#112).
    const bad = 'short-secret';
    const child = spawn(process.execPath, [path.resolve('relay/server.mjs')], {
      env: { ...process.env, PORT: '0', HOST: '127.0.0.1', DATA_DIR: dataDir, METRICS_TOKEN: bad },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout!.on('data', (d) => { out += d; });
    const code = await new Promise<number | null>(r => child.once('exit', r));
    expect(code).toBe(1);
    const record = JSON.parse(out.trim().split('\n')[0]);
    expect(record.event).toBe('config_error');
    expect(record.err.message).toMatch(/METRICS_TOKEN must be at least 16 characters/);
    expect(out).not.toContain(bad);
  }, 20000);

  it('start with a config summary that names no secret, and log the stop', async () => {
    const child = spawn(process.execPath, [path.resolve('relay/server.mjs')], {
      env: {
        ...process.env, PORT: '0', HOST: '127.0.0.1', DATA_DIR: dataDir,
        RELAY_ACCESS_TOKEN: ACCESS_TOKEN, METRICS_TOKEN,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let out = '';
    child.stdout!.on('data', (d) => { out += d; });
    await waitFor(() => out.includes('\n'), 10000);
    const start = JSON.parse(out.split('\n')[0]);
    expect(start.event).toBe('start');
    expect(start.level).toBe('info');
    expect(start.config.accessTokenRequired).toBe(true);
    expect(start.config.metricsEnabled).toBe(true);
    expect(typeof start.config.maxTotalBytes).toBe('number');
    // Spawned with an IPC channel, the relay also stops on a 'shutdown'
    // message: on Windows kill() is not a signal the process can handle.
    child.send('shutdown');
    await new Promise(r => child.once('exit', r));
    expect(out).not.toContain(ACCESS_TOKEN);
    expect(out).not.toContain(METRICS_TOKEN);
    expect(out.trim().split('\n').map(l => JSON.parse(l).event)).toContain('stop');
  }, 20000);
});
