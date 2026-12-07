/**
 * REDACT — worker/src/githubSync.ts
 *
 * Batched GitHub binary ledger sync (spec section 7). Given a set of pending
 * 24-byte records, appends them to the correct `shards/shard-XXX.bin` files and
 * updates `shards/manifest.json` on the isolated `ledger-data` branch via the
 * GitHub REST Contents API.
 *
 * Safety rules honored here:
 *  - The GITHUB_TOKEN is NEVER logged. Only sanitized HTTP status codes surface.
 *  - When the token is missing or `"DRY_RUN"`, GitHub is NOT called and no error
 *    is thrown; a distinct `dry_run` outcome is returned instead.
 *  - On any non-success response the pending rows are left intact (the caller
 *    decides cleanup) and a backoff is suggested.
 */

import type { Env } from "./index";
import {
  bytesToBase64,
  base64ToBytes,
  shardIndex,
  RECORD_BYTE_SIZE,
} from "../../shared/binary-schema";
import type { LedgerManifest, ManifestShard } from "../../shared/protocol";

const BACKOFF_SCHEDULE_MS = [2 * 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000] as const;

/** A single uncommitted record awaiting the next shard append. */
export interface PendingRecord {
  monumentId: number;
  /** Exactly `RECORD_BYTE_SIZE` bytes. */
  blob: Uint8Array;
}

/** Outcome of a sync attempt, consumed by the Durable Object alarm handler. */
export type SyncOutcome =
  | { kind: "empty" }
  | { kind: "dry_run"; pendingCount: number; byteLength: number; branch: string }
  | { kind: "committed"; committedThroughId: number; committedCount: number }
  | { kind: "deferred"; status: number; backoffMs: number };

/** Suggested retry delay for a given consecutive-failure count (2m→5m→15m→30m). */
export function backoffForRetry(retryCount: number): number {
  const index = Math.min(Math.max(retryCount, 0), BACKOFF_SCHEDULE_MS.length - 1);
  return BACKOFF_SCHEDULE_MS[index];
}

/** Relative shard path derived from a 0-based shard index. */
export function shardPathForIndex(shardIdx: number): string {
  return `shards/shard-${String(shardIdx).padStart(3, "0")}.bin`;
}

/**
 * Append `pending` records to GitHub. Returns a discriminated outcome; the
 * caller commits the cleanup only for `kind: "committed"`.
 */
export async function syncPendingToGithub(
  env: Env,
  pending: PendingRecord[],
  retryCount: number,
): Promise<SyncOutcome> {
  if (pending.length === 0) return { kind: "empty" };

  const token = env.GITHUB_TOKEN;
  if (!token || token === "DRY_RUN") {
    let byteLength = 0;
    for (const record of pending) byteLength += record.blob.length;
    console.log(
      `[REDACT DRY-RUN] Would commit +${pending.length} monoliths (${byteLength} bytes) to ${env.GITHUB_DATA_BRANCH}`,
    );
    return {
      kind: "dry_run",
      pendingCount: pending.length,
      byteLength,
      branch: env.GITHUB_DATA_BRANCH,
    };
  }

  const contentsBase = `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents`;
  const branch = env.GITHUB_DATA_BRANCH;

  try {
    const manifestFile = await readRemoteFile(contentsBase, branch, token, "shards/manifest.json");
    const manifest = manifestFile ? parseManifest(manifestFile.bytes) : emptyManifest();

    const groups = new Map<number, PendingRecord[]>();
    for (const record of pending) {
      const idx = shardIndex(record.monumentId);
      const bucket = groups.get(idx);
      if (bucket) bucket.push(record);
      else groups.set(idx, [record]);
    }

    const orderedGroups = [...groups.entries()].sort((a, b) => a[0] - b[0]);
    let committedThroughId = 0;

    for (const [shardIdx, records] of orderedGroups) {
      const path = shardPathForIndex(shardIdx);
      const existing = await readRemoteFile(contentsBase, branch, token, path);

      const byId = new Map<number, Uint8Array>();
      if (existing) {
        if (existing.bytes.byteLength % RECORD_BYTE_SIZE !== 0) {
          throw new GithubSyncError(409);
        }
        const count = existing.bytes.byteLength / RECORD_BYTE_SIZE;
        for (let i = 0; i < count; i++) {
          const offset = i * RECORD_BYTE_SIZE;
          const id = readUint32BE(existing.bytes, offset);
          byId.set(id, existing.bytes.slice(offset, offset + RECORD_BYTE_SIZE));
        }
      }

      for (const record of records) {
        if (record.blob.byteLength !== RECORD_BYTE_SIZE) throw new GithubSyncError(422);
        byId.set(record.monumentId, record.blob);
      }

      const orderedIds = [...byId.keys()].sort((a, b) => a - b);
      const combined = new Uint8Array(orderedIds.length * RECORD_BYTE_SIZE);
      let writeOffset = 0;
      for (const id of orderedIds) {
        const blob = byId.get(id);
        if (!blob) continue;
        combined.set(blob, writeOffset);
        writeOffset += RECORD_BYTE_SIZE;
      }

      const shardResponse = await writeRemoteFile(contentsBase, token, path, {
        message: `chore(ledger): append ${records.length} monolith(s) to shard-${String(shardIdx).padStart(3, "0")}.bin`,
        content: bytesToBase64(combined),
        branch,
        sha: existing?.sha,
      });
      if (!isWriteSuccess(shardResponse.status)) {
        throw new GithubSyncError(shardResponse.status);
      }

      const fileName = path.slice(path.lastIndexOf("/") + 1);
      upsertShardEntry(manifest, shardIdx, fileName, orderedIds);

      const maxId = orderedIds.length > 0 ? orderedIds[orderedIds.length - 1] : 0;
      if (maxId > committedThroughId) committedThroughId = maxId;
    }

    if (!manifest.version) manifest.version = 1;
    if (committedThroughId > manifest.totalMonoliths) {
      manifest.totalMonoliths = committedThroughId;
    }
    manifest.updatedAt = Math.floor(Date.now() / 1000);

    const manifestResponse = await writeRemoteFile(contentsBase, token, "shards/manifest.json", {
      message: `chore(ledger): update manifest (total=${manifest.totalMonoliths})`,
      content: bytesToBase64(new TextEncoder().encode(JSON.stringify(manifest))),
      branch,
      sha: manifestFile?.sha,
    });
    if (!isWriteSuccess(manifestResponse.status)) {
      throw new GithubSyncError(manifestResponse.status);
    }

    return { kind: "committed", committedThroughId, committedCount: pending.length };
  } catch (error) {
    const status = error instanceof GithubSyncError ? error.status : 0;
    return { kind: "deferred", status, backoffMs: backoffForRetry(retryCount) };
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Carries only a sanitized HTTP status — never a payload, header, or token. */
class GithubSyncError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`github_sync_status_${status}`);
    this.name = "GithubSyncError";
    this.status = status;
  }
}

