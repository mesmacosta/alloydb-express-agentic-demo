# ⚡ IdeaVault: In-SQL Multi-Agent Idea Roundtable & "Second Brain" on AlloyDB Express

Companion workspace for:  
**"From Idea to Execution: Escaping the Graveyard of Good Ideas on AlloyDB Express"**

IdeaVault pairs **Google Cloud AlloyDB Express** (PostgreSQL 18, fast scripted provisioning (~26s), 50 CU-hours/month Free Tier, and 15-minute scale-to-zero compute) with a zero-build two-tab **Multi-Agent Idea Roundtable & Vault** web app and an **MCP Server** so coding agents like **Antigravity** share persistent semantic memory across sessions.

## Architecture Highlights

- **Public-Repo Safe & Strict Guardrails:** Zero project IDs, numbers, emails, or passwords are committed anywhere. All DB/GCP operations read the gitignored `0600` root `.env` (`ideavault/src/config.js` via `O_NOFOLLOW` + `dotenv.parse()`), enforcing project, ADC, and non-loopback TLS locks (see root [README.md](../README.md) and [SECURITY.md](../SECURITY.md)).
- **Zero-Wake Standby Boot (`0` PG Sockets on Load):** `npm --prefix ideavault start` serves static assets, `/api/standby`, and `/api/stream` (SSE) with **zero PostgreSQL connections**. Starting with `IDEAVAULT_PROTOTYPE_MODE=1` previews the UI safely without `.env` (`503 PROTOTYPE_MODE` on DB routes), while offline **Replay Demo (Loop)** runs purely in browser JS (`js/demo-driver.js`). AlloyDB Express wakes only on explicit user actions (`Run Roundtable`, `Promote to Vault`, `Sync DB`, `Wake & Load Vault`, saving/triaging ideas, arming `Live Radar`, or an MCP tool call).
- **100% In-Database AI + Zero ML Bloat (`package.json` = 5 Dependencies):** `schema.sql` generates 768-d `text-embedding-005` vectors automatically (`GENERATED ALWAYS AS ... STORED`) indexed with `pgvector` HNSW, while the Roundtable calls parameterized `ai.generate(prompt => $1, model_id => $2)` (allowlisted default `gemini-3.1-flash-lite`) directly inside SQL over a single pooled PostgreSQL connection (`roundtable_runs`, capped at the last 25 unpromoted runs).
- **Four Complementary Agent Workflows:**
  1. **Multi-Agent Idea Roundtable (`src/roundtable.js`):** Runs `Architect` (`PROPOSE`) -> `AlloyDB pgvector` (`OVERLAP_CHECK`) -> `Skeptic` (`CRITIQUE`) -> `Scope Cutter` (`REFINE_VERDICT` Before/After Diff) on one pooled client, enforced by fail-closed `.local/activity.jsonl` `ROUNDTABLE_*` caps, immediate `202` `STOP` (`pg_cancel_backend()` -> `2.5s` `pg_terminate_backend()`), and transactional `FOR UPDATE` promotion into `ideas`.
  2. **2D Semantic Memory Map (`src/constellation.js`):** Computes 2D node positions and top-3 (`>= 0.50`) cosine edges on the server via Classical MDS without shipping raw 768-d float arrays over HTTP.
  3. **Live IDE MCP Memory (`src/mcp-server.js`):** Exposes `save_idea` (with a `>= 85%` pre-insert `pgvector` duplicate guard bypassable via `force: true`), `search_similar_ideas`, and `triage_idea` over stdio; `ActivityTailer` + `SseHub` (`src/live-stream.js`) pulse the **Antigravity IDE (MCP Dock)** SVG card live and schedule safe non-interrupting Vault refreshes.
  4. **Agent Sandbox Suite (`scripts/test-agent-sandbox.js`):** Verifies live `embedding('text-embedding-005', ...)` ranking and pipeline transitions directly against AlloyDB Express.
- **Zero-Trust Connectivity:** Connects over IAM + mTLS 1.3 via SHA-256-verified `alloydb-auth-proxy --public-ip` (Node.js `pg`, no local `psql` needed) or `google-cloud-alloydb-connector` (`python_example/`).

---

## Web App Routes & Local State Cache

### HTTP & SSE Endpoints (`src/server.js`, `src/routes/`)

