/**
 * REDACT — worker/src/index.ts
 *
 * Cloudflare Worker entrypoint: the HTTP router, strict CORS/Origin enforcement,
 * and the thin RPC bridge to the singleton `CityLedgerDO`.
 *
 * Endpoints (spec section 7):
 *   OPTIONS *        — strict CORS preflight
 *   POST /api/visit  — hash raw signals server-side, register/locate a monument
 *   GET  /api/live-tail — uncommitted records + observer count
 *   GET  /api/ws     — WebSocket upgrade, forwarded to the Durable Object
 *   GET  /api/health — liveness probe
 */

import { CityLedgerDO } from "./cityLedgerDO";
import { deriveHashes, validateSignals } from "./hash";
import type {
  ClientSignals,
  HealthResponse,
  LiveTailResponse,
  VisitResponse,
} from "../../shared/protocol";

// Re-exported so Wrangler registers the Durable Object class from the main module.
export { CityLedgerDO };

/** Bindings, vars, and secrets available to the Worker. */
export interface Env {
  CITY_LEDGER: DurableObjectNamespace;
  GITHUB_OWNER: string;
  GITHUB_REPO: string;
  GITHUB_DATA_BRANCH: string;
  ALLOWED_ORIGIN: string;
  GITHUB_TOKEN: string;
  HASH_PEPPER: string;
}

const MAX_VISIT_BODY_BYTES = 4096;
const CITY_LEDGER_NAME = "redact-global-city";

/** RPC surface the Worker calls on the Durable Object stub. */
interface CityLedgerRpc {
  registerVisit(input: { hashHex: string; dnaDigestHex: string }): Promise<VisitResponse>;
  getLiveTail(): Promise<LiveTailResponse>;
  fetch(request: Request): Promise<Response>;
}

async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const origin = request.headers.get("Origin");
  const cors = corsHeaders(origin, env);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: cors });
  }

  if (url.pathname === "/api/health" && request.method === "GET") {
    const body: HealthResponse = { ok: true, service: "redact-worker" };
    return jsonResponse(body, 200, cors);
  }

  if (url.pathname === "/api/visit" && request.method === "POST") {
    return handleVisit(request, env, cors);
  }

  if (url.pathname === "/api/live-tail" && request.method === "GET") {
    return handleLiveTail(env, cors);
  }

  if (url.pathname === "/api/ws" && request.method === "GET") {
    return handleWebSocket(request, env);
  }

  return errorResponse("NOT_FOUND", 404, cors);
}

/** POST /api/visit — strict Origin allowlist + body cap, then register at the DO. */
async function handleVisit(
  request: Request,
  env: Env,
  cors: Record<string, string>,
): Promise<Response> {
  if (!isAllowedOrigin(request.headers.get("Origin"), env)) {
    return errorResponse("ORIGIN_NOT_ALLOWED", 403, cors);
  }

  const declaredLength = Number.parseInt(request.headers.get("Content-Length") ?? "", 10);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_VISIT_BODY_BYTES) {
    return errorResponse("PAYLOAD_TOO_LARGE", 413, cors);
  }

  const rawBody = await request.text();
  if (new TextEncoder().encode(rawBody).byteLength > MAX_VISIT_BODY_BYTES) {
    return errorResponse("PAYLOAD_TOO_LARGE", 413, cors);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return errorResponse("INVALID_JSON", 400, cors);
  }

  const signals: ClientSignals | null = validateSignals(
    (parsed as { signals?: unknown } | null)?.signals,
  );
  if (!signals) {
    return errorResponse("INVALID_SIGNALS", 400, cors);
  }

  const { hashHex, dnaDigestHex } = await deriveHashes(request, signals, env.HASH_PEPPER);
  const result = await ledgerStub(env).registerVisit({ hashHex, dnaDigestHex });

  return jsonResponse(result, result.status === "created" ? 201 : 200, cors);
}

/** GET /api/live-tail — recent uncommitted records plus live observer count. */
async function handleLiveTail(env: Env, cors: Record<string, string>): Promise<Response> {
  const tail = await ledgerStub(env).getLiveTail();
  return jsonResponse(tail, 200, cors);
}

/** GET /api/ws — validate the upgrade + Origin, then hand off to the DO. */
async function handleWebSocket(request: Request, env: Env): Promise<Response> {
  const upgrade = request.headers.get("Upgrade");
  if (!upgrade || upgrade.toLowerCase() !== "websocket") {
    return errorResponse("UPGRADE_REQUIRED", 426);
  }
  if (!isAllowedOrigin(request.headers.get("Origin"), env)) {
    return errorResponse("ORIGIN_NOT_ALLOWED", 403);
  }
  return ledgerStub(env).fetch(request);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function ledgerStub(env: Env): CityLedgerRpc {
  const id = env.CITY_LEDGER.idFromName(CITY_LEDGER_NAME);
  return env.CITY_LEDGER.get(id) as unknown as CityLedgerRpc;
}

function allowlist(env: Env): string[] {
  return env.ALLOWED_ORIGIN.split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/** Strict match: an Origin is allowed only if it exactly equals an allowlist entry. */
function isAllowedOrigin(origin: string | null, env: Env): boolean {
  if (!origin) return false;
  return allowlist(env).includes(origin);
}

function corsHeaders(origin: string | null, env: Env): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    Vary: "Origin",
  };
  // Only ever echo the origin back when it strictly matches the allowlist.
  if (origin && isAllowedOrigin(origin, env)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function jsonResponse(
  body: unknown,
  status: number,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

/** Sanitized machine-code error body — never a stack trace or secret. */
function errorResponse(
  code: string,
  status: number,
  headers: Record<string, string> = {},
): Response {
  return jsonResponse({ error: code }, status, headers);
}

const worker: ExportedHandler<Env> = {
  fetch(request, env) {
    return handleRequest(request, env);
  },
};

export default worker;
