import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pingDatabase, pool } from "../src/db.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Pure Node.js schema initializer (`npm run db:init`).
 * Applies ideavault/schema.sql over the AlloyDB Auth Proxy without requiring a local `psql` binary.
 */
async function initSchema() {
  const schemaPath = path.resolve(__dirname, "..", "schema.sql");
  const schemaSql = await fs.readFile(schemaPath, "utf8");

  console.log("Applying schema.sql to AlloyDB Express...");
  await pool.query(schemaSql);

  try {
    await pool.query("ALTER EXTENSION google_ml_integration UPDATE;");
  } catch (err) {
    console.warn(
      `Note: skipped google_ml_integration extension update (${err.message}).`
    );
  }

  const { rows: checkRows } = await pool.query(`
    SELECT to_regclass('public.roundtable_runs') AS roundtable_tbl,
           to_regclass('public.swarm_ephemeral_tasks') AS legacy_swarm_tbl,
           EXISTS (
             SELECT 1
               FROM pg_proc p
               JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'ai' AND p.proname = 'generate'
           ) AS has_ai_generate
  `);
  const check = checkRows[0] || {};
  console.log(
    `Verified schema: roundtable_runs=${check.roundtable_tbl || "missing"}, ` +
      `swarm_ephemeral_tasks=${check.legacy_swarm_tbl || "dropped"}, ` +
      `ai.generate=${Boolean(check.has_ai_generate)}`
  );

  const status = await pingDatabase();
  console.log(
    `Schema ready! Connected to PostgreSQL ${status.pgVersion} (${status.totalIdeas} ideas currently stored).`
  );
}

initSchema()
  .catch((err) => {
    console.error("Failed to initialize schema:", err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