| Method & Path | Purpose | DB Wake? |
| --- | --- | --- |
| `GET /api/standby` | Hydrates `prototypeMode`, 4 starter presets, cached `lastRun`/`hasDemoRuns`, 2D Constellation, recent `.local/activity.jsonl` events, MTD budget gauges, and `poolStats` | **No** (`0` sockets) |
| `GET /api/stream` | Permanently open SSE hub (`max 4` tabs, `20s` keepalive, live `roundtable_update` frames, MCP `activity`, `vault_sync`, `constellation_update`) | **No** (`0` sockets) |
| `POST /api/roundtable/start` | Starts single-flight 4-step in-SQL Roundtable (`202` accepted, `409` active conflict, `429` budget/cooldown cap, `503 PROTOTYPE_MODE` if `.env`-less preview) | On `/start` |
| `POST /api/roundtable/stop` | Immediate `202` return; aborts turns & issues `pg_cancel_backend()` -> `2.5s` `pg_terminate_backend()` | If active |
| `POST /api/roundtable/:id/promote` | Transactional `SELECT ... FOR UPDATE` promotion into `ideas` (`201` created, `409 ALREADY_PROMOTED` + existing `ideaId`) | Yes |
| `POST /api/roundtable/reset` | Clears `roundtable_runs` (preserving all `ideas` rows); short-circuits at `0` sockets when `!hasDemoRuns && !force` | Only if demo runs exist |
| `POST /api/constellation/sync` | Fetches stored ideas (`listIdeas`) + similarity pairs (`fetchConstellationInputs`) and recomputes MDS | Yes |
| `GET /api/health`, `GET /api/ideas`, `GET /api/ideas/related`, `POST /api/ideas`, `POST /api/ideas/seed-demo`, `PATCH /api/ideas/:id/status` | IdeaVault CRUD, cosine Radar search (MTD char cap checked), demo spark seeding, and status triage | Yes |

### `.local/` Cache & `ROUNDTABLE_*` Circuit Breakers

- **Two-File Local State (gitignored, `0700` `.local/` dir, `0600` files):**
  - `.local/activity.jsonl`: Append-only `v: 1` lockstep ledger shared with Python [`../scripts/dashboard.sh`](../scripts/dashboard.sh). Hydrates MTD embedding chars (`ROUNDTABLE_MAX_EMBED_CHARS_PER_MONTH`, default `100000`), UTC daily/monthly Roundtable runs (`ROUNDTABLE_MAX_RUNS_PER_DAY` default `20`, `ROUNDTABLE_MAX_RUNS_PER_MONTH` default `200`), and MTD estimated LLM spend (`ROUNDTABLE_MAX_EST_USD_CENTS_PER_MONTH`, default `100` = `$1.00`, max `500`, using a conservative `OUTPUT_THINKING_FLOOR = 2048` tokens/call). Live runs fail closed if disabled (`IDEAVAULT_ACTIVITY_LOG=off`) or symlinked.
  - `.local/mission-cache.json`: Atomic `0600` store tracking `{ version: 1, constellation, hasDemoRuns, lastRun }` via `O_EXCL|O_NOFOLLOW` temp files.
- **Clamped `ROUNDTABLE_*` Env Overrides (`src/config.js`):** All limits clamp strictly server-side (`ROUNDTABLE_MAX_CALLS_PER_RUN` `3..4`, `ROUNDTABLE_COOLDOWN_MS` `1000..30000`, `ROUNDTABLE_STATEMENT_TIMEOUT_MS` `10000..60000`, `ROUNDTABLE_CONNECT_TIMEOUT_MS` `5000..60000`) plus allowlisted `ROUNDTABLE_MODEL_ID` (`gemini-3.1-flash-lite`, `gemini-2.5-flash-lite`, `gemini-2.5-flash`).

### Module Map (`ideavault/`)

