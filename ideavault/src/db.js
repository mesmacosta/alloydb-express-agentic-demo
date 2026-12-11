import pg from "pg";
import { appendActivityEvent } from "./activity-log.js";
import {
  assertProjectGuardrail as validateProjectGuardrail,
  loadEnvAndConfig,
} from "./config.js";

const { Pool } = pg;

export const PRE_EXECUTION_ERROR_CODES = Object.freeze(
  new Set([
    "ECONNREFUSED",
    "ENOTFOUND",
    "EAI_AGAIN",
    "EHOSTUNREACH",
    "ETIMEDOUT",
    "ECONNRESET",
    "28P01",
    "28000",
    "3D000",
    "42P01",
  ])
);

let configuredApplicationName = process.env.IDEAVAULT_APP_NAME || "ideavault-web";
let configuredConfig = null;
let interactivePool = null;

/**
 * Extracts a PostgreSQL SQLSTATE or Node errno code, inspecting Node 20 `AggregateError` chains.
 */
export function extractPgErrorCode(err) {
  if (!err || typeof err !== "object") return null;
  if (typeof err.code === "string" && err.code) return err.code;
  if (Array.isArray(err.errors)) {
    const inner = err.errors.find((item) => item && typeof item.code === "string" && item.code);
    if (inner) return inner.code;
  }
  return null;
}

/**
 * Returns true when an error prevented PostgreSQL from executing SQL / invoking Vertex AI.
 */
export function isPreExecutionError(err) {
  const code = extractPgErrorCode(err);
  if (code && PRE_EXECUTION_ERROR_CODES.has(code)) {
    return true;
  }
  if (!code) {
    const msg = String(err?.message || "");
    if (/timeout|terminated unexpectedly|connection/i.test(msg)) {
      return true;
    }
  }
  return false;
}

/**
 * Configures application_name and optional pre-loaded config before lazy pool creation.
 */
export function configureDb({ applicationName, config } = {}) {
  if (typeof applicationName === "string" && applicationName.trim()) {
    configuredApplicationName = applicationName.trim();
  }
  if (config !== undefined) {
    configuredConfig = config;
  }
}

/**
 * Validates `.env` and caller project overrides explicitly (callable in scripts/tests).
 */
export function assertProjectGuardrail(envOverride = null, callerEnv = process.env) {
  if (envOverride) {
    validateProjectGuardrail(envOverride, callerEnv);
    return;
  }
  const loaded = loadEnvAndConfig({ callerEnv, requireDb: true });
  configuredConfig = loaded;
}

/**
 * Builds PostgreSQL connection parameters without opening a socket.
 */
export function buildPgConfig({
  applicationName = configuredApplicationName,
  connectionTimeoutMillis,
  statementTimeoutMs,
} = {}) {
  const cfg = configuredConfig || loadEnvAndConfig({ requireDb: true });
  configuredConfig = cfg;
  return {
    host: cfg.db.host,
    port: cfg.db.port,
    user: cfg.db.user,
    password: cfg.db.password,
    database: cfg.db.database,
    ssl: cfg.db.ssl,
    application_name: applicationName,
    connectionTimeoutMillis: connectionTimeoutMillis ?? cfg.db.connectTimeoutMillis,
    statement_timeout: statementTimeoutMs ?? cfg.db.statement_timeout,
  };
}

/**
 * Lazily instantiates the single interactive `pg.Pool` (`max: 6`, 0 sockets until first query).
 */
export function getInteractivePool() {
  if (!interactivePool) {
    const pgCfg = buildPgConfig({ applicationName: configuredApplicationName });
    interactivePool = new Pool({
      ...pgCfg,
      max: 6,
      idleTimeoutMillis: 60_000,
    });
    // Prevent unhandled 'error' crashes when AlloyDB Express scales to $0 and drops idle sockets.
    interactivePool.on("error", (err) => {
      console.error(
        "AlloyDB pool idle client error (expected after $0 scale-to-zero pause):",
        err.message
      );
    });
  }
  return interactivePool;
}

/**
 * Returns live pool socket counts without instantiating a pool or opening sockets.
 */
