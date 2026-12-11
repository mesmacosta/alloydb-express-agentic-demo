import express from "express";
import {
  CreateIdeaSchema,
  RelatedQuerySchema,
  StatusEnum,
  UpdateStatusSchema,
  UuidSchema,
} from "../schemas.js";
import { mapRoundtableError } from "../roundtable.js";

const MISSING_ENV_MESSAGE =
  "Missing repo-root .env configuration. Copy .env.example to .env (chmod 600 .env) or use Replay Demo (Loop).";

function isMissingEnvError(err) {
  return (
    err?.code === "ENOENT" ||
    /HARD GUARDRAIL: Missing repo-root \.env/i.test(String(err?.message || ""))
  );
}

export const DEMO_SPARKS = Object.freeze([
  {
    title: "Branch-per-PR Agent Sandbox",
    notes:
      "Spin up an isolated scale-to-zero AlloyDB Express sandbox per pull request so coding agents verify real PostgreSQL migrations and pgvector queries.",
    tags: ["agents", "postgres", "ci"],
    status: "prototyping",
  },
  {
    title: "MCP Long-Term Agent Memory",
    notes:
      "Give IDE coding agents persistent semantic recall over past architecture sparks using Model Context Protocol stdio tools backed by pgvector.",
    tags: ["mcp", "agents", "pgvector"],
    status: "shipped",
  },
  {
    title: "In-Database Multi-Agent Idea Critic",
    notes:
      "Run Gemini SQL turns and pgvector overlap checks inside AlloyDB Express to critique overlapping feature ideas before saving them to a shared vault.",
    tags: ["agents", "alloydb", "pgvector"],
    status: "seed",
  },
  {
    title: "Zero-Wake Quota & Cost Telemetry",
    notes:
      "Monitor monthly free-tier compute unit hours and storage burn via Cloud Monitoring REST APIs without opening database sockets or defeating scale-to-zero.",
    tags: ["observability", "finops", "tui"],
    status: "shipped",
  },
  {
    title: "Automated BigQuery Partition Auditor",
    notes:
      "Detect full-table scans missing partition filters and estimate monthly slot savings before merging data pipeline SQL changes.",
    tags: ["finops", "sql", "analytics"],
    status: "seed",
  },
]);

export function createRateLimiter({ windowMs = 60_000, max = 30 } = {}) {
  const hits = new Map();
  return (req, res, next) => {
    const key = req.ip || "local";
    const now = Date.now();
    const recent = (hits.get(key) || []).filter((ts) => now - ts < windowMs);
    if (recent.length >= max) {
      return res.status(429).json({
        error: "Rate limit exceeded. Wait a moment before running more embedding requests.",
      });
    }
    recent.push(now);
    hits.set(key, recent);
    return next();
  };
}

