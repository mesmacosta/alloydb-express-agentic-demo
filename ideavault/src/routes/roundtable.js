import express from "express";
import { RoundtablePromoteSchema, RoundtableResetSchema, RoundtableStartSchema, UuidSchema } from "../schemas.js";
import { mapRoundtableError } from "../roundtable.js";

export function createRoundtableRouter({
  roundtable,
  sseHub,
  constellationService,
  db,
  tailer,
}) {
  const router = express.Router();

  router.post("/roundtable/start", async (req, res) => {
    const parsed = RoundtableStartSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({
        errorCode: "INVALID_INPUT",
        error: "Invalid Roundtable starter payload (title 3-160, notes 5-1200, max 9 tags).",
      });
    }

    const result = await roundtable.start(parsed.data);
    if (!result.ok) {
      return res.status(result.status).json({
        errorCode: result.errorCode || "BUDGET_CAPPED",
        error: result.error,
        cooldownRemainingMs: result.cooldownRemainingMs,
        retryAfterMs: result.retryAfterMs,
        limit: result.limit,
        measured: result.measured,
        cap: result.cap,
      });
    }
    return res.status(result.status).json(result.data);
  });

  router.post("/roundtable/stop", async (_req, res) => {
    const result = await roundtable.stop({ waitForUnwind: false });
    return res.status(result.status).json(result.data);
  });

  router.post("/roundtable/reset", async (req, res) => {
    const parsed = RoundtableResetSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({
        errorCode: "INVALID_INPUT",
        error: "Invalid reset payload.",
      });
    }

    try {
      const result = await roundtable.resetDemo(parsed.data);
      if (!result.ok) {
        return res.status(result.status).json({
          errorCode: result.errorCode,
          error: result.error,
        });
      }
      return res.status(result.status).json(result.data);
    } catch (err) {
      const mapped = mapRoundtableError(err, db);
      return res.status(mapped.httpStatus).json({
        errorCode: mapped.errorCode,
        error: mapped.message,
      });
    }
  });

  router.post("/roundtable/:id/promote", async (req, res) => {
    const idParsed = UuidSchema.safeParse(req.params.id);
    if (!idParsed.success) {
      return res.status(400).json({
        errorCode: "INVALID_INPUT",
        error: "Invalid Roundtable run UUID.",
      });
    }

    const bodyParsed = RoundtablePromoteSchema.safeParse(req.body || {});
    if (!bodyParsed.success) {
      return res.status(400).json({
        errorCode: "INVALID_INPUT",
        error: "Invalid promote payload (expected variant 'after' or 'architect').",
      });
    }

    const result = await roundtable.promoteRun(idParsed.data, {
      variant: bodyParsed.data.variant,
    });
    if (!result.ok) {
      return res.status(result.status).json({
        errorCode: result.errorCode,
        error: result.error,
        ideaId: result.ideaId,
        limit: result.limit,
        measured: result.measured,
        cap: result.cap,
      });
    }

    await tailer.pollNow().catch(() => {});

    try {
      const [ideas, constellation] = await Promise.all([
        db.listIdeas({ actor: "web", emitTelemetry: false }),
        constellationService.rebuildConstellation({ actor: "web", emitTelemetry: false }),
      ]);
      sseHub.broadcast("vault_sync", { ideas });
      if (constellation) {
        sseHub.broadcast("constellation_update", { constellation });
      }
    } catch {
      // Fail-open: never turn a committed promotion into HTTP 500
    }

    if (result.data.run) {
      sseHub.broadcast("roundtable_update", result.data.run);
    }

    return res.status(result.status).json({
      idea: result.data.idea,
      promotedIdeaId: result.data.promotedIdeaId,
    });
  });

  return router;
}