export function getPoolStats() {
  if (!interactivePool) {
    return { totalCount: 0, idleCount: 0, waitingCount: 0 };
  }
  return {
    totalCount: interactivePool.totalCount,
    idleCount: interactivePool.idleCount,
    waitingCount: interactivePool.waitingCount,
  };
}

export function checkoutInteractiveClient() {
  return getInteractivePool().connect();
}

export async function closePool() {
  if (!interactivePool) return;
  const active = interactivePool;
  interactivePool = null;
  await active.end();
}

/**
 * Backward-compatible lazy pool facade for `init-schema.js` and `test-agent-sandbox.js`.
 * Importing `pool` opens 0 sockets until `.query()` or `.connect()` is invoked.
 */
export const pool = Object.freeze({
  query: (...args) => getInteractivePool().query(...args),
  connect: (...args) => getInteractivePool().connect(...args),
  end: () => closePool(),
  get totalCount() {
    return getPoolStats().totalCount;
  },
  get idleCount() {
    return getPoolStats().idleCount;
  },
  get waitingCount() {
    return getPoolStats().waitingCount;
  },
});

/**
 * Runs a DB operation, appends fail-open v1 telemetry, and preserves original errors.
 */
async function withDbTelemetry(
  { actor = "web", op, embeddingCalls = 0, embeddingChars = 0, detectWake = true },
  fn
) {
  const startedAt = Date.now();
  try {
    const outcome = await fn(startedAt);
    const latencyMs = Date.now() - startedAt;
    await appendActivityEvent({
      actor,
      op,
      ok: true,
      latency_ms: latencyMs,
      woke_from_sleep: Boolean(detectWake) && latencyMs > 3000,
      embedding_calls: embeddingCalls,
      embedding_chars: embeddingChars,
      result_count: outcome.resultCount ?? 0,
      top_similarity: outcome.topSimilarity ?? null,
      error_code: null,
    });
    return outcome.value;
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const preExec = isPreExecutionError(err);
    await appendActivityEvent({
      actor,
      op,
      ok: false,
      latency_ms: latencyMs,
      woke_from_sleep: false,
      embedding_calls: preExec ? 0 : embeddingCalls,
      embedding_chars: preExec ? 0 : embeddingChars,
      result_count: 0,
      top_similarity: null,
      error_code: extractPgErrorCode(err) || "DB_ERROR",
    });
    throw err;
  }
}

/**
 * Probes AlloyDB Express and measures whether the instance was already warm
 * or just woke up from $0 scale-to-zero pause.
 */
export async function pingDatabase({ actor = "web" } = {}) {
  return withDbTelemetry({ actor, op: "ping" }, async (startedAt) => {
    const { rows } = await getInteractivePool().query(
      `SELECT current_setting('server_version') AS pg_version,
              COUNT(*)::int AS total_ideas
         FROM ideas`
    );
    const latencyMs = Date.now() - startedAt;
    const totalIdeas = rows[0].total_ideas;
    return {
      resultCount: totalIdeas,
      value: {
        ok: true,
        latencyMs,
        wokeFromSleep: latencyMs > 3000,
        pgVersion: rows[0].pg_version,
        totalIdeas,
      },
    };
  });
}

/**
 * Inserts a new idea. AlloyDB computes idea_embedding automatically in SQL
 * via GENERATED ALWAYS AS (embedding('text-embedding-005', ...)) STORED.
 */
export async function createIdea({
  title,
  notes,
  tags = [],
  source = "web",
  actor = source,
  client = null,
  detectWake = true,
}) {
  const cleanTitle = title.trim();
  const cleanNotes = notes.trim();
  const embeddedTextLength = `${cleanTitle}: ${cleanNotes}`.length;

  return withDbTelemetry(
    { actor, op: "create_idea", embeddingCalls: 1, embeddingChars: embeddedTextLength, detectWake },
    async () => {
      const executor = client || getInteractivePool();
      const { rows } = await executor.query(
        `INSERT INTO ideas (title, notes, tags, source)
         VALUES ($1, $2, $3, $4)
         RETURNING id, title, notes, tags, source, status, created_at`,
        [cleanTitle, cleanNotes, tags, source]
      );
      return { resultCount: 1, value: rows[0] };
    }
  );
}

