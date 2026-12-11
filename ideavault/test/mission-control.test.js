import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { appendActivityEvent, buildActivityEvent } from "../src/activity-log.js";
import { clampRoundtableLimits } from "../src/config.js";
import { createApp } from "../src/server.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PKG_PATH = path.resolve(__dirname, "..", "package.json");

function createStubDb(overrides = {}) {
  const calls = {
    listIdeas: 0,
    fetchConstellationInputs: 0,
    createIdea: 0,
    pingDatabase: 0,
    poolQueries: [],
  };

  const stub = {
    calls,
    getPoolStats: () => ({ totalCount: 0, idleCount: 0, waitingCount: 0 }),
    closePool: async () => {},
    extractPgErrorCode: (err) => err?.code || null,
    isPreExecutionError: (err) => err?.code === "ECONNREFUSED",
    buildPgConfig: ({ applicationName }) => ({
      host: "127.0.0.1",
      port: 5432,
      application_name: applicationName,
    }),
    pool: {
      query: async (sql, params) => {
        calls.poolQueries.push({ sql, params });
        return { rows: [], rowCount: 0 };
      },
    },
    getInteractivePool: () => ({
      query: async (sql, params) => {
        calls.poolQueries.push({ sql, params });
        return { rows: [], rowCount: 0 };
      },
    }),
    checkoutInteractiveClient: async () => createStubPgClient(120),
    pingDatabase: async () => {
      calls.pingDatabase += 1;
      return { ok: true, latencyMs: 12, wokeFromSleep: false, pgVersion: "18", totalIdeas: 0 };
    },
    listIdeas: async () => {
      calls.listIdeas += 1;
      return [
        {
          id: "11111111-1111-4111-8111-111111111111",
          title: "Synced MCP Spark",
          notes: "Captured from Antigravity",
          tags: ["mcp"],
          source: "mcp-agent",
          status: "seed",
          created_at: new Date().toISOString(),
        },
      ];
    },
    fetchConstellationInputs: async () => {
      calls.fetchConstellationInputs += 1;
      return {
        nodes: [
          {
            id: "11111111-1111-4111-8111-111111111111",
            title: "Synced MCP Spark",
            status: "seed",
            source: "mcp-agent",
            tags: ["mcp"],
            created_at: new Date().toISOString(),
          },
        ],
        pairs: [],
        totalCount: 1,
        truncated: false,
      };
    },
    createIdea: async ({ title, notes, tags }) => {
      calls.createIdea += 1;
      return {
        id: "22222222-2222-4222-8222-222222222222",
        title,
        notes,
        tags,
        source: "web",
        status: "seed",
        created_at: new Date().toISOString(),
      };
    },
    findRelatedIdeas: async () => [],
    findRelatedIdeasById: async () => [],
    updateIdeaStatus: async ({ id, status }) => ({ id, status }),
    ...overrides,
  };
  return stub;
}

function createStubPgClient(delayMs = 5, overrides = {}) {
  return {
    released: false,
    destroyed: false,
    release(destroy = false) {
      this.released = true;
      if (destroy) this.destroyed = true;
    },
    async query(sql) {
      if (sql.includes("pg_backend_pid")) {
        await new Promise((r) => setTimeout(r, delayMs));
        return { rows: [{ pid: 9001, has_indexed_ideas: true }] };
      }
      if (sql.includes("ai.generate")) {
        await new Promise((r) => setTimeout(r, delayMs));
        return {
          rows: [
            {
              out: JSON.stringify({
                title: "Stubbed Idea",
                notes: "Stubbed refined notes for HTTP route check.",
                tags: ["alloydb", "agents"],
                summary: "Stubbed architect summary.",
                stance: "promote",
                verdict: "promote",
                rationale: "Stubbed rationale.",
                risk: "Low risk.",
                suggestion: "Ship directly.",
              }),
            },
          ],
        };
      }
      if (sql.includes("INSERT INTO roundtable_runs")) {
        return { rows: [{ id: "11111111-1111-4111-8111-111111111111" }] };
      }
      return { rows: [], rowCount: 1 };
    },
    ...overrides,
  };
}

function rawHttpRequest({ port, method = "GET", reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const extraHeaders = {
      Host: headers.Host || `127.0.0.1:${port}`,
      ...headers,
    };
    if (body !== null && !Object.keys(extraHeaders).some((k) => k.toLowerCase() === "content-length")) {
      extraHeaders["Content-Length"] = Buffer.byteLength(body);
    }
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path: reqPath,
        agent: false,
        headers: extraHeaders,
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          raw += chunk;
        });
        res.on("end", () => {
          resolve({ status: res.statusCode, headers: res.headers, body: raw });
        });
      }
    );
    req.on("error", reject);
    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

