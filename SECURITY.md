# Security Architecture & Enterprise Best Practices

This repository is engineered to be **public-repo safe** and **Zero-Trust by default**, even for rapid weekend prototyping and autonomous AI coding-agent workflows on **AlloyDB Express**.

---

## 1. Threat Model & Implemented Controls

| Threat Vector | Control Implemented in This Repo | File(s) |
| --- | --- | --- |
| **Accidental secret / project ID commit** | All real IDs, numbers, emails, billing IDs, and passwords live exclusively in gitignored `0600` `.env`; `check-no-secrets.sh` scans for `.env` literals (including `BILLING_ACCOUNT_ID`), case-insensitive GCP billing account IDs, API keys, OAuth tokens, GitHub tokens, PEM blocks, SA keys, and Express DNS UUIDs. Pre-commit hook (`scripts/install-git-hooks.sh`) runs `check-no-secrets.sh --staged` over exact staged git blobs to prevent TOCTOU bypasses. | `.gitignore`, `scripts/check-no-secrets.sh`, `scripts/install-git-hooks.sh` |
| **AI agent / shell project drift** | Multi-layer hard locks reject mismatched `GCP_PROJECT_ID`, `CLOUDSDK_*`, `GOOGLE_*`, `TF_VAR_*`, `BILLING_ACCOUNT_ID` overrides, active `gcloud` config, ADC `quota_project_id`, fail-closed ADC signed-in email verification (`tokeninfo` via Bearer header, unless explicit `GUARD_ALLOW_OFFLINE_ADC_CHECK=true`), billing project linkage, and live GCP project number. OpenTofu enforces hard `lifecycle { precondition }` checks and `scripts/tofu.sh` blocks `-var` / `-var-file` overrides. | `scripts/guard.sh`, `scripts/tofu.sh`, `scripts/setup-billing-budget.sh`, `terraform/main.tf`, `ideavault/src/config.js`, `ideavault/python_example/connect_alloydb_express.py` |
| **Command injection & silent truncation via `.env`** | `scripts/guard.sh`, `ideavault/src/config.js`, `observability/config.py`, and `python_example` verify `.env` via `lstat`/`O_NOFOLLOW`, enforce owner-only (`0600`/`0400`) regular files, reject `$(...)` / backticks, reject unquoted `#` values across all parsers (preventing silent `DB_PASSWORD` truncation), and parse safely without shell `source`. | `scripts/guard.sh`, `ideavault/src/config.js`, `observability/src/observability/config.py`, `ideavault/python_example/connect_alloydb_express.py` |
| **Supply-chain binary tampering** | `scripts/install-auth-proxy.sh` pins official `alloydb-auth-proxy` `v1.18.0` SHA-256 checksums per OS/arch, verifies inside a temp file before atomic move, and refuses unverified versions. | `scripts/install-auth-proxy.sh` |
| **Plaintext DB password in `ps aux`** | `scripts/provision-express.sh` delivers `--password` via a `0600` temporary JSON `--flags-file` cleaned up on exit instead of CLI arguments. | `scripts/provision-express.sh` |
| **Unauthenticated network / public IP exposure** | Express primary instance enforces `--require-connectors --ssl-mode=ENCRYPTED_ONLY` (no raw `psql` over `0.0.0.0/0`); Auth Proxy and Express Web UI bind strictly to `127.0.0.1` loopback by default; non-loopback DB hosts require `DB_SSL=true`. | `scripts/provision-express.sh`, `scripts/proxy.sh`, `ideavault/src/config.js`, `ideavault/src/server.js` |
| **Localhost CSRF, DNS rebinding & XSS** | `host-guard.js` / `server.js` enforce loopback `Host` (`localhost`/`127.0.0.1`/`[::1]`), exact listening-port `Origin` checks via `isExactAllowedOrigin` on all non-safe HTTP methods (`POST`/`PATCH`/`PUT`/`DELETE`), `Sec-Fetch-Site` validation on ALL `/api/*` reads and writes, `415` JSON `Content-Type` enforcement on mutations, strict 8-directive CSP (`script-src 'self'`, `style-src 'self'`, statically test-checked for zero `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`.style.`/inline handlers), `X-Content-Type-Options: nosniff`, `frame-ancestors 'none'`, `16kb` JSON cap, `zod` schema validation, `textContent`-only DOM rendering, and sanitized error responses (incl. `mapRoundtableError` `DB_ERROR` fallback). | `ideavault/src/host-guard.js`, `ideavault/src/server.js`, `ideavault/src/roundtable.js`, `ideavault/src/schemas.js`, `ideavault/public/`, `ideavault/test/mission-control.test.js` |
| **Vertex AI & In-SQL Gemini cost amplification** | Fail-closed `.local/activity.jsonl` hydration and writes track UTC daily/monthly runs (`ROUNDTABLE_MAX_RUNS_PER_DAY`, `ROUNDTABLE_MAX_RUNS_PER_MONTH`), monthly embedding chars (`ROUNDTABLE_MAX_EMBED_CHARS_PER_MONTH`, enforced across web routes, Roundtable, and MCP `save_idea`/`search_similar_ideas`), and monthly estimated LLM USD (`ROUNDTABLE_MAX_EST_USD_CENTS_PER_MONTH`, per-model pricing + `OUTPUT_THINKING_FLOOR = 2048` tokens/call), rejecting live runs when disabled (`IDEAVAULT_ACTIVITY_LOG=off`) or symlinked; per-run calls cap at `ROUNDTABLE_MAX_CALLS_PER_RUN` (`3..4`, `<= 1` session repair retry), post-dispatch SQL timeouts (`57014`) are never refunded, `ROUNDTABLE_MODEL_ID` is allowlisted, `ROUNDTABLE_COOLDOWN_MS` rate-limits starts alongside sliding-window limiters on web embed routes, single-flight lock + `pg_cancel_backend()` -> `2.5s` `pg_terminate_backend()` on `STOP`, `45s` `statement_timeout`, and opt-in monthly Cloud Billing Budget alerts (`setup-billing-budget.sh`). | `ideavault/src/budget.js`, `ideavault/src/roundtable.js`, `ideavault/src/mcp-server.js`, `ideavault/src/db.js`, `ideavault/src/config.js`, `ideavault/src/routes/ideas.js`, `scripts/setup-billing-budget.sh` |
| **`.local/` containment, prompt injection & DML isolation** | `.local/` enforces `0700` dir + `0600` non-symlink files; `mission-cache.js` persists via `O_EXCL\|O_NOFOLLOW` temp files + atomic rename; `/api/stream` caps SSE clients at `4`; retrieved Vault overlap excerpts (`<= 300` chars) are stripped of closing delimiter tags and isolated inside `<untrusted_vault_excerpt>` blocks within `<= 4,000`-char `ai.generate()` prompts; `roundtable_runs` (`overlap_matches` JSONB, zero vector columns) persists once at run end with a `25`-row unpromoted prune CTE (`Reset Demo` deletes `roundtable_runs` while preserving `ideas`). | `ideavault/src/mission-cache.js`, `ideavault/src/activity-log.js`, `ideavault/src/live-stream.js`, `ideavault/src/roundtable.js`, `ideavault/src/schemas.js`, `ideavault/schema.sql` |
| **Scale-to-zero idle wake & socket drops** | Server boots in Zero-Wake Standby (`0` PG sockets on load); lazy `interactivePool` catches idle drops via `pool.on("error")`; explicit `30s`–`45s` `connectionTimeoutMillis` rides out cold wakes cleanly; Classical MDS computes 2D node positions server-side so `768`-d vectors stay inside PostgreSQL. | `ideavault/src/db.js`, `ideavault/src/constellation.js`, `ideavault/src/server.js` |
| **Observability DB isolation & secret leaks** | `./scripts/dashboard.sh` skips `scripts/guard.sh` so `DB_PASSWORD` never enters the shell; `config.py` fails closed if `DB_PASSWORD` exists in env, enforces `0600`/`0400` non-symlink `.env`, parses `BILLING_ACCOUNT_ID` strictly into `sensitive_literals` (not panel output), and AST checks verify zero Postgres imports; `privacy.py` + `check-no-secrets.sh` run lockstep case-insensitive billing-ID & XML-stripped SVG leak checks before writing `0600` files under `.local/screenshots/`; `observability/uv.lock` pins SHA-256 hashes. | `scripts/dashboard.sh`, `observability/src/observability/config.py`, `gcp.py`, `privacy.py`, `render.py`, `observability/uv.lock`, `scripts/check-no-secrets.sh` |

---

## 2. Enterprise Security & Production Best Practices

When graduating a prototype from an **AlloyDB Express** sandbox to production workloads (or configuring Express inside a regulated corporate GCP organization), apply these enterprise controls:

1. **Enforce Organization Policies & VPC Service Controls (VPC-SC)**
   - Unlike unmanaged local SQLite or third-party sandbox DBs, AlloyDB Express inherits your GCP **Organization Policies**, IAM boundaries, and **VPC Service Controls** perimeters automatically.
   - Lock down public access at the org level (`constraints/alloydb.restrictPublicIp`) when operating inside corporate networks, and enforce **Private Service Connect (PSC)** or **Private Services Access (PSA)** instead of Public DNS.

2. **Eliminate Static Database Passwords with IAM Database Authentication**
   - `scripts/provision-express.sh` enables `alloydb.iam_authentication=on` out of the box. For production services and Cloud Run deployments, create IAM database users (`CREATE USER "ideavault-app@<PROJECT>.iam" ...` via AlloyDB IAM principal management), authenticate via short-lived OAuth2 tokens (`--auto-iam-authn`), and attach the dedicated least-privilege `ideavault-app` Service Account (`roles/alloydb.client`) created by `terraform/main.tf`.

3. **Move Credentials to Google Cloud Secret Manager & Use CMEK**
   - Local `.env` (`chmod 600`) is strictly for single-developer laptop testing. In staging/production, store the bootstrap superuser password in **Secret Manager**, rotate it automatically, and enable **Customer-Managed Encryption Keys (CMEK)** via Cloud KMS for data at rest and backups.

4. **Separate Schema DDL Ownership from Runtime DML Roles**
   - Never run web servers, APIs, or autonomous coding agents as the `postgres` superuser in shared/production environments. Run migrations (`schema.sql`) with an admin role in CI/CD, and grant application/agent roles only `SELECT`, `INSERT`, `UPDATE` (plus `USAGE` on extensions and `EXECUTE` on `embedding`) on the `ideas` table.

5. **Enforce Connectors (`--require-connectors`) & Strict TLS**
   - Keep `--require-connectors` and `--ssl-mode=ENCRYPTED_ONLY` enabled on every AlloyDB instance so no client can bypass mTLS 1.3 and IAM identity verification, even inside private VPCs.

6. **Enable Cloud Audit Logs, Query Insights & One-Click HA Graduation**
   - Enable Data Access audit logs (`alloydb.googleapis.com`) and AlloyDB **Query Insights** to audit agent queries and detect anomalous embeddings volume.
   - When ready for production SLAs, use AlloyDB’s **one-click in-place upgrade** to move from zonal Express to regional High Availability + Read Pools without changing schemas or connector URIs.

---

## 3. Reporting Security Issues

If you discover a security flaw in this template repository:
- **Do not** open a public GitHub issue with exploit details or exposed project identifiers.
- Contact the maintainer ([@mesmacosta](https://github.com/mesmacosta)) privately via [GitHub Security Advisories](https://github.com/mesmacosta/alloydb-express-agentic-demo/security/advisories).
