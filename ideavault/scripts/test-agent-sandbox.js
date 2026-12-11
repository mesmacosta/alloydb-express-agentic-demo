import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createIdea,
  findRelatedIdeas,
  pingDatabase,
  pool,
  updateIdeaStatus,
} from "../src/db.js";
import { appendActivityEvent } from "../src/activity-log.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Agent Sandbox Integration Test
 *
 * Why this exists:
 * SQLite and in-memory mocks cannot test `google_ml_integration` embeddings,
 * `pgvector` generated columns, or AlloyDB cosine distance operators.
 *
 * With AlloyDB Express's fast scripted provisioning (~26s) and 50 CU-hours/month Free Tier,
 * an AI coding agent (like Antigravity) can run this real end-to-end suite
 * against actual PostgreSQL 18 + Vertex AI embeddings, and let the instance
 * scale back down to $0 15 minutes later.
 */
async function runSandboxSuite() {
  const insertedIds = [];
  const suiteStart = Date.now();
  let ok = false;
  let errorCode = null;
  let connectMs = null;
  let insertEmbedMs = null;
  let vectorSearchMs = null;
  let resultCount = 0;
  let topSimilarity = null;
  let controlSimilarity = null;

  console.log("🚀 Starting AlloyDB Express Agent Sandbox Test Suite...\n");

  try {
    // Step 1: Measure cold/warm connection latency (including fresh-schema bootstrap retries)
    const connectStart = Date.now();
    const health = await pingDatabase({ actor: "sandbox-test" }).catch(async () => {
      console.log("📦 Applying schema.sql to fresh AlloyDB Express sandbox...");
      const schemaSql = await fs.readFile(
        path.join(__dirname, "..", "schema.sql"),
        "utf8"
      );
      await pool.query(schemaSql);
      return pingDatabase({ actor: "sandbox-test" });
    });
    connectMs = Date.now() - connectStart;

    console.log(
      `✅ Connected to PostgreSQL ${health.pgVersion} in ${health.latencyMs}ms ` +
        `(${health.wokeFromSleep ? "resumed from $0 idle sleep" : "warm instance"})`
    );

    // Step 2: Insert two semantically related ideas and one unrelated control idea
    const insertStart = Date.now();
    const ideaA = await createIdea({
      title: "[SANDBOX] Zero-Trust Mobile Tunnel for IDE Agents",
      notes: "Sign every WebSocket payload from iPhone with ECDSA keys over Cloudflare Tunnels to control local coding agents safely.",
      tags: ["security", "agents", "mobile"],
      source: "sandbox-test",
    });
    insertedIds.push(ideaA.id);

    const ideaB = await createIdea({
      title: "[SANDBOX] Cryptographic Remote Control for Laptop Dev Sessions",
      notes: "Use hardware-backed phone keys to authenticate remote terminal commands sent to an autonomous coding assistant.",
      tags: ["crypto", "devtools"],
      source: "sandbox-test",
    });
    insertedIds.push(ideaB.id);

    const ideaUnrelated = await createIdea({
      title: "[SANDBOX] Toddlers Meal Prep Grocery Aggregator",
      notes: "Weekly family recipe planner that groups supermarket aisles for batch cooking baby-friendly meals.",
      tags: ["family", "food"],
      source: "sandbox-test",
    });
    insertedIds.push(ideaUnrelated.id);
    insertEmbedMs = Date.now() - insertStart;

    console.log("✅ Inserted 3 test ideas (embeddings auto-generated inside AlloyDB SQL)");

    // Step 3: Verify semantic search ranks ideaB way ahead of ideaUnrelated for ideaA
    const queryStart = Date.now();
    const matches = await findRelatedIdeas({
      queryText: `${ideaA.title}: ${ideaA.notes}`,
      excludeId: ideaA.id,
      limit: Math.max(50, (health.totalIdeas || 0) + 5),
      actor: "sandbox-test",
    });
    vectorSearchMs = Date.now() - queryStart;

    const sandboxMatches = matches.filter((m) => insertedIds.includes(m.id));
    resultCount = sandboxMatches.length;
    assert.ok(sandboxMatches.length >= 2, "Expected sandbox ideas to be returned");
    assert.equal(
      sandboxMatches[0].id,
      ideaB.id,
      "Expected cryptographic remote control idea to rank above toddler meal prep!"
    );

    topSimilarity = Number(sandboxMatches[0].similarity);
    controlSimilarity = Number(sandboxMatches[1].similarity);

    console.log(
      `✅ Vector similarity verified in ${vectorSearchMs}ms: ` +
        `"${sandboxMatches[0].title}" scored ${sandboxMatches[0].similarity} vs ` +
        `"${sandboxMatches[1].title}" at ${sandboxMatches[1].similarity}`
    );

    // Step 4: Verify lifecycle status transition
    const promoted = await updateIdeaStatus({
      id: ideaA.id,
      status: "prototyping",
      actor: "sandbox-test",
    });
    assert.equal(promoted.status, "prototyping");
    console.log("✅ Lifecycle pipeline transition (seed -> prototyping) verified");

    ok = true;
    console.log("\n🎉 All AlloyDB Express sandbox assertions passed! Instance will auto-pause to $0 after 15m idle.");
  } catch (err) {
    ok = false;
    errorCode = err?.code || "SANDBOX_ERROR";
    throw err;
  } finally {
    if (insertedIds.length > 0) {
      await pool.query(`DELETE FROM ideas WHERE id = ANY($1::uuid[])`, [insertedIds]);
      console.log(`🧹 Cleaned up ${insertedIds.length} ephemeral sandbox test rows.`);
    }
    await appendActivityEvent({
      actor: "sandbox-test",
      op: "sandbox_summary",
      ok,
      latency_ms: Date.now() - suiteStart,
      woke_from_sleep: connectMs != null && connectMs > 3000,
      embedding_calls: 0,
      embedding_chars: 0,
      result_count: resultCount,
      top_similarity: topSimilarity,
      control_similarity: controlSimilarity,
      connect_ms: connectMs,
      insert_embed_ms: insertEmbedMs,
      vector_search_ms: vectorSearchMs,
      error_code: errorCode,
    });
    await pool.end();
  }
}

runSandboxSuite().catch((err) => {
  console.error("❌ Sandbox test failed:", err);
  process.exit(1);
});
