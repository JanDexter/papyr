// @vitest-environment node
/**
 * Real TypeScript client <-> Rust `papyr-relay` interoperability suite (#4).
 *
 * Spawns the compiled Rust `papyr-relay` binary when present (under
 * `target/debug/papyr-relay[.exe]`, `target/release/papyr-relay[.exe]`, or
 * `PAPYR_RUST_RELAY_BIN`) and exercises the actual browser TypeScript
 * `SecureSyncClient` (v1 capability rooms and v2 member-access rooms with
 * invites, live revocation, and key-epoch rotation) over real WebSockets.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as Y from 'yjs';
import WS from 'ws';
import {
  generateEditCapability,
  generateOwnerCapability,
  memberFromInvite,
  parseLink,
  viewOf,
  type Capability,
  type MemberCapability,
  type OwnerCapability,
} from '../../p2p/capability';
import { SecureSyncClient } from '../../p2p/SecureSyncClient';
import { toBase64Url } from '../../p2p/bytes';
import type { Role } from '../../p2p/membership';

const root = path.resolve(__dirname, '..', '..', '..');
const exe = process.platform === 'win32' ? 'papyr-relay.exe' : 'papyr-relay';
const BIN = [
  process.env.PAPYR_RUST_RELAY_BIN,
  path.join(root, 'target', 'debug', exe),
  path.join(root, 'target', 'release', exe),
].find((p): p is string => !!p && existsSync(p));

if (!BIN) {
  console.warn('rustRelayInterop.test: SKIPPED, build with `cargo build -p papyr-relay` to run');
}

async function waitFor(cond: () => boolean | Promise<boolean>, ms = 8000) {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 15));
  }
}

interface SpawnedRelay {
  port: number;
  url: string;
  close(): Promise<void>;
}

async function spawnRustRelay(dataDir: string): Promise<SpawnedRelay> {
  const child: ChildProcess = spawn(BIN!, [], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      DATA_DIR: dataDir,
      LOG_LEVEL: 'info',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const port = await new Promise<number>((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('papyr-relay did not log start event')), 8000);
    child.stdout?.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      for (const line of buf.split('\n')) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line) as { event?: string; config?: { port?: number } };
          if (obj.event === 'start' && typeof obj.config?.port === 'number') {
            clearTimeout(timer);
            resolve(obj.config.port);
          }
        } catch { /* partial line */ }
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`papyr-relay exited early (${code})`));
    });
  });

  return {
    port,
    url: `ws://127.0.0.1:${port}`,
    async close() {
      if (child.exitCode !== null) return;
      child.kill();
      await new Promise<void>((res) => child.once('exit', () => res()));
    },
  };
}

describe.skipIf(!BIN)('Rust papyr-relay <-> TypeScript SecureSyncClient interop (#4)', () => {
  let dataDir: string;
  let relay: SpawnedRelay;
  const live: SecureSyncClient[] = [];

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'papyr-rust-interop-'));
    relay = await spawnRustRelay(dataDir);
  });

  afterEach(async () => {
    for (const c of live.splice(0)) c.destroy();
    await relay.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  function connect(capability: Capability | OwnerCapability | MemberCapability) {
    const doc = new Y.Doc();
    const denied: number[] = [];
    let synced = false;
    const client = new SecureSyncClient({
      relayUrl: relay.url,
      capability,
      doc,
      WebSocketImpl: WS as unknown as typeof WebSocket,
      batchMs: 5,
      ownerLabel: 'Ada',
      onSynced: () => { synced = true; },
      onDenied: (_m, code) => { denied.push(code); },
    });
    live.push(client);
    client.connect();
    return { doc, client, denied, text: doc.getText('t'), isSynced: () => synced };
  }

  it('passes --healthcheck probe against the running Rust relay', () => {
    const probe = spawnSync(BIN!, ['--healthcheck'], {
      env: { ...process.env, PORT: String(relay.port) },
    });
    expect(probe.status).toBe(0);
  });

  it('converges v1 capability editors and replays to a late viewer across restart', async () => {
    const cap = await generateEditCapability();
    const a = connect(cap);
    const b = connect(cap);
    await waitFor(() => a.isSynced() && b.isSynced());

    a.text.insert(0, 'Rust ');
    b.text.insert(0, 'Papyr');
    await waitFor(() => a.text.toString().length === 10 && b.text.toString().length === 10);
    expect(a.text.toString()).toBe(b.text.toString());
    await waitFor(() => a.client.pendingCount() === 0 && b.client.pendingCount() === 0);

    const expected = a.text.toString();
    a.client.destroy();
    b.client.destroy();
    await relay.close();

    // Restart Rust relay on the same dataDir
    relay = await spawnRustRelay(dataDir);
    const late = connect(viewOf(cap));
    await waitFor(() => late.text.toString() === expected);
    expect(late.text.toString()).toBe(expected);
  });

  it('supports v2 member rooms: invite, bidirectional edit, live revocation, and key rotation', async () => {
    const ownerCap = await generateOwnerCapability();
    const owner = connect(ownerCap);
    await waitFor(() => owner.isSynced() && !!owner.client.memberAccess()?.ready);
    owner.text.insert(0, 'Owner draft. ');

    // Invite Edie as editor
    const access = owner.client.memberAccess()!;
    const inviteId = (await owner.client.changeList(async (a) => {
      const r = await a.invite({ role: 'editor' as Role, label: 'Edie', expires: 0 });
      return { frame: r.frame, result: r.inviteId };
    }))!;
    const link = await access.inviteLink('https://papyr.test', relay.url, inviteId);
    const parsed = await parseLink(link);
    if (parsed.capability.kind !== 'invite') throw new Error('expected invite link');
    const edieCap = await memberFromInvite(parsed.capability);

    const edie = connect(edieCap);
    await waitFor(() => edie.isSynced() && edie.text.toString() === 'Owner draft. ');
    await waitFor(() => owner.client.memberAccess()!.list!.members.some((m) => m.id === toBase64Url(edieCap.memberId)));

    // Edie edits -> Owner receives it
    edie.text.insert(edie.text.length, 'Edie edit.');
    await waitFor(() => owner.text.toString() === 'Owner draft. Edie edit.');

    // Owner revokes Edie -> Edie is denied immediately and misses subsequent rotated-epoch edits
    await owner.client.changeList(async (a) => {
      const frame = await a.remove(toBase64Url(edieCap.memberId));
      return { frame, result: undefined };
    });
    await waitFor(() => edie.denied.length > 0);
    expect(edie.denied[0]).toBe(4); // DENIED.REMOVED

    owner.text.insert(owner.text.length, ' Secret after removal.');
    await new Promise((r) => setTimeout(r, 200));
    expect(edie.text.toString()).not.toContain('Secret after removal.');
  });
});