/**
 * Lists recent ideas filtered optionally by pipeline status.
 * Telemetry is emitted only when explicitly requested (e.g., MCP `triage_idea`).
 */
export async function listIdeas({
  status = null,
  limit = 50,
  actor = "web",
  emitTelemetry = false,
} = {}) {
  const execQuery = async () => {
    const activePool = getInteractivePool();
    if (status) {
      const { rows } = await activePool.query(
        `SELECT id, title, notes, tags, source, status, created_at, updated_at
           FROM ideas
          WHERE status = $1
          ORDER BY created_at DESC
          LIMIT $2`,
        [status, limit]
      );
      return rows;
    }

    const { rows } = await activePool.query(
      `SELECT id, title, notes, tags, source, status, created_at, updated_at
         FROM ideas
        ORDER BY created_at DESC
        LIMIT $1`,
      [limit]
    );
    return rows;
  };

  if (!emitTelemetry) {
    return execQuery();
  }

  return withDbTelemetry({ actor, op: "list_ideas" }, async () => {
    const rows = await execQuery();
    return { resultCount: rows.length, value: rows };
  });
}

/**
 * Fetches metadata for the N <= 100 newest ideas plus upper-triangular cosine similarity pairs
 * computed inside PostgreSQL (zero 768-float embeddings leave the database).
 */
export async function fetchConstellationInputs({
  limit = 100,
  actor = "web",
  emitTelemetry = false,
} = {}) {
  const runFetch = async () => {
    const client = await getInteractivePool().connect();
    try {
      const { rows: nodeRows } = await client.query(
        `SELECT id,
                title,
                status,
                source,
                tags,
                created_at,
                COUNT(*) OVER()::int AS total_count
           FROM ideas
          WHERE idea_embedding IS NOT NULL
          ORDER BY created_at DESC, id ASC
          LIMIT $1`,
        [limit]
      );

      const totalCount = nodeRows.length > 0 ? Number(nodeRows[0].total_count) : 0;
      const nodes = nodeRows.map(({ total_count: _ignored, ...rest }) => rest);

      if (nodes.length < 2) {
        return {
          nodes,
          pairs: [],
          totalCount,
          truncated: totalCount > nodes.length,
        };
      }

      const ids = nodes.map((n) => n.id);
      const { rows: pairRows } = await client.query(
        `WITH selected AS (
           SELECT id, idea_embedding
             FROM ideas
            WHERE id = ANY($1::uuid[])
              AND idea_embedding IS NOT NULL
         )
         SELECT a.id AS id_a,
                b.id AS id_b,
                ROUND((1 - (a.idea_embedding <=> b.idea_embedding))::numeric, 4) AS similarity
           FROM selected a
           JOIN selected b
             ON a.id < b.id`,
        [ids]
      );

      return {
        nodes,
        pairs: pairRows.map((p) => ({
          id_a: p.id_a,
          id_b: p.id_b,
          similarity: Number(p.similarity),
        })),
        totalCount,
        truncated: totalCount > nodes.length,
      };
    } finally {
      client.release();
    }
  };

  if (!emitTelemetry) {
    return runFetch();
  }

  return withDbTelemetry({ actor, op: "list_ideas" }, async () => {
    const out = await runFetch();
    return { resultCount: out.nodes.length, value: out };
  });
}

/**
 * Semantic "Didn't I already think of this?" search executed 100% inside AlloyDB.
 * Uses a PostgreSQL 18 MATERIALIZED CTE + scalar InitPlan so `embedding()` evaluates
 * once per query while preserving HNSW index scan eligibility.
 */
