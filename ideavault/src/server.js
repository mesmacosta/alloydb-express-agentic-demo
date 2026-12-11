import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { formatActivityItem, resolveActivityLogPath } from "./activity-log.js";
import { createBudgetMonitor } from "./budget.js";
import { clampRoundtableLimits, loadEnvAndConfig, REPO_ROOT } from "./config.js";
import { createConstellationService } from "./constellation.js";
import * as defaultDb from "./db.js";
import { createSecurityMiddleware, formatListenUrl } from "./host-guard.js";
import { createActivityTailer, createSseHub } from "./live-stream.js";
import { createMissionCache } from "./mission-cache.js";
import { createRoundtableEngine } from "./roundtable.js";
import { createIdeasRouter, createRateLimiter } from "./routes/ideas.js";
import { createRoundtableRouter } from "./routes/roundtable.js";
import { ROUNDTABLE_STARTERS } from "./schemas.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PROTOTYPE_DB_ROUTES = [
  ["POST", /^\/roundtable\/start$/],
  ["POST", /^\/roundtable\/[^/]+\/promote$/],
  ["POST", /^\/roundtable\/reset$/],
  ["GET", /^\/health$/],
  ["GET", /^\/ideas$/],
  ["GET", /^\/ideas\/related$/],
  ["POST", /^\/ideas$/],
  ["POST", /^\/ideas\/seed-demo$/],
  ["PATCH", /^\/ideas\/[^/]+\/status$/],
  ["POST", /^\/constellation\/sync$/],
];

function isPrototypeBlockedDbRoute(method, reqPath) {
  return PROTOTYPE_DB_ROUTES.some(
    ([allowedMethod, pattern]) => allowedMethod === method && pattern.test(reqPath)
  );
}