- `src/config.js`, `src/host-guard.js`, `src/activity-log.js`, `src/schemas.js`: Strict `0600` `dotenv.parse()` loader, clamped `ROUNDTABLE_*` limits, loopback `Host` + non-safe-method `Origin`/`415` middleware (`createSecurityMiddleware`), shared `zod` & SQL XML/JSON output parsers (`parseAgentJson`), lockstep `v: 1` logger.
- `src/db.js`, `src/budget.js`, `src/personas.js`, `src/mcp-server.js`: Lazy `interactivePool` (`max: 6`, explicit `detectWake` flag on `withDbTelemetry`), fail-closed LLM + embedding spend monitor, extracted Roundtable persona prompt templates, stdio MCP server.
- `src/roundtable.js`, `src/constellation.js`, `src/mission-cache.js`, `src/live-stream.js`, `src/routes/{ideas,roundtable}.js`, `src/server.js`: In-SQL Roundtable engine, Classical MDS layout math, `0600` atomic cache, `fs.watch` + `1000ms` active tailer & SSE hub, thin Express app server with prototype-mode guards.
- `public/index.html`, `public/styles.css`, `public/app.js`, `public/js/{api,render,hub,idea-card,demo-driver,constellation}.js`: Strict-CSP (`style-src 'self'`), zero-build light-mode UI (`Screenshot Mask`, animated SVG Hub & 3-row SQL Trace Ledger, Stage Rail Before/After Diff Card, offline `ReplayDriver`, 2D MDS Constellation).

---

## Quickstart (5 Minutes)

Run all commands below from the **repository root** (see root [README.md](../README.md#5-minute-quickstart) for full prerequisites and details):

### 1. Configure `.env` & Preflight

```bash
cp .env.example .env
chmod 600 .env
./scripts/doctor.sh
./scripts/install-git-hooks.sh
```

### 2. Enable APIs & IAM, Provision AlloyDB Express & Start Auth Proxy

```bash
./scripts/tofu.sh init && ./scripts/tofu.sh apply
./scripts/provision-express.sh
./scripts/install-auth-proxy.sh && ./scripts/proxy.sh
```

### 3. Initialize Schema, Run Tests & Launch IdeaVault

In a second terminal from the repository root:

```bash
npm --prefix ideavault install
npm --prefix ideavault test               # local unit, Roundtable, HTTP/SSE/CSRF, CSP & prototype-mode checks (0 PG sockets)
npm --prefix ideavault run db:init        # creates ideas + logged roundtable_runs, verifies ai.generate
npm --prefix ideavault run test:sandbox   # verifies real Vertex AI embeddings + vector similarity on Express
npm --prefix ideavault start              # boots IdeaVault at http://127.0.0.1:3000 in Zero-Wake Standby
```

Optional delayed-email Billing Budget alert & read-only TUI observability (from the repository root):

```bash
./scripts/setup-billing-budget.sh
./scripts/dashboard.sh --once
```

When finished experimenting, delete the Express cluster cleanly from the repository root:

```bash
./scripts/destroy-express.sh
```

---

## Wiring IdeaVault into Antigravity (MCP)

`ideavault/src/db.js` reads the gitignored `0600` repo-root `.env` and validates `GCP_PROJECT_ID` against `GCP_EXPECTED_PROJECT_ID`, so never put `DB_PASSWORD` into your IDE config:

```json
{
  "mcpServers": {
    "ideavault": {
      "command": "node",
      "args": ["/absolute/path/to/alloydb-express-agentic-demo/ideavault/src/mcp-server.js"]
    }
  }
}
```

---

## Costs & Free Quota

IdeaVault stays comfortably inside **AlloyDB Express’s monthly free quota** (`50 Compute Unit hours` + `2 GB storage` per month, `1 CU = 1 vCPU / 4 GB RAM`), pausing compute to **$0.00/hr** automatically after `15` minutes idle:
- **Vertex AI `text-embedding-005` + In-SQL `ai.generate()`:** Embeddings cost `$0.000025 / 1,000 chars`, and each live 3-turn Roundtable run (allowlisted default `gemini-3.1-flash-lite`) costs **`~$0.0096` est. USD** under default `ROUNDTABLE_*` limits (`$1.00/mo` default ceiling). Offline **Replay Demo (Loop)** runs at **$0.00**.
- **Zero Idle Keepalive Traps:** Opening `http://127.0.0.1:3000` stays in Zero-Wake Standby (`0` DB sockets), and never polls `/api/health` in the background so Express scales down to `$0` after `15` minutes idle. See [../README.md#costs--free-quota-summary](../README.md#costs--free-quota-summary).