export async function findRelatedIdeas({
  queryText,
  excludeId = null,
  limit = 5,
  actor = "web",
  client = null,
  detectWake = true,
}) {
  const cleanQuery = queryText.trim();
  return withDbTelemetry(
    { actor, op: "search_related", embeddingCalls: 1, embeddingChars: cleanQuery.length, detectWake },
    async () => {
      const executor = client || getInteractivePool();
      const { rows } = await executor.query(
        `WITH query_vec AS MATERIALIZED (
           SELECT embedding('text-embedding-005', $1)::vector(768) AS vec
         )
         SELECT id,
                title,
                notes,
                tags,
                source,
                status,
                created_at,
                ROUND((1 - (idea_embedding <=> (SELECT vec FROM query_vec)))::numeric, 3) AS similarity
           FROM ideas
          WHERE ($2::uuid IS NULL OR id <> $2::uuid)
          ORDER BY idea_embedding <=> (SELECT vec FROM query_vec) ASC
          LIMIT $3`,
        [cleanQuery, excludeId, limit]
      );
      return {
        resultCount: rows.length,
        topSimilarity: rows[0]?.similarity != null ? Number(rows[0].similarity) : null,
        value: rows,
      };
    }
  );
}

/**
 * Reuses a saved row's stored `idea_embedding` column to find related ideas without
 * triggering a second Vertex AI embedding call or transmitting 768-float arrays over the wire.
 */
export async function findRelatedIdeasById({ ideaId, limit = 3, actor = "web" }) {
  return withDbTelemetry(
    { actor, op: "search_related_by_id", embeddingCalls: 0, embeddingChars: 0 },
    async () => {
      const { rows } = await getInteractivePool().query(
        `WITH target AS MATERIALIZED (
           SELECT idea_embedding AS vec
             FROM ideas
            WHERE id = $1::uuid
         )
         SELECT id,
                title,
                notes,
                tags,
                source,
                status,
                created_at,
                ROUND((1 - (idea_embedding <=> (SELECT vec FROM target)))::numeric, 3) AS similarity
           FROM ideas
          WHERE id <> $1::uuid
            AND (SELECT vec FROM target) IS NOT NULL
          ORDER BY idea_embedding <=> (SELECT vec FROM target) ASC
          LIMIT $2`,
        [ideaId, limit]
      );
      return {
        resultCount: rows.length,
        topSimilarity: rows[0]?.similarity != null ? Number(rows[0].similarity) : null,
        value: rows,
      };
    }
  );
}

/**
 * Moves an idea through the anti-graveyard pipeline: seed -> prototyping -> shipped.
 */
export async function updateIdeaStatus({ id, status, actor = "web" }) {
  return withDbTelemetry({ actor, op: "update_status" }, async () => {
    const { rows } = await getInteractivePool().query(
      `UPDATE ideas
          SET status = $2,
              updated_at = NOW()
        WHERE id = $1
        RETURNING id, title, notes, tags, source, status, updated_at`,
      [id, status]
    );
    const updated = rows[0] || null;
    return { resultCount: updated ? 1 : 0, value: updated };
  });
}

/**
 * Measures cosine similarity between two texts inside AlloyDB using Vertex AI embeddings
 * without storing rows in `ideas`. Used by the Roundtable Semantic Drift Guard.
 */
export async function measureTextSimilarity({
  textA,
  textB,
  actor = "web",
  client = null,
  detectWake = false,
}) {
  const cleanA = String(textA || "").trim().slice(0, 1500);
  const cleanB = String(textB || "").trim().slice(0, 1500);
  return withDbTelemetry(
    {
      actor,
      op: "search_related",
      embeddingCalls: 2,
      embeddingChars: cleanA.length + cleanB.length,
      detectWake,
    },
    async () => {
      const executor = client || getInteractivePool();
      const { rows } = await executor.query(
        `SELECT ROUND((1 - (
           embedding('text-embedding-005', $1)::vector(768)
           <=>
           embedding('text-embedding-005', $2)::vector(768)
         ))::numeric, 3) AS similarity`,
        [cleanA, cleanB]
      );
      const similarity = Math.max(0, Math.min(1, Number(rows?.[0]?.similarity ?? 0)));
      return {
        resultCount: 1,
        topSimilarity: similarity,
        value: { similarity },
      };
    }
  );
}