export function createApp({
  config = null,
  prototypeMode = Boolean(config?.prototypeMode),
  db = defaultDb,
  localDir = path.join(REPO_ROOT, ".local"),
  activityLogPath = resolveActivityLogPath(),
  nowFn = () => Date.now(),
  keepaliveMs = 20_000,
  mcpSyncDebounceMs = 300,
  cancelGraceMs = 2500,
  budget: budgetOverride = null,
} = {}) {
  const cfg = config || {
    host: "127.0.0.1",
    port: 3000,
    allowNonLoopback: false,
    applicationName: "ideavault-web",
    roundtable: { ...clampRoundtableLimits({}), modelId: "gemini-3.1-flash-lite" },
  };
  const limits = cfg.roundtable || clampRoundtableLimits({});
  const app = express();
  const cache = createMissionCache({ localDir });
  const budget = budgetOverride || createBudgetMonitor({ limits, activityLogPath, nowFn });
  const constellationService = createConstellationService({ db, cache });

  let mcpSyncTimer = null;
  let pendingMcpSync = false;
  let shuttingDown = false;
  let roundtable = null;

  const sseHub = createSseHub({
    maxClients: 4,
    keepaliveMs,
    onClientCountChange: (clients) => sseHub.broadcast("stream_meta", { clients }),
  });

  function scheduleLiveMcpSync() {
    if (shuttingDown) return;
    if (roundtable?.isRunning()) {
      pendingMcpSync = true;
      return;
    }
    clearTimeout(mcpSyncTimer);
    mcpSyncTimer = setTimeout(async () => {
      if (shuttingDown || roundtable?.isRunning()) return;
      try {
        const [ideas, constellation] = await Promise.all([
          db.listIdeas({ actor: "web", emitTelemetry: false }),
          constellationService.rebuildConstellation({ actor: "web", emitTelemetry: false }),
        ]);
        sseHub.broadcast("vault_sync", { ideas });
        if (constellation) sseHub.broadcast("constellation_update", { constellation });
      } catch {
        // Fail-open when DB is sleeping or offline
      }
    }, mcpSyncDebounceMs);
    mcpSyncTimer.unref?.();
  }

  const tailer = createActivityTailer({
    activityLogPath,
    onEvent: ({ event: ev, isLive }) => {
      if (!isLive) return;
      budget.ingestLiveEvent(ev);
      sseHub.broadcast("activity", formatActivityItem(ev));
      if (ev.actor === "mcp-agent" && ev.ok === true && (ev.op === "create_idea" || ev.op === "update_status")) {
        scheduleLiveMcpSync();
      }
    },
  });

  roundtable = createRoundtableEngine({
    db,
    budget,
    cache,
    cfg,
    activityLogPath,
    nowFn,
    cancelGraceMs,
    broadcast: (eventName, payload) => sseHub.broadcast(eventName, payload),
    onRunFinished: () => {
      if (pendingMcpSync && !shuttingDown) {
        pendingMcpSync = false;
        scheduleLiveMcpSync();
      }
    },
  });

  async function buildStandbySnapshot() {
    const [cacheSnapshot, budgetSnapshot] = await Promise.all([
      cache.getSnapshot(),
      Promise.resolve(budget.getSnapshot()),
    ]);
    const activeRun = roundtable.getActiveRunSnapshot();
    const poolStats = db.getPoolStats();
    const tailerState = tailer.getState();
    const state = activeRun ? "running" : poolStats.totalCount > 0 ? "warm" : "standby";
    const idleTimeoutS = 900;
    const elapsedS = budgetSnapshot.latestOkTs
      ? Math.floor((nowFn() - Date.parse(budgetSnapshot.latestOkTs)) / 1000)
      : idleTimeoutS;

    return {
      state,
      prototypeMode: Boolean(prototypeMode),
      poolStats,
      tailer: { status: tailerState.status, latestOkTs: tailerState.latestOkTs },
      idle: {
        lastOkTs: budgetSnapshot.latestOkTs,
        idleTimeoutS,
        remainingS: budgetSnapshot.latestOkTs ? Math.max(0, idleTimeoutS - Math.max(0, elapsedS)) : 0,
      },
      budget: budgetSnapshot,
      starters: ROUNDTABLE_STARTERS,
      hasDemoRuns: Boolean(cacheSnapshot.hasDemoRuns),
      lastRun: cacheSnapshot.lastRun || null,
      activeRun,
      constellation: cacheSnapshot.constellation || null,
      recentActivity: tailerState.recentEvents.slice(0, 15).map(formatActivityItem),
      limits: cfg.roundtable,
    };
  }

  app.disable("x-powered-by");
  app.use(createSecurityMiddleware({ cfg }));
  app.use(express.json({ limit: "16kb" }));
  app.use(express.static(path.join(__dirname, "..", "public")));

  app.get("/api/standby", async (_req, res) => {
    try {
      res.json(await buildStandbySnapshot());
    } catch {
      res.status(500).json({ error: "Failed to build standby state." });
    }
  });

  app.get("/api/stream", async (req, res) => {
    try {
      const initialSnapshot = await buildStandbySnapshot();
      const replayFrames = initialSnapshot.activeRun
        ? [{ event: "roundtable_update", data: initialSnapshot.activeRun }]
        : [];
      sseHub.handleConnection(req, res, { initialSnapshot, replayFrames });
    } catch {
      if (!res.headersSent) res.status(500).json({ error: "Failed to open event stream." });
    }
  });

  if (prototypeMode) {
    app.use("/api", (req, res, next) => {
      if (!isPrototypeBlockedDbRoute(req.method, req.path)) return next();
      return res.status(503).json({
        errorCode: "PROTOTYPE_MODE",
        error:
          "Prototype preview mode (IDEAVAULT_PROTOTYPE_MODE=1): no AlloyDB connection configured. Click 'Replay Demo (Loop)' to preview offline, or configure .env and restart without IDEAVAULT_PROTOTYPE_MODE.",
      });
    });
  }

  const embeddingLimiter = createRateLimiter({ windowMs: 60_000, max: 30 });
  app.use("/api", createRoundtableRouter({ roundtable, sseHub, constellationService, db, tailer }));
  app.use(
    "/api",
    createIdeasRouter({
      db,
      budget,
      constellationService,
      sseHub,
      tailer,
      embeddingLimiter,
      activityLogPath,
      nowFn,
    })
  );

  async function startLifecycle() {
    await tailer.start();
  }

  async function shutdown(httpServer) {
    shuttingDown = true;
    clearTimeout(mcpSyncTimer);
    mcpSyncTimer = null;
    if (roundtable.isRunning()) {
      await roundtable.stop({ waitForUnwind: true, unwindTimeoutMs: 4500 }).catch(() => {});
    }
    await tailer.close().catch(() => {});
    sseHub.closeAll();
    if (httpServer) {
      await new Promise((resolve) => {
        const forceTimer = setTimeout(() => {
          httpServer.closeAllConnections?.();
          resolve();
        }, 3000);
        forceTimer.unref?.();
        httpServer.closeAllConnections?.();
        httpServer.close(() => {
          clearTimeout(forceTimer);
          resolve();
        });
      });
    }
    await db.closePool().catch(() => {});
  }

  return { app, cfg, sseHub, tailer, roundtable, budget, cache, startLifecycle, shutdown, buildStandbySnapshot };
}

export async function startServer() {
  const prototypeMode = process.env.IDEAVAULT_PROTOTYPE_MODE === "1";
  const cfg = loadEnvAndConfig({ requireDb: !prototypeMode });
  if (!prototypeMode) defaultDb.configureDb({ applicationName: cfg.applicationName, config: cfg });

  const { app, startLifecycle, shutdown } = createApp({ config: cfg, prototypeMode });
  await startLifecycle();
  const server = await new Promise((resolve, reject) => {
    const listener = app.listen(cfg.port, cfg.host, () => resolve(listener));
    listener.on("error", reject);
  });
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : cfg.port;
  console.log(`IdeaVault Roundtable listening on ${formatListenUrl(cfg.host, actualPort)}${prototypeMode ? " (prototype mode)" : ""}`);

  let stopping = false;
  const onSignal = (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`\nReceived ${signal}, shutting down IdeaVault gracefully...`);
    shutdown(server).finally(() => process.exit(0));
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer().catch((err) => {
    console.error("Failed to start IdeaVault server:", err.message);
    process.exit(1);
  });
}
