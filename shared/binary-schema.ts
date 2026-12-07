/**
 * REDACT — shared/binary-schema.ts
 *
 * Pure isomorphic TypeScript. ZERO DOM, ZERO Node, ZERO Cloudflare APIs.
 *
 * The canonical architectural record for a single monolith is EXACTLY 24 bytes,
 * encoded Big-Endian via DataView. This module is the single source of truth for
 * that layout, the deterministic derivation of every field from the server-side
 * `dnaDigest`, the mulberry32 PRNG used for sub-volume variation, and the
 * stack-safe Base64 chunk helpers required to ship large binary shards on V8.
 */

/** Every monolith permanently occupies exactly 24 bytes. */
export const RECORD_BYTE_SIZE = 24;

/** A single shard file holds at most 10,000 records (240,000 bytes, ~234 KB). */
export const SHARD_RECORD_CAPACITY = 10_000;

/** Shard file name derived from a monument id. */
export function shardFileName(monumentId: number): string {
  const shardIdx = Math.floor((monumentId - 1) / SHARD_RECORD_CAPACITY);
  return `shard-${String(shardIdx).padStart(3, "0")}.bin`;
}

/** Shard index derived from a monument id (0-based). */
export function shardIndex(monumentId: number): number {
  return Math.floor((monumentId - 1) / SHARD_RECORD_CAPACITY);
}

/**
 * Decoded, semantically-named view of the 24-byte record. Fields map 1:1 to the
 * on-disk byte layout so `encodeMonumentRecord(decodeMonumentRecord(b)) === b`.
 */
export interface MonumentRecord {
  /** bytes 0..3  — sequential 1-based ID; maps to an exact (gx, gz) city parcel. */
  monumentId: number;
  /** bytes 4..7  — unix seconds at inscription. */
  createdAt: number;
  /** bytes 8..11 — seeds mulberry32 for deterministic sub-volume variation. */
  geometrySeed: number;
  /** byte 12 — 0..7 architectural typology. */
  archetype: number;
  /** byte 13 — raw height class byte (interpret via heightMetersFromClass). */
  heightClass: number;
  /** byte 14 — raw footprint byte (upper nibble width, lower nibble depth). */
  footprintRatio: number;
  /** byte 15 — raw tier/cantilever byte. */
  tierAndCantilever: number;
  /** byte 16 — 0..4 facade pattern. */
  facadePattern: number;
  /** byte 17 — raw material tone byte (shade / weathering / accent). */
  materialTone: number;
  /** byte 18 — raw beacon profile byte (mode / pulse phase). */
  beaconProfile: number;
  /** byte 19 — 0..3 quarter-turn rotation (0, 90, 180, 270 degrees). */
  rotationQuarter: number;
  /** bytes 20..23 — irreversible display serial, formatted RDCT-XXXXXXXX. */
  shortSig: number;
}

/** Human readable architectural typology names, indexed by `archetype` (0..7). */
export const ARCHETYPE_LABELS: readonly string[] = [
  "STEPPED ZIGGURAT",
  "CANTILEVERED SLAB",
  "BRISE-SOLEIL RIBBED TOWER",
  "TWIN-CORE SKYBRIDGE",
  "BUNKER BASTION",
  "FACETED CONCRETE SILO",
  "WAFFLE MEGABLOCK",
  "CHAMFERED OBELISK",
];

/** Human readable facade pattern names, indexed by `facadePattern` (0..4). */
export const FACADE_LABELS: readonly string[] = [
  "VERTICAL BRISE-SOLEIL FINS",
  "WAFFLE COFFERED EXO-GRID",
  "HORIZONTAL RECESSED BUNKER SLITS",
  "RAW MONOLITH SCORED SLAB",
  "STEPPED STRUCTURAL BUTTRESS RIBS",
];

/** Format a 32-bit serial as the HUD display id `RDCT-XXXXXXXX`. */
export function formatShortSig(shortSig: number): string {
  return `RDCT-${(shortSig >>> 0).toString(16).toUpperCase().padStart(8, "0")}`;
}

// ---------------------------------------------------------------------------
// Deterministic PRNG
// ---------------------------------------------------------------------------

