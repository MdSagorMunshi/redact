/**
 * REDACT — worker/src/cityLedgerDO.ts
 *
 * Singleton SQLite-backed Durable Object `CityLedgerDO`. Owns the global city
 * ledger: exact-hash deduplication, monotonic monument-id allocation, packing of
 * the immutable 24-byte record, live WebSocket broadcast (Hibernation API), and
 * the alarm-driven batched GitHub sync.
 *
 * Instantiated via `env.CITY_LEDGER.idFromName("redact-global-city")`.
 */

import { DurableObject } from "cloudflare:workers";
import type { Env } from "./index";
import {
  deriveMonumentRecord,
  encodeMonumentRecord,
  bytesToBase64,
  concatBytes,
} from "../../shared/binary-schema";
import type { VisitResponse, LiveTailResponse, ServerMessage } from "../../shared/protocol";
import { hexToBytes } from "./hash";
import { syncPendingToGithub, type PendingRecord } from "./githubSync";

const BATCH_INTERVAL_MS = 15 * 60 * 1000;
const META_NEXT_ID = "next_monument_id";
const META_COMMITTED_THROUGH = "committed_through_id";
const META_RETRY_COUNT = "sync_retry_count";

/** What `index.ts` forwards across the RPC boundary — never raw IP/UA. */
export interface RegisterVisitInput {
  hashHex: string;
  dnaDigestHex: string;
}

// SQL row shapes. Declared as type aliases (not interfaces) so they satisfy the
// `Record<string, SqlStorageValue>` constraint on `SqlStorage.exec`.
type VisitorRow = { monument_id: number; record_blob: ArrayBuffer };
type MetaRow = { value: string };
type CountRow = { c: number };

