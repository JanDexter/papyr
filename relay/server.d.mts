// Types for the relay, so the frontend test suite can drive it (#92).
import type { Server } from 'node:http';

export interface RelayConfig {
  host: string;
  port: number;
  dataDir: string;
  staticDir: string;
  accessToken: string;
  allowedOrigins: string[];
  maxUpdateBytes: number;
  maxSnapshotBytes: number;
  maxAwarenessBytes: number;
  maxRoomBytes: number;
  maxTotalBytes: number;
  maxPeersPerRoom: number;
  maxConnections: number;
  /** 0 = no per-IP cap (#101). */
  maxConnectionsPerIp: number;
  /** Take the client address from the right-most X-Forwarded-For entry. */
  trustProxy: boolean;
  messagesPerSecond: number;
  /** Send queue per connection (#101); not read from the environment. */
  sendHighWaterBytes: number;
  sendStallMs: number;
  maxBacklogBytes: number;
  /** Enables GET /metrics behind `Authorization: Bearer <token>` (#112). */
  metricsToken: string;
  logLevel: string;
  /** Log the client address on upgrade rejects (LOG_CLIENT_IP=1). */
  logClientIp: boolean;
  /** Not from the environment: where log lines go instead of stdout. */
  logWrite?: (line: string) => void;
  /** Member list frame cap (#107). */
  maxListBytes: number;
  /** How long a member-room connection may take to sign in (#107). */
  authTimeoutMs: number;
}

export function configFromEnv(env?: Record<string, string | undefined>): RelayConfig;

export interface RelayRoom {
  roomId: string;
  base: number;
  readonly head: number;
  /** The server side of each joined peer's WebSocket. */
  peers: Set<unknown>;
  joining: number;
  /** Member rooms (#107): what the relay enforces. */
  membership: {
    listFrame: Buffer | null;
    list: { version: number; epoch: number; members: { id: string; role: string }[]; invites: { id: string; role: string; expires: number }[] } | null;
    bindings: { invite: string; member: string; x: string; sig: string }[];
    used: string[];
  };
}

export function createRelay(config: RelayConfig): Promise<{
  server: Server;
  store: { rooms: Map<string, { room: RelayRoom }>; totalBytes: number };
  readonly port: number;
  close(): Promise<void>;
}>;
