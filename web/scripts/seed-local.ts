/**
 * REDACT — web/scripts/seed-local.ts
 *
 * Executable (`npm run seed:local`, via `tsx`) generator of 1,500 deterministic
 * brutalist monoliths. Uses the EXACT shared 24-byte Big-Endian encoder, so the
 * emitted shard is byte-for-byte what the Worker would commit to GitHub.
 *
 * Outputs (relative to `web/`):
 *   web/public/dev-shards/shard-000.bin   -> 1,500 * 24 = 36,000 bytes
 *   web/public/dev-shards/manifest.json
 *
 * The script imports `shared/` via RELATIVE paths so `tsx` resolves them without
 * any `@shared` alias. Re-running yields identical bytes: every field including
 * `dnaDigest` and `createdAt` is a pure function of the monument id.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  RECORD_BYTE_SIZE,
  deriveMonumentRecord,
  encodeMonumentRecord,
  mulberry32,
} from "../../shared/binary-schema";
import { getParcelCoords } from "../../shared/grid-layout";
import type { LedgerManifest } from "../../shared/protocol";

const __dirname = dirname(fileURLToPath(import.meta.url));

const MONOLITH_COUNT = 1500;
/** 2026-01-01T00:00:00Z — fixed so output is reproducible. */
const CREATED_BASE = 1767225600;
/** Deterministic 10-minute inscription cadence per id. */
const CREATED_STEP = 600;

/**
 * Deterministic 32-byte pseudo `dnaDigest` derived purely from the monument id.
 * Stands in for the server-side pepped HMAC-SHA256 `dna:` digest without
 * needing any secret or Node crypto — output is stable run to run.
 */
function dnaForId(monumentId: number): Uint8Array {
  const rng = mulberry32((monumentId * 2654435761) >>> 0);
  const dna = new Uint8Array(32);
  for (let i = 0; i < dna.length; i++) {
    dna[i] = Math.floor(rng() * 256) & 0xff;
  }
  return dna;
}

function main(): void {
  const bytes = new Uint8Array(MONOLITH_COUNT * RECORD_BYTE_SIZE);

  for (let id = 1; id <= MONOLITH_COUNT; id++) {
    const createdAt = CREATED_BASE + id * CREATED_STEP;
    const record = deriveMonumentRecord(id, createdAt, dnaForId(id));
    const encoded = encodeMonumentRecord(record);
    bytes.set(encoded, (id - 1) * RECORD_BYTE_SIZE);
  }

  // Sanity: verify every id maps to a unique parcel (spiral uniqueness gate).
  const seen = new Set<string>();
  for (let id = 1; id <= MONOLITH_COUNT; id++) {
    const c = getParcelCoords(id);
    const key = `${c.gx},${c.gz}`;
    if (seen.has(key)) {
      throw new Error(`seed-local: parcel collision at monument ${id} (${key})`);
    }
    seen.add(key);
  }

  const manifest: LedgerManifest = {
    version: 1,
    totalMonoliths: MONOLITH_COUNT,
    updatedAt: CREATED_BASE + MONOLITH_COUNT * CREATED_STEP,
    shards: [
      {
        index: 0,
        file: "shard-000.bin",
        count: MONOLITH_COUNT,
        firstId: 1,
        lastId: MONOLITH_COUNT,
      },
    ],
  };

  const outDir = resolve(__dirname, "..", "public", "dev-shards");
  mkdirSync(outDir, { recursive: true });

  const shardPath = resolve(outDir, "shard-000.bin");
  const manifestPath = resolve(outDir, "manifest.json");
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;

  writeFileSync(shardPath, bytes);
  writeFileSync(manifestPath, manifestJson, "utf8");

  console.log("[REDACT SEED] deterministic local ledger written");
  console.log(`[REDACT SEED] ${shardPath} -> ${bytes.byteLength} bytes (${MONOLITH_COUNT} records)`);
  console.log(`[REDACT SEED] ${manifestPath} -> ${Buffer.byteLength(manifestJson, "utf8")} bytes`);
}

main();
