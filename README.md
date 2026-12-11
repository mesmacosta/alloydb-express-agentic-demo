# ⚡ IdeaVault: In-SQL Multi-Agent Roundtable & "Second Brain" on AlloyDB Express

[![CI](https://github.com/mesmacosta/alloydb-express-agentic-demo/actions/workflows/ci.yml/badge.svg)](https://github.com/mesmacosta/alloydb-express-agentic-demo/actions/workflows/ci.yml)

Companion repository for the blog post:  
**"From Idea to Execution: Escaping the Graveyard of Good Ideas on AlloyDB Express"**.

**IdeaVault** rescues side-project sparks from the *"Graveyard of Good Ideas"* by pairing **Google Cloud AlloyDB Express** (PostgreSQL 18, fast scripted provisioning (~26s), 50 CU-hours/month Free Tier, and scale-to-zero compute) with:
1. **In-SQL AI + `pgvector` (`google_ml_integration`):** Automatic `text-embedding-005` vectors (`GENERATED ALWAYS AS ... STORED`) paired with parameterized `ai.generate(prompt => $1, model_id => $2)` Multi-Agent Roundtable critique inside PostgreSQL (allowlisted default `gemini-3.1-flash-lite`), with zero ML SDKs in `package.json`.
2. **Animated RPG Roundtable Arena & Vault (`ideavault/`):** A clean light-themed, zero-build UI featuring a `1280x800` **16-bit Pixel-Art RPG Agent Arena** powered by self-hosted Gemini Nano Banana sprites (`Architect -> pgvector Overlap -> Skeptic -> Scope Cutter Diff`), **Winning Idea** vs. **Idea Graveyard (`reject`)** finales, `$0` dual-cycle **Replay Demo (Loop)**, **Screenshot Mask**, and an interactive 2D Semantic Spark Constellation.
3. **MCP Server (`ideavault/src/mcp-server.js`):** Gives AI coding agents like **Antigravity** persistent semantic memory across sessions (`save_idea`, `search_similar_ideas`, `triage_idea`).
4. **Hardened OpenTofu + Guarded Scripts:** Public-repo safe infrastructure and Zero-Trust connection plumbing locked strictly to your configured GCP project via gitignored `0600` `.env`.

![IdeaVault Multi-Agent Idea Roundtable on AlloyDB Express](docs/assets/roundtable-demo.gif)

---

> [!TIP]
> **Instant Zero-GCP UI Preview:** Want to explore the 16-bit Roundtable UI and `$0` Replay Demo before provisioning anything on Google Cloud? Run:
> ```bash
> git clone https://github.com/mesmacosta/alloydb-express-agentic-demo.git
> cd alloydb-express-agentic-demo
> npm --prefix ideavault install && IDEAVAULT_PROTOTYPE_MODE=1 npm --prefix ideavault start
> ```
> Then open `http://127.0.0.1:3000` and click **Replay Demo (Loop)**. (Live DB buttons fail cleanly with `503 PROTOTYPE_MODE` until you add `.env` and restart without `IDEAVAULT_PROTOTYPE_MODE`.)

## Prerequisites

- **Node.js `>= 20`** & `npm`
- **OpenTofu `>= 1.6`** (`tofu`)
- **Google Cloud SDK** (`gcloud` with `beta` component)
- **Billing-enabled GCP Project** (AlloyDB Express includes a monthly Free Tier of 50 Compute Unit hours + 2 GB storage)
- **`uv` *(optional)*:** Needed only if you run the standalone terminal observability dashboard ([`./scripts/dashboard.sh`](./scripts/dashboard.sh))
- *(No local `psql` binary required: schema initialization runs in pure Node.js via `npm --prefix ideavault run db:init`.)*

---

## 5-Minute Quickstart

### 1. Clone, Configure `.env` & Install Safety Checks

```bash
git clone https://github.com/mesmacosta/alloydb-express-agentic-demo.git
cd alloydb-express-agentic-demo
cp .env.example .env
chmod 600 .env
```

Edit `.env` with your project ID, numeric project number, `gcloud` email, supported AlloyDB Express preview region (`us-west1`, `europe-west2`, `asia-east1`, `asia-east2`, `asia-northeast1`, `asia-southeast1`, or `australia-southeast1`), and a strong 16+ character `DB_PASSWORD`.

Ensure `gcloud` CLI and Application Default Credentials point to that exact project:

```bash
gcloud config set project "$YOUR_PROJECT_ID"
gcloud auth application-default login
gcloud auth application-default set-quota-project "$YOUR_PROJECT_ID"
```

Verify your environment, permissions, ADC identity, and zero leaked secrets in one shot:

```bash
./scripts/doctor.sh
./scripts/install-git-hooks.sh   # optional: installs pre-commit secret check
```

### 2. Enable APIs & IAM via OpenTofu

```bash
./scripts/tofu.sh init
./scripts/tofu.sh plan
./scripts/tofu.sh apply
```

*(OpenTofu enables `alloydb`, `aiplatform`, `compute`, `servicenetworking`, `serviceusage`, `cloudresourcemanager`, `iam`, `logging`, and `monitoring`; provisions the AlloyDB service identity; grants `roles/aiplatform.user`; and creates a least-privilege `ideavault-app` Service Account.)*

### 3. Provision AlloyDB Express (Free Tier)

```bash
./scripts/provision-express.sh
```

Creates a PostgreSQL 18 `--enable-express` cluster (passing `--password` via a `0600` `--flags-file` so nothing shows in `ps aux`) and a 1-vCPU primary instance with `--enable-public-dns`, `--require-connectors`, `--ssl-mode=ENCRYPTED_ONLY`, and `google_ml_integration` flags enabled.

### 4. Start the Verified Zero-Trust Auth Proxy

```bash
./scripts/install-auth-proxy.sh   # verifies official SHA-256 before installing to ./bin/
./scripts/proxy.sh                # keeps mTLS 1.3 tunnel open on 127.0.0.1:5432
```

### 5. Initialize Schema, Run Agent Sandbox Tests & Launch IdeaVault

In a second terminal from the repository root:

```bash
npm --prefix ideavault install
npm --prefix ideavault test               # local unit, Roundtable state, HTTP/SSE/CSRF, MDS & strict-CSP checks (0 DB sockets)
npm --prefix ideavault run db:init        # applies schema.sql (ideas + logged roundtable_runs, verifies ai.generate)
npm --prefix ideavault run test:sandbox   # verifies real Vertex AI embeddings + vector search on Express
npm --prefix ideavault start              # boots IdeaVault at http://127.0.0.1:3000 in Zero-Wake Standby
```

Inside `http://127.0.0.1:3000`:
- Opening the page keeps **0 PostgreSQL sockets** open (`Standby · 0 DB sockets`), while **Replay Demo (Loop)** previews the entire multi-agent flow offline (`0` DB sockets, `$0` LLM spend).
- Pick a starter preset (or enter a custom spark) and click **Run Roundtable** to execute `Architect -> pgvector Overlap Check -> Skeptic -> Scope Cutter` inside AlloyDB Express (use **STOP** anytime to send `pg_cancel_backend()`, then **Promote to Vault** to commit the evolved spark or **Reset Demo** to clear `roundtable_runs`).
- Switch to **Vault** to capture new ideas, search with **Live Radar**, sync the 2D **Semantic Memory Map**, or watch live Antigravity MCP calls stream into the feed.

### 6. Optional Billing Budget Alert & Teardown

Configure delayed-email Cloud Billing Budget alerts (50% / 90% / 100%) after adding `BILLING_ACCOUNT_ID` to `.env`, or delete the Express instance when finished:

```bash
./scripts/setup-billing-budget.sh   # opt-in email alert scoped to your project number
./scripts/destroy-express.sh
```

---

## Architecture

IdeaVault separates SQL/in-database AI execution from read-only telemetry into two independent lanes so observing a paused instance never resets AlloyDB Express's 15-minute scale-to-zero timer:

![IdeaVault: Two-Lane Zero-Wake Architecture](docs/assets/architecture.png)

---

## Costs & Free-Quota Summary

This architecture is designed to **run inside AlloyDB Express’s monthly free quota** (`50 Compute Unit hours` + `2 GB storage` per billing account for the first 12 months, where `1 CU = 1 vCPU + 4 GB RAM`), pausing compute to **$0.00/hr** automatically after 15 minutes of inactivity.

| Component | Provisioned Resource / Setup | Free Quota & Pricing | Expected Monthly Cost |
| --- | --- | --- | --- |
| **OpenTofu IAM & APIs** (`terraform/`) | 9 GCP APIs, AlloyDB Service Identity, `roles/aiplatform.user`, least-privilege app SA + 2 role bindings, guardrail checks (`15` resources) | Always free | **$0.00** |
| **AlloyDB Express Compute** (`./scripts/provision-express.sh`) | 1-CU (`1 vCPU / 4 GB RAM`) primary instance, PostgreSQL 18, scale-to-zero after 15m idle | **50 CU-hrs/mo free** (12 mo), `$0.00/hr` paused; `$0.115/CU-hr` overage | **$0.00** (within quota) |
| **AlloyDB Express Storage** | `ideas` (`HNSW` vector index) + regular logged `roundtable_runs` (capped to last `25` unpromoted runs) | **2 GB/mo free** (12 mo); `$0.30/GB-mo` overage | **$0.00** (`~70.8 MiB` observed incl. PG 18 baseline) |
| **Zero-Trust Auth Proxy & Public DNS** | `alloydb-auth-proxy v1.18.0` (`--public-ip`) | Included (no NAT gateway or VPC connector required) | **$0.00** |
| **Vertex AI Embeddings** (`text-embedding-005`) | SQL `embedding()` on Vault inserts, semantic search & Step 2 overlap check | `$0.000025 / 1,000 chars` (`~$0.10 / 1M` tokens) | **< $0.01 / mo** |
| **In-SQL Gemini (`ai.generate()`)** | Allowlisted `ROUNDTABLE_MODEL_ID` (default `gemini-3.1-flash-lite`) across 3 Roundtable turns per live run (`~$0.0096`/run measured) | `$0.25 / 1M` input tokens, `$1.50 / 1M` output/thinking tokens (server-clamped via `ROUNDTABLE_*`) | **~$0.20 / mo** at 20 runs (`$1.00` default cap) |
| **IdeaVault App & MCP Server** (`ideavault/`) | Local Node.js Express Web UI + stdio MCP server + Python example | Runs locally | **$0.00** |

### Real Monthly Usage Math

- **Weekend & IDE Dogfooding ("Second Brain"):** ~12 to 16 active CU-hours/month + `~70.8 MiB` storage (PG 18 + WAL baseline) + `500` saved ideas + `1,000` semantic searches = **$0.00 AlloyDB** + **~$0.009 Vertex AI embeddings**.
- **In-SQL Multi-Agent Roundtable Demos:** Measured live execution runs `3` `ai.generate()` SQL turns (default `gemini-3.1-flash-lite`) + `1` `pgvector` HNSW search at **`$0.0096` est. USD** (`9,592` micro-USD with our conservative `2,048`-token thinking floor). Fail-closed `ROUNDTABLE_*` caps enforce `$1.00/mo` default ceiling (`20` runs/day, `200` runs/mo).
- **Agent Sandbox Integration Tests (`npm --prefix ideavault run test:sandbox`):** Inserts `3` ephemeral sparks (`662` chars, about `$0.000017`), validates `0.761` vs `0.451` cosine ranking (`278ms` observed), and deletes all test rows.

> [!WARNING]
> **Cost Guardrail: Do Not Defeat the 15-Minute Scale-to-Zero Timer.**  
> Never add a background `setInterval` polling `/api/health` or a cron job pinging Postgres more often than every 15 minutes. That keeps compute awake 24/7 (`~730 CU-hrs/mo`, or `~$78/mo` beyond the 50 free CU-hrs). The IdeaVault server boots in **Zero-Wake Standby** (`0` PostgreSQL sockets on page load) and only wakes AlloyDB Express on explicit actions (`Run Roundtable`, `Promote to Vault`, `Sync DB`, `Wake & Load Vault`, saving/triaging an idea, arming `Live Radar`, or an MCP tool call). Offline **Replay Demo (Loop)** stays completely client-side (`0` DB sockets, `$0` LLM spend). Fail-closed `ROUNDTABLE_*` circuit breakers enforce daily/monthly run and estimated USD caps via `.local/activity.jsonl`, and [`./scripts/setup-billing-budget.sh`](./scripts/setup-billing-budget.sh) configures delayed-email Cloud Billing Budget alerts (50% / 90% / 100%). Run `./scripts/destroy-express.sh` to delete the cluster cleanly when finished.

---

## Visual Walkthrough

<details>
<summary>Screenshots: Roundtable Crew, Standby Hub, Replay Win, Live Graveyard Rejection & 2D Constellation</summary>

![Meet the IdeaVault Roundtable Crew](docs/assets/agents-lineup.png)

![Standby Hub](docs/assets/roundtable-standby.png)

![Winning Idea Finale & Before/After Diff (Replay Demo)](docs/assets/roundtable-win.png)

![Idea Graveyard Losing Finale (Live AlloyDB Express Run)](docs/assets/roundtable-lose.png)

![Vault & 2D Semantic Spark Constellation](docs/assets/vault-constellation.png)

</details>

---

## Wiring IdeaVault into Antigravity (MCP)

`ideavault/src/db.js` automatically reads the owner-only repo-root `.env`, so **do not duplicate `DB_PASSWORD` into your IDE config**:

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

![Antigravity IDE MCP Dock Active Pulse](docs/assets/mcp-dock-pulse.png)

---

## Observability Dashboard (Optional)

Monitor AlloyDB Express scale-to-zero compute (`vcpus == 0` / `$0.00/hr`), modeled MTD quota attainment (`50 CU-hr` / `2 GB`), cold-wake vs. warm SQL latency from `.local/activity.jsonl`, and combined MTD Vertex AI embedding + `ai.generate()` estimated spend without opening port `5432` or waking the database.

- **Optional Toolchain (`uv`):** Core IdeaVault setup requires only Node.js. Installing [`uv`](https://docs.astral.sh/uv/getting-started/installation/) enables the interactive terminal dashboard via a locked virtualenv (`observability/uv.lock`).
- **Process-Level DB Isolation:** `./scripts/dashboard.sh` never sources `scripts/guard.sh`, keeping `DB_PASSWORD` out of the shell environment. `observability` imports zero Postgres/connector packages and queries only GCP REST endpoints (`alloydb.googleapis.com/v1beta` and `monitoring.googleapis.com/v3`).
- **Read-Only Operator IAM Roles (ADC):** Your `gcloud` user ADC identity needs `roles/alloydb.viewer`, `roles/monitoring.viewer`, and `roles/serviceusage.serviceUsageConsumer` (for `X-Goog-User-Project`). If ADC is missing or offline, only GCP panels degrade (`exit 2`) while `.local/activity.jsonl` still renders.

```bash
./scripts/dashboard.sh              # Interactive Textual TUI ([m] mask, [r] refresh, [s] SVG, [?] legend, [q] quit)
./scripts/dashboard.sh --once       # Non-interactive masked Rich CLI summary
./scripts/dashboard.sh --export-svg # Leak-checked 120x38 masked SVG saved 0600 under .local/screenshots/
```

![Zero-Wake Terminal Observability Dashboard](docs/assets/terminal-dashboard.png)

---

## What Was Built & Verified

Everything in this repository has been provisioned and tested end-to-end against live **AlloyDB Express (PostgreSQL 18.4)**:

- [x] **Multi-Layer Project & Secret Guardrails:** Owner-only (`0600`) `.env` parsed without shell `source`, caller override checks, fail-closed ADC token identity verification, OpenTofu `lifecycle { precondition }` locks, `-var` flag blocking in `scripts/tofu.sh`, and automated leak scanning (`scripts/check-no-secrets.sh --staged` + optional `pre-commit` hook).
- [x] **Declarative GCP Enablement (`terraform/`):** `15` OpenTofu resources enabling required APIs, binding `roles/aiplatform.user` to the AlloyDB service identity, and creating a least-privilege app Service Account with redacted sensitive outputs.
- [x] **Zero-Trust AlloyDB Express Provisioning (`scripts/provision-express.sh`):** PostgreSQL 18 `--enable-express` cluster (`--flags-file` password delivery keeping secrets out of `ps aux`) and 1-vCPU primary instance (`--enable-public-dns`, `--require-connectors`, `--ssl-mode=ENCRYPTED_ONLY`, and `google_ml_integration` flags) reaching `READY` in **`~26s`**.
- [x] **SHA-256 Verified Auth Proxy Tunnel (`scripts/install-auth-proxy.sh`, `scripts/proxy.sh`):** Pinned `v1.18.0` checksum verification before atomic install and loopback-only (`127.0.0.1:5432`) mTLS 1.3 tunneling.
- [x] **In-Database AI & Live Agent Sandbox (`ideavault/`):** Pure-Node schema initialization (`npm --prefix ideavault run db:init`, verifying `roundtable_runs` incl. `reject` constraint and `ai.generate`) plus `npm --prefix ideavault run test:sandbox` (`0.761` related vs `0.451` unrelated similarity in `278ms`) and `36/36` zero-socket unit/HTTP/CSP/sprite/prototype-guard tests (`0` `npm audit` vulnerabilities).
- [x] **16-Bit Pixel-Art RPG Roundtable (`ideavault/src/roundtable.js`, `ideavault/public/`):** Light-themed, strict-CSP two-tab workspace (`Roundtable` + `Vault`) featuring 20 self-hosted Gemini Nano Banana sprites across Architect, Skeptic, Scope Cutter, AlloyDB Core, and Antigravity IDE; live 4-step in-SQL review (`PROPOSE` -> `pgvector` `OVERLAP_CHECK` -> `CRITIQUE` -> `REFINE_VERDICT` with `promote`/`pivot`/`merge`/`reject` Idea Graveyard verdicts) on a single pooled connection; `$0` dual-cycle Win+Lose **Replay Demo (Loop)**; **Screenshot Mask**; and live Antigravity MCP dock pulses.
- [x] **Zero-Wake Terminal Observability (`observability/`, `./scripts/dashboard.sh`) & Secret Hygiene:** Process-isolated Python Textual TUI (`0` DB drivers, `uv.lock`, `25/25` tests passing) rendering GCP Monitoring v3 telemetry, `50 CU-hr` / `2 GB` attainment, and MTD embedding + `roundtable_llm` spend from `.local/activity.jsonl`.

---

## Repository Structure

```text
.
├── .env.example                 # Generic template incl. optional BILLING_* & ROUNDTABLE_* limits
├── .github/workflows/ci.yml     # Automated Node tests, Python pytest/ruff, OpenTofu validate & leak check
├── .gitignore                   # Blocks .env, .local/, *.tfvars, *.tfstate*, bin/, node_modules, local drafts
├── LICENSE                      # MIT License
├── SECURITY.md                  # Threat model, controls & enterprise security checklist
├── docs/assets/                 # Captured Roundtable GIF & masked walkthrough PNGs
├── terraform/                   # OpenTofu root (APIs, Service Identity, Vertex AI IAM, App SA)
│   ├── main.tf
│   ├── variables.tf
│   └── outputs.tf
├── scripts/                     # Guarded CLI automation & secret checks
│   ├── doctor.sh                # Prerequisites, auth, guardrail, .local/ mode & leak preflight
│   ├── guard.sh                 # Strict parser + project/account/ADC/live project locks
│   ├── tofu.sh                  # Guarded OpenTofu wrapper (blocks -var overrides)
│   ├── provision-express.sh     # Idempotent Express cluster + 1-vCPU Zero-Trust instance
│   ├── destroy-express.sh       # Safe teardown helper
│   ├── setup-billing-budget.sh  # Opt-in delayed-email Cloud Billing Budget alert (50/90/100%)
│   ├── install-auth-proxy.sh    # SHA-256 verified alloydb-auth-proxy installer
│   ├── proxy.sh                 # Loopback-only Zero-Trust mTLS 1.3 tunnel
│   ├── dashboard.sh             # Read-only Textual TUI & SVG exporter (process-isolated from DB_PASSWORD)
│   ├── check-no-secrets.sh      # Public-commit leak scanner (incl. XML-stripped .svg & billing IDs)
│   └── install-git-hooks.sh     # Installs pre-commit hook running check-no-secrets.sh
├── observability/               # Standalone Python Textual TUI (uv, stdlib urllib, 0 Postgres drivers)
│   ├── pyproject.toml
│   ├── uv.lock
│   ├── src/observability/       # config, models, gcp, activity, privacy, render, app, cli
│   └── tests/                   # Air-gap AST, REST mock, metrics, masking/SVG & pilot TUI tests
└── ideavault/                   # Full-stack Node.js Roundtable + Vault + MCP server + Python example
    ├── schema.sql               # ideas (HNSW + GENERATED vector) & logged roundtable_runs (11 cols)
    ├── package.json             # Strictly 5 runtime deps (0 ML SDKs, 0 frontend build tooling)
    ├── src/                     # config, host-guard, activity-log, schemas, db, budget, personas,
    │                            # constellation, mission-cache, live-stream, roundtable, mcp-server, server, routes/
    ├── public/                  # Strict-CSP HTML/CSS/ESM: index.html, styles.css, app.js,
    │                            # js/{api,render,hub,idea-card,demo-driver,constellation}.js
    ├── scripts/                 # Pure-Node init-schema.js & test-agent-sandbox.js
    ├── test/                    # node:test suites (0 PostgreSQL sockets opened)
    └── python_example/          # Official google-cloud-alloydb-connector example
```

---

## Enterprise Security & Best Practices

Building fast shouldn't mean building recklessly. This repo demonstrates a Zero-Trust baseline out of the box and a clear bridge to enterprise production standards (full threat model in [SECURITY.md](./SECURITY.md)):

- **Zero Secrets in Git or Process Tables:** Real identifiers and credentials live exclusively in `0600` `.env`, blocked by `.gitignore` and verified by `./scripts/check-no-secrets.sh`. Cluster creation uses `--flags-file` rather than CLI password arguments.
- **Control-Plane Zero-Trust (`--require-connectors` + `--ssl-mode=ENCRYPTED_ONLY`):** Direct unauthenticated TCP connections are rejected at the GCP control plane; clients must connect via mutual TLS 1.3 (`alloydb-auth-proxy` or Google's Language Connectors).
- **Multi-Layer Blast-Radius Locks:** Shell scripts, OpenTofu (`lifecycle { precondition }`), Node.js (`ideavault/src/db.js`), and Python (`ideavault/python_example/connect_alloydb_express.py`) all refuse to run if CLI configs, env overrides, ADC token identity, or live project numbers drift from your intended sandbox.
- **Hardened Local Web & In-SQL AI Boundaries:** `ideavault/src/server.js` binds strictly to `127.0.0.1`, enforces `Host`/`Origin` allowlisting across all non-safe methods (`POST`/`PATCH`/`PUT`/`DELETE`), strict CSP (`script-src 'self'`; `style-src 'self'`), `zod` schema validation, untrusted-excerpt delimiters around retrieved Vault rows inside bounded `<= 4,000`-char `ai.generate()` prompts, and fail-closed monthly LLM/embedding caps in `ideavault/src/budget.js`.
- **Production Graduation Path:** For corporate/production deployments, pair Express's Org Policy & VPC Service Controls inheritance with Private Service Connect (PSC), **IAM Database Authentication** (`--auto-iam-authn` using the Terraform-created `ideavault-app` SA), **Secret Manager + CMEK**, separate DDL/DML PostgreSQL roles, and AlloyDB's one-click HA upgrade.

---

**Maintainer:** [@mesmacosta](https://github.com/mesmacosta) · **License:** [MIT](./LICENSE)