export class CityLedgerDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.migrate();
  }

  /** Idempotent schema + metadata bootstrap (spec section 4). */
  private migrate(): void {
    const sql = this.ctx.storage.sql;
    sql.exec(
      `CREATE TABLE IF NOT EXISTS visitors (
        hash_hex TEXT PRIMARY KEY,
        monument_id INTEGER NOT NULL UNIQUE,
        record_blob BLOB NOT NULL,
        created_at INTEGER NOT NULL
      )`,
    );
    sql.exec(
      `CREATE TABLE IF NOT EXISTS pending_commits (
        monument_id INTEGER PRIMARY KEY,
        record_blob BLOB NOT NULL
      )`,
    );
    sql.exec(
      `CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,
    );
    sql.exec(`INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)`, META_NEXT_ID, "1");
    sql.exec(`INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)`, META_COMMITTED_THROUGH, "0");
    sql.exec(`INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)`, META_RETRY_COUNT, "0");
  }

  /**
   * Resolve a visit by exact hash. Existing hashes return the stored monument
   * untouched; new hashes allocate a fresh id, pack the record, and broadcast.
   */
  async registerVisit(input: RegisterVisitInput): Promise<VisitResponse> {
    const sql = this.ctx.storage.sql;
    const { hashHex, dnaDigestHex } = input;

    const existing = sql
      .exec<VisitorRow>(
        "SELECT monument_id, record_blob FROM visitors WHERE hash_hex = ?",
        hashHex,
      )
      .toArray();

    if (existing.length > 0) {
      const row = existing[0];
      return {
        status: "existing",
        monumentId: Number(row.monument_id),
        recordBase64: bytesToBase64(new Uint8Array(row.record_blob)),
        totalMonoliths: this.totalMonoliths(),
      };
    }

    const inserted = this.ctx.storage.transactionSync(() => {
      const current = sql
        .exec<MetaRow>("SELECT value FROM meta WHERE key = ?", META_NEXT_ID)
        .one();
      const monumentId = Number.parseInt(current.value, 10) || 1;
      const createdAt = Math.floor(Date.now() / 1000);

      const record = deriveMonumentRecord(monumentId, createdAt, hexToBytes(dnaDigestHex));
      const blob = encodeMonumentRecord(record);
      const blobBuffer = toArrayBuffer(blob);

      sql.exec(
        "INSERT INTO visitors (hash_hex, monument_id, record_blob, created_at) VALUES (?, ?, ?, ?)",
        hashHex,
        monumentId,
        blobBuffer,
        createdAt,
      );
      sql.exec(
        "INSERT INTO pending_commits (monument_id, record_blob) VALUES (?, ?)",
        monumentId,
        blobBuffer,
      );
      sql.exec("UPDATE meta SET value = ? WHERE key = ?", String(monumentId + 1), META_NEXT_ID);

      return { monumentId, blob };
    });

    await this.ensureAlarmScheduled();

    const recordBase64 = bytesToBase64(inserted.blob);
    const totalMonoliths = this.totalMonoliths();
    this.broadcast({ type: "monument_spawned", recordBase64, totalMonoliths });

    return { status: "created", monumentId: inserted.monumentId, recordBase64, totalMonoliths };
  }

  /** Snapshot of live-tail state: totals, observer count, and uncommitted records. */
  async getLiveTail(): Promise<LiveTailResponse> {
    const sql = this.ctx.storage.sql;
    const rows = sql
      .exec<VisitorRow>(
        "SELECT monument_id, record_blob FROM pending_commits ORDER BY monument_id ASC",
      )
      .toArray();

    const chunks: Uint8Array[] = [];
    for (const row of rows) chunks.push(new Uint8Array(row.record_blob));

    const committed = sql
      .exec<MetaRow>("SELECT value FROM meta WHERE key = ?", META_COMMITTED_THROUGH)
      .one();

    return {
      totalMonoliths: this.totalMonoliths(),
      onlineCount: this.onlineCount(),
      committedThroughId: Number.parseInt(committed.value, 10) || 0,
      pendingBase64: bytesToBase64(concatBytes(chunks)),
    };
  }

  /** Upgrade an incoming request to a hibernatable WebSocket. */
  async fetch(request: Request): Promise<Response> {
    const upgrade = request.headers.get("Upgrade");
    if (!upgrade || upgrade.toLowerCase() !== "websocket") {
      return jsonError("EXPECTED_WEBSOCKET", 426);
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    this.broadcast({ type: "presence", onlineCount: this.onlineCount() });
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Heartbeat: reply "pong" to a "ping" text frame. */
  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message === "string" && message.trim().toLowerCase() === "ping") {
      socket.send("pong");
    }
  }

  async webSocketClose(
    socket: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    try {
      socket.close(code, reason);
    } catch {
      // Already closing/closed — nothing to do.
    }
    this.broadcast({ type: "presence", onlineCount: this.onlineCount() });
  }

  async webSocketError(socket: WebSocket, _error: unknown): Promise<void> {
    try {
      socket.close();
    } catch {
      // Ignore: the socket may already be closed.
    }
    this.broadcast({ type: "presence", onlineCount: this.onlineCount() });
  }

  /** Alarm: flush pending commits to GitHub, then reschedule or back off. */
  async alarm(): Promise<void> {
    const sql = this.ctx.storage.sql;
    const rows = sql
      .exec<VisitorRow>(
        "SELECT monument_id, record_blob FROM pending_commits ORDER BY monument_id ASC",
      )
      .toArray();

    if (rows.length === 0) {
      await this.ctx.storage.deleteAlarm();
      return;
    }

    const pending: PendingRecord[] = rows.map((row) => ({
      monumentId: Number(row.monument_id),
      blob: new Uint8Array(row.record_blob),
    }));

    const retryRow = sql.exec<MetaRow>("SELECT value FROM meta WHERE key = ?", META_RETRY_COUNT).one();
    const retryCount = Number.parseInt(retryRow.value, 10) || 0;

    const outcome = await syncPendingToGithub(this.env, pending, retryCount);

    if (outcome.kind === "committed") {
      this.ctx.storage.transactionSync(() => {
        sql.exec("DELETE FROM pending_commits WHERE monument_id <= ?", outcome.committedThroughId);
        sql.exec(
          "UPDATE meta SET value = ? WHERE key = ?",
          String(outcome.committedThroughId),
          META_COMMITTED_THROUGH,
        );
        sql.exec("UPDATE meta SET value = ? WHERE key = ?", "0", META_RETRY_COUNT);
      });

      const remaining = sql
        .exec<CountRow>("SELECT COUNT(*) AS c FROM pending_commits")
        .one().c;
      if (remaining > 0) {
        await this.ctx.storage.setAlarm(Date.now() + BATCH_INTERVAL_MS);
      } else {
        await this.ctx.storage.deleteAlarm();
      }
      return;
    }

    if (outcome.kind === "dry_run") {
      // Retain pending state cleanly and try again on the normal cadence.
      await this.ctx.storage.setAlarm(Date.now() + BATCH_INTERVAL_MS);
      return;
    }

    if (outcome.kind === "deferred") {
      console.error(`[REDACT SYNC] deferred github status=${outcome.status}`);
      this.ctx.storage.transactionSync(() => {
        sql.exec("UPDATE meta SET value = ? WHERE key = ?", String(retryCount + 1), META_RETRY_COUNT);
      });
      await this.ctx.storage.setAlarm(Date.now() + outcome.backoffMs);
    }
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  private totalMonoliths(): number {
    return this.ctx.storage.sql.exec<CountRow>("SELECT COUNT(*) AS c FROM visitors").one().c;
  }

  private onlineCount(): number {
    let count = 0;
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState === WebSocket.READY_STATE_OPEN) count++;
    }
    return count;
  }

  private broadcast(message: ServerMessage): void {
    const payload = JSON.stringify(message);
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.send(payload);
      } catch {
        // Socket may have closed between enumeration and send; ignore.
      }
    }
  }

  private async ensureAlarmScheduled(): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null) {
      await this.ctx.storage.setAlarm(Date.now() + BATCH_INTERVAL_MS);
    }
  }
}

/** Copy a `Uint8Array` into a standalone `ArrayBuffer` for SQL BLOB binding. */
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function jsonError(code: string, status: number): Response {
  return new Response(JSON.stringify({ error: code }), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}