/**
 * Mulberry32 — a fast, deterministic, well-distributed 32-bit PRNG.
 * Returns a function producing floats in [0, 1).
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function next(): number {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Encoding / decoding — strict Big-Endian via DataView
// ---------------------------------------------------------------------------

/** Encode a full record. Always returns a fresh 24-byte Uint8Array. */
export function encodeMonumentRecord(rec: MonumentRecord): Uint8Array {
  const out = new Uint8Array(RECORD_BYTE_SIZE);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, rec.monumentId >>> 0, false);
  dv.setUint32(4, rec.createdAt >>> 0, false);
  dv.setUint32(8, rec.geometrySeed >>> 0, false);
  dv.setUint8(12, rec.archetype & 0xff);
  dv.setUint8(13, rec.heightClass & 0xff);
  dv.setUint8(14, rec.footprintRatio & 0xff);
  dv.setUint8(15, rec.tierAndCantilever & 0xff);
  dv.setUint8(16, rec.facadePattern & 0xff);
  dv.setUint8(17, rec.materialTone & 0xff);
  dv.setUint8(18, rec.beaconProfile & 0xff);
  dv.setUint8(19, rec.rotationQuarter & 0xff);
  dv.setUint32(20, rec.shortSig >>> 0, false);
  return out;
}

/**
 * Decode a record from `bytes`, reading Big-Endian starting at `byteOffset`.
 * Throws if fewer than 24 bytes remain at the given offset.
 */
export function decodeMonumentRecord(bytes: Uint8Array, byteOffset = 0): MonumentRecord {
  if (byteOffset < 0 || byteOffset + RECORD_BYTE_SIZE > bytes.length) {
    throw new RangeError(
      `decodeMonumentRecord: need ${RECORD_BYTE_SIZE} bytes at offset ${byteOffset}, have ${bytes.length}`,
    );
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset + byteOffset, RECORD_BYTE_SIZE);
  return {
    monumentId: dv.getUint32(0, false),
    createdAt: dv.getUint32(4, false),
    geometrySeed: dv.getUint32(8, false),
    archetype: dv.getUint8(12),
    heightClass: dv.getUint8(13),
    footprintRatio: dv.getUint8(14),
    tierAndCantilever: dv.getUint8(15),
    facadePattern: dv.getUint8(16),
    materialTone: dv.getUint8(17),
    beaconProfile: dv.getUint8(18),
    rotationQuarter: dv.getUint8(19),
    shortSig: dv.getUint32(20, false),
  };
}