interface RemoteFile {
  sha: string;
  bytes: Uint8Array;
}

interface WriteBody {
  message: string;
  content: string;
  branch: string;
  sha?: string;
}

function emptyManifest(): LedgerManifest {
  return { version: 1, totalMonoliths: 0, updatedAt: 0, shards: [] };
}

function parseManifest(bytes: Uint8Array): LedgerManifest {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<LedgerManifest>;
    return {
      version: typeof parsed.version === "number" ? parsed.version : 1,
      totalMonoliths: typeof parsed.totalMonoliths === "number" ? parsed.totalMonoliths : 0,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      shards: Array.isArray(parsed.shards) ? parsed.shards : [],
    };
  } catch {
    return emptyManifest();
  }
}

function githubHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "redact-ledger-worker/1.0",
  };
}

/** Fetch a file's `sha` + decoded bytes. Returns `null` on HTTP 404. */
async function readRemoteFile(
  contentsBase: string,
  branch: string,
  token: string,
  path: string,
): Promise<RemoteFile | null> {
  const response = await fetch(`${contentsBase}/${path}?ref=${encodeURIComponent(branch)}`, {
    headers: githubHeaders(token),
  });
  if (response.status === 404) return null;
  if (response.status !== 200) throw new GithubSyncError(response.status);

  const payload = (await response.json()) as { sha?: unknown; content?: unknown };
  if (typeof payload.sha !== "string" || typeof payload.content !== "string") {
    throw new GithubSyncError(422);
  }
  // GitHub returns newline-formatted Base64; base64ToBytes strips the newlines.
  return { sha: payload.sha, bytes: base64ToBytes(payload.content) };
}

/** PUT a file's new contents on the target branch. */
async function writeRemoteFile(
  contentsBase: string,
  token: string,
  path: string,
  body: WriteBody,
): Promise<Response> {
  return fetch(`${contentsBase}/${path}`, {
    method: "PUT",
    headers: { ...githubHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function isWriteSuccess(status: number): boolean {
  return status === 200 || status === 201;
}

function upsertShardEntry(
  manifest: LedgerManifest,
  index: number,
  file: string,
  orderedIds: number[],
): void {
  if (orderedIds.length === 0) return;
  const firstId = orderedIds[0];
  const lastId = orderedIds[orderedIds.length - 1];

  const existing = manifest.shards.find((shard) => shard.index === index);
  if (existing) {
    existing.file = file;
    existing.count = orderedIds.length;
    existing.firstId = Math.min(existing.firstId, firstId);
    existing.lastId = Math.max(existing.lastId, lastId);
    return;
  }

  const entry: ManifestShard = {
    index,
    file,
    count: orderedIds.length,
    firstId,
    lastId,
  };
  manifest.shards.push(entry);
  manifest.shards.sort((a, b) => a.index - b.index);
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) >>> 0) +
    (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) +
    bytes[offset + 3]
  );
}