export function createIdeasRouter({
  db,
  budget,
  constellationService,
  sseHub,
  tailer,
  embeddingLimiter = createRateLimiter(),
  activityLogPath,
  nowFn = () => Date.now(),
}) {
  const router = express.Router();

  router.get("/health", async (_req, res) => {
    try {
      const status = await db.pingDatabase({ actor: "web" });
      await tailer.pollNow().catch(() => {});
      res.json(status);
    } catch (err) {
      await tailer.pollNow().catch(() => {});
      if (isMissingEnvError(err)) {
        return res.status(503).json({ errorCode: "ENV_MISSING", error: MISSING_ENV_MESSAGE });
      }
      res.status(503).json({
        ok: false,
        error: "Database unreachable or uninitialized.",
        hint: "Ensure `./scripts/proxy.sh` is running and `npm run db:init` has been executed.",
      });
    }
  });

  router.get("/ideas", async (req, res) => {
    try {
      const rawStatus = req.query.status ? String(req.query.status) : null;
      if (rawStatus) {
        const parsed = StatusEnum.safeParse(rawStatus);
        if (!parsed.success) {
          return res.status(400).json({ error: "Invalid status filter." });
        }
      }

      const ideas = await db.listIdeas({ status: rawStatus, actor: "web", emitTelemetry: false });
      res.json({ ideas });
    } catch (err) {
      if (isMissingEnvError(err)) {
        return res.status(503).json({ errorCode: "ENV_MISSING", error: MISSING_ENV_MESSAGE });
      }
      res.status(500).json({ error: "Failed to load ideas." });
    }
  });

  router.get("/ideas/related", embeddingLimiter, async (req, res) => {
    try {
      if (!req.query.q || !String(req.query.q).trim()) {
        return res.json({ matches: [] });
      }

      const parsed = RelatedQuerySchema.safeParse({
        q: String(req.query.q),
        excludeId: req.query.excludeId ? String(req.query.excludeId) : undefined,
      });
      if (!parsed.success) {
        return res.status(400).json({ error: "Invalid search query parameters." });
      }

      const budgetCheck = budget.checkEmbedBudget(parsed.data.q.length);
      if (!budgetCheck.ok) {
        return res.status(budgetCheck.status).json({
          error: budgetCheck.error,
          limit: budgetCheck.limit,
          measured: budgetCheck.measured,
          cap: budgetCheck.cap,
        });
      }

      const matches = await db.findRelatedIdeas({
        queryText: parsed.data.q,
        excludeId: parsed.data.excludeId || null,
        limit: 5,
        actor: "web",
      });
      if (!activityLogPath) {
        budget.recordLocalEvent({
          v: 1,
          ts: new Date(nowFn()).toISOString(),
          actor: "web",
          op: "search_related",
          ok: true,
          embedding_calls: 1,
          embedding_chars: parsed.data.q.length,
        });
      }
      await tailer.pollNow().catch(() => {});
      res.json({ matches });
    } catch (err) {
      await tailer.pollNow().catch(() => {});
      if (isMissingEnvError(err)) {
        return res.status(503).json({ errorCode: "ENV_MISSING", error: MISSING_ENV_MESSAGE });
      }
      res.status(500).json({ error: "Semantic search failed." });
    }
  });

  router.post("/ideas", embeddingLimiter, async (req, res) => {
    try {
      const parsed = CreateIdeaSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          error: "Invalid idea payload. Check title (3-160), notes (5-4000), and tags.",
        });
      }

      const embedChars = `${parsed.data.title.trim()}: ${parsed.data.notes.trim()}`.length;
      const budgetCheck = budget.checkEmbedBudget(embedChars);
      if (!budgetCheck.ok) {
        return res.status(budgetCheck.status).json({
          error: budgetCheck.error,
          limit: budgetCheck.limit,
          measured: budgetCheck.measured,
          cap: budgetCheck.cap,
        });
      }

      const idea = await db.createIdea({
        title: parsed.data.title,
        notes: parsed.data.notes,
        tags: parsed.data.tags,
        source: "web",
      });
      if (!activityLogPath) {
        budget.recordLocalEvent({
          v: 1,
          ts: new Date(nowFn()).toISOString(),
          actor: "web",
          op: "create_idea",
          ok: true,
          embedding_calls: 1,
          embedding_chars: embedChars,
        });
      }

      const related = await db.findRelatedIdeasById({
        ideaId: idea.id,
        limit: 3,
        actor: "web",
      });

      await tailer.pollNow().catch(() => {});

      try {
        const constellation = await constellationService.rebuildConstellation({
          actor: "web",
          emitTelemetry: false,
        });
        if (constellation) {
          sseHub.broadcast("constellation_update", { constellation });
        }
      } catch {
        // Fail-open: never convert committed DB save into HTTP 500
      }

      res.status(201).json({ idea, related });
    } catch (err) {
      await tailer.pollNow().catch(() => {});
      if (isMissingEnvError(err)) {
        return res.status(503).json({ errorCode: "ENV_MISSING", error: MISSING_ENV_MESSAGE });
      }
      res.status(500).json({ error: "Failed to save idea." });
    }
  });

  router.post("/ideas/seed-demo", embeddingLimiter, async (_req, res) => {
    try {
      const existing = await db.listIdeas({ actor: "web", emitTelemetry: false });
      const existingTitles = new Set(
        (existing || []).map((item) => String(item.title || "").trim().toLowerCase())
      );
      const toInsert = DEMO_SPARKS.filter(
        (spark) => !existingTitles.has(spark.title.trim().toLowerCase())
      );

      let seededCount = 0;
      if (toInsert.length > 0) {
        const totalChars = toInsert.reduce(
          (sum, spark) => sum + `${spark.title}: ${spark.notes}`.length,
          0
        );
        const budgetCheck = budget.checkEmbedBudget(totalChars);
        if (!budgetCheck.ok) {
          return res.status(budgetCheck.status).json({
            error: budgetCheck.error,
            limit: budgetCheck.limit,
            measured: budgetCheck.measured,
            cap: budgetCheck.cap,
          });
        }

        for (const spark of toInsert) {
          const created = await db.createIdea({
            title: spark.title,
            notes: spark.notes,
            tags: spark.tags,
            source: "web",
          });
          if (spark.status !== "seed" && created?.id) {
            await db.updateIdeaStatus({
              id: created.id,
              status: spark.status,
              actor: "web",
            });
          }
          if (!activityLogPath) {
            budget.recordLocalEvent({
              v: 1,
              ts: new Date(nowFn()).toISOString(),
              actor: "web",
              op: "create_idea",
              ok: true,
              embedding_calls: 1,
              embedding_chars: `${spark.title}: ${spark.notes}`.length,
            });
          }
          seededCount += 1;
        }
      }

      await tailer.pollNow().catch(() => {});

      const ideas = await db.listIdeas({ actor: "web", emitTelemetry: false });
      const constellation = await constellationService.rebuildConstellation({
        actor: "web",
        emitTelemetry: false,
      });

      sseHub.broadcast("vault_sync", { ideas });
      if (constellation) {
        sseHub.broadcast("constellation_update", { constellation });
      }

      res.status(seededCount > 0 ? 201 : 200).json({ seededCount, ideas, constellation });
    } catch (err) {
      await tailer.pollNow().catch(() => {});
      if (isMissingEnvError(err)) {
        return res.status(503).json({ errorCode: "ENV_MISSING", error: MISSING_ENV_MESSAGE });
      }
      res.status(503).json({
        error: "Database unreachable or uninitialized. Start ./scripts/proxy.sh and run npm run db:init.",
      });
    }
  });

  router.patch("/ideas/:id/status", async (req, res) => {
    try {
      const idParsed = UuidSchema.safeParse(req.params.id);
      const bodyParsed = UpdateStatusSchema.safeParse(req.body);
      if (!idParsed.success || !bodyParsed.success) {
        return res.status(400).json({ error: "Invalid idea UUID or status." });
      }

      const updated = await db.updateIdeaStatus({
        id: idParsed.data,
        status: bodyParsed.data.status,
        actor: "web",
      });
      if (!updated) {
        return res.status(404).json({ error: "Idea not found." });
      }

      await tailer.pollNow().catch(() => {});

      try {
        const constellation = await constellationService.patchStatus(
          updated.id,
          updated.status
        );
        if (constellation) {
          sseHub.broadcast("constellation_update", { constellation });
        }
      } catch {
        // Fail-open status cache update
      }

      res.json({ idea: updated });
    } catch (err) {
      await tailer.pollNow().catch(() => {});
      if (isMissingEnvError(err)) {
        return res.status(503).json({ errorCode: "ENV_MISSING", error: MISSING_ENV_MESSAGE });
      }
      res.status(500).json({ error: "Failed to update idea status." });
    }
  });

  router.post("/constellation/sync", async (_req, res) => {
    try {
      const [ideas, constellation] = await Promise.all([
        db.listIdeas({ actor: "web", emitTelemetry: true }),
        constellationService.rebuildConstellation({ actor: "web", emitTelemetry: false }),
      ]);
      await tailer.pollNow().catch(() => {});
      sseHub.broadcast("vault_sync", { ideas });
      if (constellation) {
        sseHub.broadcast("constellation_update", { constellation });
      }
      return res.json({ ideas, constellation });
    } catch (err) {
      const mapped = mapRoundtableError(err, db);
      return res.status(mapped.httpStatus).json({
        errorCode: mapped.errorCode,
        error:
          mapped.errorCode === "ENV_MISSING"
            ? mapped.message
            : "Failed to sync IdeaVault & 2D Constellation with AlloyDB Express.",
      });
    }
  });

  return router;
}
