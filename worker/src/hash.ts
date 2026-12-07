/**
 * REDACT — worker/src/hash.ts
 *
 * Canonical signal normalization + irreversible HMAC-SHA256 derivation.
 *
 * The raw visitor IP and User-Agent are normalized into a deterministic canonical
 * string, then run through HMAC-SHA256 keyed by the server-only `HASH_PEPPER`.
 * Only the resulting digests ever leave this module: the raw signals are never
 * logged, persisted, or forwarded (see spec section 2.6 / section 4 step 2).
 */

import type { ClientSignals } from "../../shared/protocol";

/** Hard cap mirroring the client collector (spec section 4 step 1). */
const MAX_USER_AGENT_LENGTH = 300;

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const IPV4_MAPPED_RE = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;

/** Result of `deriveHashes`. `dnaDigest` is 32 bytes; its hex form crosses the RPC boundary. */
export interface DerivedHashes {
  /** 64-character lowercase hex HMAC-SHA256 of the canonical signal string. */
  hashHex: string;
  /** 32-byte domain-separated digest used to derive the 24-byte monument record. */
  dnaDigest: Uint8Array;
  /** Hex form of `dnaDigest`, forwarded to the Durable Object instead of the bytes. */
  dnaDigestHex: string;
}

/**
 * Normalize a visitor IP: IPv4 kept verbatim, IPv4-mapped IPv6 unwrapped to its
 * embedded IPv4, and native IPv6 reduced to its /64 network prefix so transient
 * OS privacy-address rotation does not fabricate duplicate visitors.
 */
export function normalizeIp(rawIp: string | null | undefined): string {
  const ip = (rawIp ?? "").trim();
  if (ip.length === 0) return "127.0.0.1";

  const mapped = ip.match(IPV4_MAPPED_RE);
  if (mapped) return mapped[1];

  if (IPV4_RE.test(ip)) return ip;

  return ipv6NetworkPrefix64(ip);
}

/** Reduce any IPv6 literal to its canonical lowercase /64 prefix (first 4 hextets). */
function ipv6NetworkPrefix64(ip: string): string {
  const withoutZone = ip.split("%")[0];
  const addr = withoutZone.replace(/^\[|\]$/g, "");
  const hasElision = addr.includes("::");
  const segments = addr.split("::");

  const head = segments[0] ? segments[0].split(":") : [];
  const tail = hasElision && segments[1] ? segments[1].split(":") : [];

  const groups = hasElision
    ? [
        ...head,
        ...new Array<string>(Math.max(0, 8 - head.length - tail.length)).fill("0"),
        ...tail,
      ]
    : head;

  const hextets: string[] = [];
  for (let i = 0; i < 4; i++) {
    hextets.push((groups[i] ?? "0").toLowerCase().padStart(4, "0"));
  }
  return hextets.join(":");
}

/**
 * Validate an untrusted `signals` payload into a well-typed `ClientSignals`.
 * Returns `null` when the shape is wrong. The User-Agent is capped defensively.
 */
export function validateSignals(input: unknown): ClientSignals | null {
  if (typeof input !== "object" || input === null) return null;
  const record = input as Record<string, unknown>;

  const userAgent = readString(record.userAgent);
  const platform = readString(record.platform);
  const language = readString(record.language);
  const timezone = readString(record.timezone);
  const screen = readString(record.screen);
  const webglRenderer = readString(record.webglRenderer);
  const cores =
    typeof record.cores === "number" && Number.isFinite(record.cores)
      ? record.cores
      : null;

  if (
    userAgent === null ||
    platform === null ||
    language === null ||
    timezone === null ||
    screen === null ||
    webglRenderer === null ||
    cores === null
  ) {
    return null;
  }

  return {
    userAgent: userAgent.slice(0, MAX_USER_AGENT_LENGTH),
    platform,
    language,
    timezone,
    screen,
    cores,
    webglRenderer,
  };
}

/**
 * Build the exact canonical string used as the HMAC message:
 * `v1|ip=<normalizedIp>|ua=<normalizedUa>|sc=<screen>|tz=<timezone>|lg=<language>|pl=<platform>|cr=<cores>|gl=<webglRenderer>`
 */
export function canonicalSignalString(
  normalizedIp: string,
  signals: ClientSignals,
): string {
  return [
    "v1",
    `ip=${normalizedIp}`,
    `ua=${signals.userAgent.slice(0, MAX_USER_AGENT_LENGTH)}`,
    `sc=${signals.screen}`,
    `tz=${signals.timezone}`,
    `lg=${signals.language}`,
    `pl=${signals.platform}`,
    `cr=${signals.cores}`,
    `gl=${signals.webglRenderer}`,
  ].join("|");
}

/**
 * Derive both digests for a request. Reads `CF-Connecting-IP`, normalizes it,
 * builds the canonical string, and returns the primary hash plus the
 * domain-separated DNA digest. Raw signals are never retained.
 */
export async function deriveHashes(
  request: Request,
  signals: ClientSignals,
  pepper: string,
): Promise<DerivedHashes> {
  const normalizedIp = normalizeIp(request.headers.get("CF-Connecting-IP"));
  const encoder = new TextEncoder();
  const pepperBytes = encoder.encode(pepper);

  const primaryDigest = await hmacSha256(
    pepperBytes,
    encoder.encode(canonicalSignalString(normalizedIp, signals)),
  );
  const hashHex = bytesToHex(primaryDigest);

  const dnaDigest = await hmacSha256(pepperBytes, encoder.encode(`dna:${hashHex}`));
  return { hashHex, dnaDigest, dnaDigestHex: bytesToHex(dnaDigest) };
}

/** HMAC-SHA256 over `message` keyed by `keyBytes`. */
async function hmacSha256(keyBytes: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, message);
  return new Uint8Array(signature);
}

/** Lowercase hex encoding. */
export function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/** Decode a hex string (as produced by `bytesToHex`) back into bytes. */
export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.length % 2 === 0 ? hex : `0${hex}`;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function readString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
