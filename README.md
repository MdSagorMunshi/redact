# REDACT

**Real-time 3D Brutalist Monolith City** — a zero-cost, production-grade web application.

Every unique visitor's browser & connection signals are irreversibly converted (HMAC-SHA256)
into a compact **24-byte architectural record** that deterministically spawns a brutalist
concrete monolith in an infinite, procedurally-expanding city. New monoliths propagate live to
all connected clients over WebSockets and are batched into binary shards on a public GitHub
branch (`ledger-data`). An exact-hash dedup filter guarantees returning visitors never create
duplicates — they simply locate their existing monument.

---

## Architecture (three strictly isolated packages)

```
redact/
├── shared/   # Pure isomorphic TypeScript ONLY (ZERO DOM, ZERO Node, ZERO Cloudflare APIs)
├── web/      # FRONTEND ONLY  -> Cloudflare Workers static assets (Vite + React 19 + vanilla Three.js)
└── worker/   # BACKEND ONLY    -> Cloudflare Workers (API + WebSocket + GitHub auto-commit)
```

- **`shared/`** holds the frozen contract: the exact 24-byte Big-Endian binary schema, the
  deterministic spiral parcel solver, and every REST/WebSocket interface. Both other packages
  import it directly, so the protocol can never silently drift.
- **`web/`** builds a static SPA (`web/dist`). It contains **no backend logic** and **no
  `functions/` directory**. All API, WebSocket, dedup, and GitHub logic lives in `worker/`.
- **`worker/`** is a standalone Worker. Its `CityLedgerDO` is a SQLite-backed Durable Object
  (singleton `redact-global-city`).

---

## 1. Initialize the `ledger-data` branch (once, orphan branch)

The Worker only ever commits data to an isolated `ledger-data` branch — never to `main` — so the
automated data commits can never trigger redundant Cloudflare Pages frontend rebuilds.

```bash
git checkout --orphan ledger-data
git rm -rf .
mkdir -p shards
printf '{"version":1,"totalMonoliths":0,"updatedAt":0,"shards":[]}\n' > shards/manifest.json
git add shards/manifest.json
git commit -m "chore(ledger): initialize empty redact ledger"
git push -u origin ledger-data
git checkout main
```

---

## 2. Local frontend preview (zero secrets, zero backend)

The app works fully out of the box using a deterministic local archive of 1,500 monoliths.

```bash
cd web
npm install
npm run seed:local      # writes web/public/dev-shards/{shard-000.bin,manifest.json}
npm run dev
```

Open the printed URL. The HUD shows `MODE: LOCAL ARCHIVE` and `SYNC: LOCAL`. A deterministic
monument is derived for the current browser and rises from the deck.

---

## 3. Full-stack local development (Worker + SQLite DO + frontend)

Terminal 1 — the Worker with a local SQLite Durable Object:

```bash
cd worker
npm install
cp .dev.vars.example .dev.vars     # HASH_PEPPER="dev-local-pepper", GITHUB_TOKEN="DRY_RUN"
npx wrangler dev                   # serves on http://127.0.0.1:8787
```

Terminal 2 — the frontend pointed at the local Worker:

```bash
cd web
VITE_WORKER_URL=http://127.0.0.1:8787 npm run dev
```

With `GITHUB_TOKEN="DRY_RUN"` the Worker never contacts GitHub; the batched commit step logs
`[REDACT DRY-RUN] ...` and exits cleanly.

> `.dev.vars` is gitignored. Never commit it.

---

## 4. Zero-leak production deployment

### 4a. Create a least-privilege GitHub Fine-Grained PAT

- Token type: **Fine-Grained Personal Access Token** (never a Classic PAT).
- Repository access: **Only select repositories** → select ONLY this single `redact` repository.
- Permissions: **Repository permissions → Contents: Read and write**. Every other permission set
  to **No access**.

### 4b. Fill in the public `vars` in `worker/wrangler.jsonc`

```jsonc
"vars": {
  "GITHUB_OWNER": "MdSagorMunshi",
  "GITHUB_REPO": "redact",
  "GITHUB_DATA_BRANCH": "ledger-data",
  "ALLOWED_ORIGIN": "http://localhost:5173,http://127.0.0.1:5173,https://redact.layek.workers.dev"
}
```

### 4c. Upload secrets via CLI and deploy the Worker

Secrets are **never** written to any file — they are uploaded directly to Cloudflare:

```bash
cd worker
npx wrangler secret put GITHUB_TOKEN
npx wrangler secret put HASH_PEPPER
npx wrangler deploy
```

### 4d. Deploy `web/` as Cloudflare Workers static assets

`web/wrangler.jsonc` declares the site as a Worker serving the built SPA (`main` branch, root
directory `web`, output directory `dist`):

```jsonc
{
  "name": "redact",
  "compatibility_date": "2025-07-18",
  "assets": { "directory": "./dist", "not_found_handling": "single-page-application" }
}
```

Set ONLY these public environment variables (no secrets — anything prefixed `VITE_` is inlined
into the public browser bundle), build, then deploy:

```bash
cd web
VITE_WORKER_URL=https://redact-worker.layek.workers.dev \
VITE_GITHUB_RAW_BASE=https://raw.githubusercontent.com/MdSagorMunshi/redact/ledger-data/shards \
npm run build
npx wrangler deploy
```

---

## Security model (zero secret leakage)

- `GITHUB_TOKEN` and `HASH_PEPPER` exist **only** as Cloudflare Worker secrets. They are never
  placed anywhere inside `web/`, never prefixed `VITE_`, and never echoed in logs or HTTP
  responses (only sanitized machine codes such as `{ "error": "SYNC_DEFERRED" }`).
- Visitor signals are hashed server-side; the raw IP, User-Agent, and fingerprint are discarded
  immediately after the HMAC is computed. Only the 24-byte architectural record is ever stored.
- The Worker enforces a strict `Origin` allowlist and a `<= 4096` byte body cap on `POST /api/visit`.
- Root `.gitignore` excludes `.dev.vars`, `.dev.vars.*`, `.env*`, and `web/public/dev-shards/`.

---

## Free-tier footprint

| Layer | Service | Free tier |
|---|---|---|
| Frontend | Cloudflare Workers static assets | static, unlimited bandwidth |
| API + WS | Cloudflare Workers | 100,000 requests/day |
| State | SQLite Durable Objects | 5 GB storage, 5M reads/day, 100k writes/day |
| Ledger | GitHub public repo (`raw.githubusercontent.com`) | served directly to browsers, `Access-Control-Allow-Origin: *` |
