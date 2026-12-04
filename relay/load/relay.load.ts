// @vitest-environment node
/**
 * Relay load test (#99). Not part of the unit suite: run it with
 *
 *   npm run test:relay-load                       # in-process relay
 *   PAPYR_LOAD_RELAY=ws://localhost:8787 npm run test:relay-load   # e.g. the container
 *
 * ROOMS rooms with PEERS editors each run the real SecureSyncClient
 * (encrypted, signed, batched). Every editor types a character every
 * TYPE_MS for SECONDS. At the end every peer of a room must hold the same
 * text with every keystroke in it, and the edit-to-arrival latency is
 * reported. Defaults: 50 rooms x 4 peers, typing 10 chars/s for 20 s.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as Y from 'yjs';
import WS from 'ws';
import { createRelay, configFromEnv } from '../server.mjs';
import { generateEditCapability } from '../../src/p2p/capability';
import { SecureSyncClient } from '../../src/p2p/SecureSyncClient';

const ROOMS = Number(process.env.ROOMS || 50);
const PEERS = Number(process.env.PEERS || 4);
const SECONDS = Number(process.env.SECONDS || 20);
const TYPE_MS = Number(process.env.TYPE_MS || 100);

const cleanup: Array<() => Promise<void> | void> = [];
afterAll(async () => { for (const c of cleanup.reverse()) await c(); });

function pct(sorted: number[], p: number) {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : NaN;
}

describe('relay under load', () => {
  it(`${ROOMS} rooms x ${PEERS} editors typing for ${SECONDS}s converge`, async () => {
    let relayUrl = process.env.PAPYR_LOAD_RELAY || '';
    if (!relayUrl) {
      const dataDir = await mkdtemp(path.join(tmpdir(), 'papyr-load-'));
      // Every peer connects from 127.0.0.1, so the per-IP cap (#101) is off
      // here. A relay given in PAPYR_LOAD_RELAY needs MAX_CONNECTIONS_PER_IP=0
      // (or at least ROOMS x PEERS) for the same reason.
      const relay = await createRelay(configFromEnv({
        PORT: '0', HOST: '127.0.0.1', DATA_DIR: dataDir, MAX_CONNECTIONS: String(ROOMS * PEERS + 10),
        MAX_CONNECTIONS_PER_IP: '0',
      }));
      relayUrl = `ws://127.0.0.1:${relay.port}`;
      cleanup.push(() => rm(dataDir, { recursive: true, force: true }), () => relay.close());
    }

    type Peer = { doc: Y.Doc; text: Y.Text; client: SecureSyncClient; synced: boolean; warnings: string[] };
    const rooms: Peer[][] = [];
    const sentAt = new Map<string, number>();
    const latencies: number[] = [];

    for (let r = 0; r < ROOMS; r++) {
      const cap = await generateEditCapability();
      const peers: Peer[] = [];
      for (let p = 0; p < PEERS; p++) {
        const doc = new Y.Doc();
        const text = doc.getText('t');
        const peer: Peer = { doc, text, synced: false, warnings: [], client: null as never };
        // Each keystroke is "<room>.<peer>.<seq>|"; arrival time is taken
        // the first time another peer of the room sees it.
        text.observe(ev => {
          if (ev.transaction.local) return;
          for (const d of ev.delta) {
            if (typeof d.insert !== 'string') continue;
            for (const key of d.insert.split('|')) {
              const t = sentAt.get(key);
              if (t !== undefined) { latencies.push(performance.now() - t); sentAt.delete(key); }
            }
          }
        });
        peer.client = new SecureSyncClient({
          relayUrl, capability: cap, doc,
          WebSocketImpl: WS as unknown as typeof WebSocket,
          onSynced: () => { peer.synced = true; },
          onWarning: m => peer.warnings.push(m),
        });
        peer.client.connect();
        cleanup.push(() => peer.client.destroy());
        peers.push(peer);
      }
      rooms.push(peers);
    }
    const all = rooms.flat();
    const deadline = Date.now() + 60_000;
    while (!all.every(p => p.synced)) {
      if (Date.now() > deadline) throw new Error(`${all.filter(p => !p.synced).length} peers never synced`);
      await new Promise(r => setTimeout(r, 50));
    }

    // Type.
    let typed = 0;
    const start = performance.now();
    const ticks = Math.floor((SECONDS * 1000) / TYPE_MS);
    for (let i = 0; i < ticks; i++) {
      rooms.forEach((peers, r) => peers.forEach((peer, p) => {
        const key = `${r}.${p}.${i}`;
        sentAt.set(key, performance.now());
        peer.text.insert(peer.text.length, key + '|');
        typed++;
      }));
      const next = start + (i + 1) * TYPE_MS;
      await new Promise(res => setTimeout(res, Math.max(0, next - performance.now())));
    }

    // Converge: every peer of a room holds the same text with all keys.
    const want = ticks * PEERS;
    const settle = Date.now() + 60_000;
    const converged = () => rooms.every(peers => {
      const t = peers[0].text.toString();
      return peers.every(p => p.text.toString() === t) && t.split('|').length - 1 === want;
    });
    while (!converged()) {
      if (Date.now() > settle) break;
      await new Promise(r => setTimeout(r, 100));
    }
    const elapsed = (performance.now() - start) / 1000;

    latencies.sort((a, b) => a - b);
    const warnings = all.flatMap(p => p.warnings);
    // stdout directly: the shared test setup silences console.log.
    process.stdout.write('\n[relay-load] ' + JSON.stringify({
      relay: process.env.PAPYR_LOAD_RELAY || 'in-process',
      rooms: ROOMS, peersPerRoom: PEERS, connections: all.length,
      keystrokes: typed, keystrokesPerSecond: Math.round(typed / SECONDS),
      wallSeconds: Math.round(elapsed * 10) / 10,
      latencyMs: { p50: Math.round(pct(latencies, 50)), p95: Math.round(pct(latencies, 95)), p99: Math.round(pct(latencies, 99)), max: Math.round(latencies.at(-1) ?? NaN) },
      warnings: warnings.length, sampleWarning: warnings[0],
    }) + '\n');

    expect(warnings).toEqual([]);
    expect(converged()).toBe(true);
  });
});
