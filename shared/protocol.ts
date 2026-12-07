/**
 * REDACT — shared/protocol.ts
 *
 * Pure isomorphic TypeScript. ZERO DOM, ZERO Node, ZERO Cloudflare APIs.
 *
 * Shared interfaces describing every REST and WebSocket message that crosses
 * the boundary between `web/` (browser) and `worker/` (Cloudflare). Both sides
 * import these types directly, so a protocol change can never silently drift.
 */

import type { MonumentRecord } from "./binary-schema";

// ---------------------------------------------------------------------------
// Client -> Worker
// ---------------------------------------------------------------------------

/** Lightweight, non-intrusive browser characteristics. Never contains secrets. */
export interface ClientSignals {
  userAgent: string;
  platform: string;
  language: string;
  timezone: string;
  screen: string;
  cores: number;
  webglRenderer: string;
}

/** Body of `POST /api/visit`. */
export interface VisitRequest {
  signals: ClientSignals;
}

// ---------------------------------------------------------------------------
// Worker -> Client (REST)
// ---------------------------------------------------------------------------

/** Response of `POST /api/visit`. */
export interface VisitResponse {
  status: "created" | "existing";
  monumentId: number;
  recordBase64: string;
  totalMonoliths: number;
}

/** Response of `GET /api/live-tail`. */
export interface LiveTailResponse {
  totalMonoliths: number;
  onlineCount: number;
  committedThroughId: number;
  /** Concatenated 24-byte records that are queued but not yet committed to GitHub. */
  pendingBase64: string;
}

/** Response of `GET /api/health`. */
export interface HealthResponse {
  ok: true;
  service: "redact-worker";
}

/** Sanitized machine-readable error body. Never carries stack traces or secrets. */
export interface ErrorResponse {
  error: string;
}

// ---------------------------------------------------------------------------
// Worker -> Client (WebSocket)
// ---------------------------------------------------------------------------

/** Broadcast whenever a brand-new monolith is inscribed. */
export interface MonumentSpawnedMessage {
  type: "monument_spawned";
  recordBase64: string;
  totalMonoliths: number;
}

/** Broadcast on connect/disconnect so the HUD can show a live observer count. */
export interface PresenceMessage {
  type: "presence";
  onlineCount: number;
}

export type ServerMessage = MonumentSpawnedMessage | PresenceMessage;

// ---------------------------------------------------------------------------
// GitHub ledger manifest
// ---------------------------------------------------------------------------

export interface ManifestShard {
  /** 0-based shard index. */
  index: number;
  /** Relative file name, e.g. `shard-000.bin`. */
  file: string;
  /** Number of 24-byte records in the shard. */
  count: number;
  /** Lowest monument id in the shard. */
  firstId: number;
  /** Highest monument id in the shard. */
  lastId: number;
}

/** `shards/manifest.json` — committed to the `ledger-data` branch. */
export interface LedgerManifest {
  version: number;
  totalMonoliths: number;
  updatedAt: number;
  shards: ManifestShard[];
}

// ---------------------------------------------------------------------------
// Client-side merged record view
// ---------------------------------------------------------------------------

export interface LedgerRecord extends MonumentRecord {
  ledgerStatus: "committed" | "pending";
  /** Shard file name when committed, e.g. `shard-000.bin`. */
  shard?: string;
}