/** Decode a whole shard buffer. Validates that the length is an exact multiple of 24. */
export function decodeShardBuffer(buffer: ArrayBuffer): MonumentRecord[] {
  if (buffer.byteLength % RECORD_BYTE_SIZE !== 0) {
    throw new RangeError(
      `decodeShardBuffer: byteLength ${buffer.byteLength} is not a multiple of ${RECORD_BYTE_SIZE}`,
    );
  }
  const bytes = new Uint8Array(buffer);
  const count = bytes.length / RECORD_BYTE_SIZE;
  const out: MonumentRecord[] = new Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = decodeMonumentRecord(bytes, i * RECORD_BYTE_SIZE);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Deterministic derivation from the server-side dnaDigest
// ---------------------------------------------------------------------------

/**
 * Derive the full 24-byte record from `(monumentId, createdAt, dnaDigest)`.
 * `dnaDigest` is a 32-byte domain-separated HMAC digest; only its first 16 bytes
 * are consumed here, so callers may pass a longer digest safely.
 */
export function deriveMonumentRecord(
  monumentId: number,
  createdAt: number,
  dnaDigest: Uint8Array,
): MonumentRecord {
  if (dnaDigest.length < 16) {
    throw new RangeError("deriveMonumentRecord: dnaDigest must be at least 16 bytes");
  }
  const d = dnaDigest;
  const geometrySeed =
    ((d[0] << 24) >>> 0) + (d[1] << 16) + (d[2] << 8) + d[3];
  const shortSig =
    ((d[12] << 24) >>> 0) + (d[13] << 16) + (d[14] << 8) + d[15];

  return {
    monumentId: monumentId >>> 0,
    createdAt: createdAt >>> 0,
    geometrySeed: geometrySeed >>> 0,
    archetype: d[4] & 0x07,
    heightClass: d[5] & 0xff,
    footprintRatio: d[6] & 0xff,
    tierAndCantilever: d[7] & 0xff,
    facadePattern: d[8] % 5,
    materialTone: d[9] & 0xff,
    beaconProfile: d[10] & 0xff,
    rotationQuarter: d[11] & 0x03,
    shortSig: shortSig >>> 0,
  };
}

// ---------------------------------------------------------------------------
// Byte field interpretation helpers (pure, isomorphic)
// ---------------------------------------------------------------------------

/**
 * Non-linear brutalist height curve from the raw height class byte.
 * Mostly mid-rise (24–75 m), rarer monumental megatowers (80–145 m),
 * and occasional squat bunkers (14–24 m).
 */
export function heightMetersFromClass(heightClass: number): number {
  const t = (heightClass & 0xff) / 255;
  if (t < 0.2) {
    // Squat bunker band.
    return lerp(14, 24, t / 0.2);
  }
  if (t < 0.82) {
    // Dominant mid-rise band.
    return lerp(24, 75, (t - 0.2) / (0.82 - 0.2));
  }
  // Rare monumental megatower band.
  return lerp(80, 145, (t - 0.82) / (1 - 0.82));
}

/** Width/depth factors (0.55..0.88 of the parcel) decoded from the footprint byte. */
export function footprintFactors(footprintRatio: number): { width: number; depth: number } {
  const upper = (footprintRatio >> 4) & 0x0f;
  const lower = footprintRatio & 0x0f;
  return {
    width: 0.55 + (upper / 15) * 0.33,
    depth: 0.55 + (lower / 15) * 0.33,
  };
}

/** Tier count (1..6) and cantilever parameters decoded from the tier/cantilever byte. */
export function tierAndCantileverParts(tierAndCantilever: number): {
  tierCount: number;
  cantileverDirection: number;
  overhangIntensity: number;
} {
  const upper = (tierAndCantilever >> 4) & 0x0f;
  const lower = tierAndCantilever & 0x0f;
  return {
    tierCount: (upper % 6) + 1,
    cantileverDirection: (lower >> 2) & 0x03,
    overhangIntensity: lower & 0x03,
  };
}

/** Decode the material tone byte into shade index, weathering intensity, accent variant. */
export function materialToneParts(materialTone: number): {
  shadeIndex: number; // 0..3 -> locked concrete palette shades
  weathering: number; // 0..7
  accentVariant: number; // 0..7
} {
  return {
    shadeIndex: materialTone & 0x03,
    weathering: (materialTone >> 2) & 0x07,
    accentVariant: (materialTone >> 5) & 0x07,
  };
}

/** Decode the beacon profile byte into light mode (0..3) and pulse phase offset (0..63). */
export function beaconParts(beaconProfile: number): { mode: number; pulsePhase: number } {
  return {
    mode: beaconProfile & 0x03,
    pulsePhase: (beaconProfile >> 2) & 0x3f,
  };
}

/** Quarter-turn rotation (0..3) to radians. */
export function rotationQuarterRadians(rotationQuarter: number): number {
  return (rotationQuarter & 0x03) * (Math.PI / 2);
}

function lerp(a: number, b: number, t: number): number {
  const c = t < 0 ? 0 : t > 1 ? 1 : t;
  return a + (b - a) * c;
}

// ---------------------------------------------------------------------------
// Stack-safe Base64 chunk helpers
// ---------------------------------------------------------------------------

const BASE64_CHUNK = 8192;

/**
 * Encode bytes to Base64 in fixed-size chunks. Never calls
 * `String.fromCharCode(...bytes)` on a whole large shard, which would throw
 * `RangeError: Maximum call stack size exceeded` inside V8 / Cloudflare Workers.
 */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK) {
    const end = Math.min(i + BASE64_CHUNK, bytes.length);
    let chunkStr = "";
    for (let j = i; j < end; j++) {
      chunkStr += String.fromCharCode(bytes[j]);
    }
    binary += chunkStr;
  }
  return btoa(binary);
}

/** Decode a Base64 string to bytes. Strips embedded newlines first (GitHub Contents API). */
export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/[\r\n]/g, "");
  const binary = atob(clean);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/** Concatenate an array of Uint8Arrays into one fresh Uint8Array. */
export function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}