function openSseClient({ port, reqPath = "/api/stream" }) {
  return new Promise((resolve, reject) => {
    const events = [];
    let buffer = "";
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: "GET",
        path: reqPath,
        headers: { Host: `127.0.0.1:${port}` },
      },
      (res) => {
        if (res.statusCode !== 200) {
          let errBody = "";
          res.on("data", (c) => {
            errBody += c;
          });
          res.on("end", () => resolve({ status: res.statusCode, body: errBody, close: () => req.destroy() }));
          return;
        }
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buffer += chunk;
          let idx;
          while ((idx = buffer.indexOf("\n\n")) !== -1) {
            const frame = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            if (!frame || frame.startsWith(":")) continue;
            let eventName = "message";
            let dataStr = "";
            for (const line of frame.split("\n")) {
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
            }
            if (dataStr) {
              try {
                events.push({ event: eventName, data: JSON.parse(dataStr) });
              } catch {
                // ignore malformed test frame
              }
            }
          }
        });
        resolve({
          status: res.statusCode,
          events,
          close: () => {
            res.destroy();
            req.destroy();
          },
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

async function waitFor(predicateFn, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicateFn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for condition.");
}

test("Mission Control enforces Zero-Wake boot, ignores historical MCP backfill, and debounces live MCP auto-sync", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ideavault-mc-sync-"));
  const localDir = path.join(tmpDir, ".local");
  const activityLogPath = path.join(localDir, "activity.jsonl");
  await fsp.mkdir(localDir, { recursive: true, mode: 0o700 });

  // Seed historical MCP event BEFORE starting server (must NOT trigger DB wake!)
  const oldEv = buildActivityEvent({
    ts: new Date(Date.now() - 120_000).toISOString(),
    actor: "mcp-agent",
    op: "create_idea",
    ok: true,
    latency_ms: 45,
    embedding_calls: 1,
    embedding_chars: 120,
    result_count: 1,
  });
  await fsp.writeFile(activityLogPath, `${JSON.stringify(oldEv)}\n`, { mode: 0o600 });

  const db = createStubDb();
  const ctx = createApp({
    db,
    localDir,
    activityLogPath,
    keepaliveMs: 60_000,
    mcpSyncDebounceMs: 50,
  });
  await ctx.startLifecycle();

  const httpServer = await new Promise((resolve) => {
    const s = ctx.app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const port = httpServer.address().port;

  const sse = await openSseClient({ port });
  try {
    const htmlRes = await rawHttpRequest({ port, reqPath: "/" });
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers["content-security-policy"], /img-src 'self' data:/);
    assert.match(htmlRes.headers["content-security-policy"], /base-uri 'self'/);

    const standbyRes = await rawHttpRequest({ port, reqPath: "/api/standby" });
    assert.equal(standbyRes.status, 200);
    const standby = JSON.parse(standbyRes.body);
    assert.deepEqual(standby.poolStats, { totalCount: 0, idleCount: 0, waitingCount: 0 });
    assert.equal(standby.recentActivity.length, 1);

    await waitFor(() => sse.events.some((e) => e.event === "standby_snapshot"));
    // Zero DB calls happened from historical boot backfill
    assert.equal(db.calls.listIdeas, 0);
    assert.equal(db.calls.fetchConstellationInputs, 0);

    // Append a LIVE mcp-agent create_idea event while SSE client is connected
    const prevEnv = process.env.IDEAVAULT_ACTIVITY_LOG;
    process.env.IDEAVAULT_ACTIVITY_LOG = activityLogPath;
    try {
      await appendActivityEvent({
        actor: "mcp-agent",
        op: "create_idea",
        ok: true,
        latency_ms: 35,
        embedding_calls: 1,
        embedding_chars: 90,
        result_count: 1,
      });
    } finally {
      if (prevEnv === undefined) delete process.env.IDEAVAULT_ACTIVITY_LOG;
      else process.env.IDEAVAULT_ACTIVITY_LOG = prevEnv;
    }

    await ctx.tailer.pollNow();
    await waitFor(
      () =>
        sse.events.some((e) => e.event === "vault_sync") &&
        sse.events.some((e) => e.event === "constellation_update")
    );
    assert.equal(db.calls.listIdeas, 1);
    assert.equal(db.calls.fetchConstellationInputs, 1);
  } finally {
    sse.close();
    await ctx.shutdown(httpServer);
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Roundtable HTTP layer enforces Sec-Fetch-Site, exact-port Origin CSRF & 415 on all non-safe methods, single-flight 409, STOP 202, 0-socket reset, and SSE 4-client cap", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ideavault-rt-sec-"));
  const localDir = path.join(tmpDir, ".local");
  const activityLogPath = path.join(localDir, "activity.jsonl");

  const db = createStubDb();
  const ctx = createApp({
    db,
    localDir,
    activityLogPath,
    keepaliveMs: 60_000,
    config: {
      host: "127.0.0.1",
      port: 0,
      allowNonLoopback: false,
      applicationName: "ideavault-web",
      roundtable: { ...clampRoundtableLimits({}), modelId: "gemini-3.1-flash-lite" },
    },
  });
  await ctx.startLifecycle();

  const httpServer = await new Promise((resolve) => {
    const s = ctx.app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const port = httpServer.address().port;

  const openStreams = [];
  let serverClosed = false;
  try {
    // 1. Sec-Fetch-Site cross-site blocked even on GET routes
    const crossSiteGet = await rawHttpRequest({
      port,
      reqPath: "/api/standby",
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    assert.equal(crossSiteGet.status, 403);

    const crossSiteRelated = await rawHttpRequest({
      port,
      reqPath: "/api/ideas/related?q=hello",
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    assert.equal(crossSiteRelated.status, 403);

    // 2. Origin CSRF & 415 enforcement across POST, PATCH, PUT, DELETE
    for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
      const wrongPortOrigin = await rawHttpRequest({
        port,
        method,
        reqPath: "/api/roundtable/stop",
        headers: {
          Origin: "http://127.0.0.1:5173",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(wrongPortOrigin.status, 403, `Expected 403 for ${method} wrong-port Origin`);

      const nullOrigin = await rawHttpRequest({
        port,
        method,
        reqPath: "/api/roundtable/stop",
        headers: {
          Origin: "null",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(nullOrigin.status, 403, `Expected 403 for ${method} null Origin`);

      const nonJson = await rawHttpRequest({
        port,
        method,
        reqPath: "/api/roundtable/stop",
        headers: {
          Origin: `http://127.0.0.1:${port}`,
          "Content-Type": "text/plain",
        },
        body: "{}",
      });
      assert.equal(nonJson.status, 415, `Expected 415 for ${method} non-JSON`);
    }

    const validIpv6 = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/roundtable/stop",
      headers: {
        Host: `[::1]:${port}`,
        Origin: `http://[::1]:${port}`,
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    assert.equal(validIpv6.status, 202);

    // 3. Standby exposes starters & reset short-circuits at 0 DB sockets
    const standbyRes = await rawHttpRequest({ port, reqPath: "/api/standby" });
    assert.equal(standbyRes.status, 200);
    const standbyBody = JSON.parse(standbyRes.body);
    assert.equal(standbyBody.starters.length, 4);
    assert.ok(standbyBody.starters.some((s) => s.key === "bloat-trap"));
    assert.equal(standbyBody.hasDemoRuns, false);

    const resetRes = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/roundtable/reset",
      headers: {
        Origin: `http://127.0.0.1:${port}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    assert.equal(resetRes.status, 200);
    assert.equal(JSON.parse(resetRes.body).dbTouched, false);
    assert.equal(db.calls.poolQueries.length, 0);

    // 4. Single-flight 409 on overlapping start & immediate 202 on STOP
    const validStarterPayload = JSON.stringify({
      starterKey: "overlap-critic",
      title: "AI Agent Idea Deduplicator on AlloyDB",
      notes: "Compare incoming agent feature ideas using AlloyDB pgvector cosine similarity.",
      tags: ["agents", "alloydb"],
    });
    const start1 = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/roundtable/start",
      headers: {
        Origin: `http://127.0.0.1:${port}`,
        "Content-Type": "application/json",
      },
      body: validStarterPayload,
    });
    assert.equal(start1.status, 202);

    const start2 = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/roundtable/start",
      headers: {
        Origin: `http://127.0.0.1:${port}`,
        "Content-Type": "application/json",
      },
      body: validStarterPayload,
    });
    assert.equal(start2.status, 409);

    const stopRes = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/roundtable/stop",
      headers: {
        Origin: `http://127.0.0.1:${port}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    assert.equal(stopRes.status, 202);

    const badPromote = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/roundtable/not-a-uuid/promote",
      headers: {
        Origin: `http://127.0.0.1:${port}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    assert.equal(badPromote.status, 400);

    // 5. SSE 4-client hard cap + slot recovery
    for (let i = 0; i < 4; i += 1) {
      const s = await openSseClient({ port });
      assert.equal(s.status, 200);
      openStreams.push(s);
    }
    const fifth = await openSseClient({ port });
    assert.equal(fifth.status, 429);
    fifth.close();

    openStreams.pop().close();
    await waitFor(() => ctx.sseHub.clientCount === 3);
    const recovered = await openSseClient({ port });
    assert.equal(recovered.status, 200);
    openStreams.push(recovered);

    // 6. Verify shutdown closes open SSE connections in < 1s
    const shutStart = Date.now();
    serverClosed = true;
    await ctx.shutdown(httpServer);
    const shutElapsed = Date.now() - shutStart;
    assert.ok(shutElapsed < 1000, `Expected < 1s shutdown, got ${shutElapsed}ms`);
  } finally {
    for (const s of openStreams) s.close();
    if (!serverClosed) await ctx.shutdown(httpServer).catch(() => {});
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("ideavault/package.json preserves strictly the 5 existing runtime dependencies", async () => {
  const pkg = JSON.parse(await fsp.readFile(PKG_PATH, "utf8"));
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), [
    "@modelcontextprotocol/sdk",
    "dotenv",
    "express",
    "pg",
    "zod",
  ]);
});

test("strict CSP static scan confirms zero unsafe DOM sinks, zero inline styles, and zero inline scripts under ideavault/public/", async () => {
  const publicDir = path.resolve(__dirname, "..", "public");

  async function walkFiles(dir) {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...(await walkFiles(full)));
      } else if (entry.isFile() && /\.(html|js)$/i.test(entry.name)) {
        files.push(full);
      }
    }
    return files;
  }

  const targets = await walkFiles(publicDir);
  assert.ok(targets.length >= 6, "Expected HTML + modular JS files under public/");

  const jsForbidden = [
    /\binnerHTML\b/,
    /\bouterHTML\b/,
    /\binsertAdjacentHTML\b/,
    /\beval\s*\(/,
    /setAttribute\(\s*['"]style['"]/,
    /\.style\./,
  ];

  for (const filePath of targets) {
    const content = await fsp.readFile(filePath, "utf8");
    if (filePath.endsWith(".html")) {
      assert.equal(/\sstyle\s*=/i.test(content), false, `Inline style attr in ${filePath}`);
      const inlineScriptRe = /<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/i;
      assert.equal(inlineScriptRe.test(content), false, `Inline script block in ${filePath}`);
    } else {
      for (const re of jsForbidden) {
        assert.equal(re.test(content), false, `Forbidden pattern ${re} matched in ${filePath}`);
      }
    }
  }
});

test("all 20 Nano Banana agent sprite PNGs exist and serve HTTP 200 image/png with strict CSP", async () => {
  const spritesDir = path.resolve(__dirname, "..", "public", "assets", "agents");
  const expectedSprites = [
    "architect-idle.png",
    "architect-action.png",
    "architect-win.png",
    "architect-lose.png",
    "skeptic-idle.png",
    "skeptic-action.png",
    "skeptic-win.png",
    "skeptic-lose.png",
    "scope_cutter-idle.png",
    "scope_cutter-action.png",
    "scope_cutter-win.png",
    "scope_cutter-lose.png",
    "alloydb-sleep.png",
    "alloydb-wake.png",
    "alloydb-active.png",
    "alloydb-shield.png",
    "mcp-idle.png",
    "mcp-active.png",
    "finale-win.png",
    "finale-lose.png",
  ];

  for (const name of expectedSprites) {
    const st = await fsp.stat(path.join(spritesDir, name));
    assert.ok(st.size > 100, `Sprite ${name} should be non-empty PNG`);
  }

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ideavault-sprites-"));
  const ctx = createApp({
    db: createStubDb(),
    localDir: path.join(tmpDir, ".local"),
    activityLogPath: path.join(tmpDir, ".local", "activity.jsonl"),
    keepaliveMs: 60_000,
  });
  await ctx.startLifecycle();
  const httpServer = await new Promise((resolve) => {
    const s = ctx.app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const port = httpServer.address().port;

  try {
    for (const rel of ["/assets/agents/architect-idle.png", "/assets/agents/finale-lose.png"]) {
      const res = await rawHttpRequest({ port, reqPath: rel });
      assert.equal(res.status, 200, `Expected 200 for ${rel}`);
      assert.match(String(res.headers["content-type"] || ""), /^image\/png/i);
      assert.match(String(res.headers["content-security-policy"] || ""), /img-src 'self' data:/);
    }
  } finally {
    await ctx.shutdown(httpServer);
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("POST /api/ideas/seed-demo inserts 5 demo sparks idempotently, updates statuses, and enforces monthly embed cap", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ideavault-seed-demo-"));
  const localDir = path.join(tmpDir, ".local");
  const activityLogPath = path.join(localDir, "activity.jsonl");
  const stored = [];
  let statusUpdates = 0;

  const db = createStubDb({
    listIdeas: async () => [...stored],
    createIdea: async ({ title, notes, tags, source }) => {
      const id = `10000000-0000-4000-8000-${String(stored.length + 1).padStart(12, "0")}`;
      const row = {
        id,
        title,
        notes,
        tags,
        source,
        status: "seed",
        created_at: new Date().toISOString(),
      };
      stored.push(row);
      return row;
    },
    updateIdeaStatus: async ({ id, status }) => {
      statusUpdates += 1;
      const target = stored.find((item) => item.id === id);
      if (target) target.status = status;
      return target || { id, status };
    },
    fetchConstellationInputs: async () => ({
      nodes: stored.map(({ id, title, status, source, tags, created_at }) => ({
        id,
        title,
        status,
        source,
        tags,
        created_at,
      })),
      pairs: [],
      totalCount: stored.length,
      truncated: false,
    }),
  });

  const ctx = createApp({
    db,
    localDir,
    activityLogPath,
    keepaliveMs: 60_000,
  });
  await ctx.startLifecycle();
  const httpServer = await new Promise((resolve) => {
    const s = ctx.app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const port = httpServer.address().port;
  const sse = await openSseClient({ port });

  try {
    const first = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/ideas/seed-demo",
      headers: {
        Origin: `http://127.0.0.1:${port}`,
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    assert.equal(first.status, 201);
    const body1 = JSON.parse(first.body);
    assert.equal(body1.seededCount, 5);
    assert.equal(body1.ideas.length, 5);
    assert.equal(body1.constellation.nodeCount, 5);
    assert.equal(statusUpdates, 3); // 1 prototyping + 2 shipped demo sparks

    await waitFor(
      () =>
        sse.events.some((e) => e.event === "vault_sync") &&
        sse.events.some((e) => e.event === "constellation_update")
    );

    const second = await rawHttpRequest({
      port,
      method: "POST",
      reqPath: "/api/ideas/seed-demo",
      headers: {
        Origin: `http://127.0.0.1:${port}`,
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    assert.equal(second.status, 200);
    const body2 = JSON.parse(second.body);
    assert.equal(body2.seededCount, 0);
    assert.equal(stored.length, 5);

    // Budget-capped test
    const cappedCtx = createApp({
      db: createStubDb({ listIdeas: async () => [] }),
      localDir,
      activityLogPath,
      keepaliveMs: 60_000,
      budget: {
        ingestLiveEvent() {},
        recordLocalEvent() {},
        checkEmbedBudget: () => ({
          ok: false,
          status: 429,
          errorCode: "BUDGET_CAPPED",
          error: "Monthly cap reached",
          limit: "ROUNDTABLE_MAX_EMBED_CHARS_PER_MONTH",
          measured: 100000,
          cap: 100000,
        }),
        checkRoundtablePreflight: () => ({ ok: true }),
        getSnapshot: () => ({}),
      },
    });
    await cappedCtx.startLifecycle();
    const cappedServer = await new Promise((resolve) => {
      const s = cappedCtx.app.listen(0, "127.0.0.1", () => resolve(s));
    });
    try {
      const cPort = cappedServer.address().port;
      const cappedRes = await rawHttpRequest({
        port: cPort,
        method: "POST",
        reqPath: "/api/ideas/seed-demo",
        headers: {
          Origin: `http://127.0.0.1:${cPort}`,
          "Sec-Fetch-Site": "same-origin",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(cappedRes.status, 429);
    } finally {
      await cappedCtx.shutdown(cappedServer);
    }
  } finally {
    sse.close();
    await ctx.shutdown(httpServer);
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
