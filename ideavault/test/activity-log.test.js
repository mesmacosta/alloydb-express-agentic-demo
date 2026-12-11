import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ALLOWED_ACTORS,
  ALLOWED_OPS,
  appendActivityEvent,
  buildActivityEvent,
  resolveActivityLogPath,
} from "../src/activity-log.js";
import {
  clampRoundtableLimits,
  loadEnvAndConfig,
  parseSecureEnvFile,
  resolveRoundtableModelId,
} from "../src/config.js";
import {
  extractPgErrorCode,
  getPoolStats,
  isPreExecutionError,
  pool,
} from "../src/db.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");

function withTempEnv(key, val, fn) {
  const hadKey = Object.prototype.hasOwnProperty.call(process.env, key);
  const prev = process.env[key];
  if (val === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = val;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (hadKey) {
        process.env[key] = prev;
      } else {
        delete process.env[key];
      }
    });
}

test("resolveActivityLogPath anchors to repo root regardless of cwd and supports off/empty", async () => {
  const originalCwd = process.cwd();
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ideavault-cwd-"));
  try {
    process.chdir(tmpDir);
    await withTempEnv("IDEAVAULT_ACTIVITY_LOG", undefined, () => {
      assert.equal(resolveActivityLogPath(), path.join(REPO_ROOT, ".local", "activity.jsonl"));
    });
    await withTempEnv("IDEAVAULT_ACTIVITY_LOG", "", () => {
      assert.equal(resolveActivityLogPath(), path.join(REPO_ROOT, ".local", "activity.jsonl"));
    });
    await withTempEnv("IDEAVAULT_ACTIVITY_LOG", "OFF", () => {
      assert.equal(resolveActivityLogPath(), null);
    });
    await withTempEnv("IDEAVAULT_ACTIVITY_LOG", "custom/events.jsonl", () => {
      assert.equal(resolveActivityLogPath(), path.resolve(process.cwd(), "custom/events.jsonl"));
    });
  } finally {
    process.chdir(originalCwd);
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("buildActivityEvent enforces enums, strict 18-key allowlist, and < 512 byte bound", () => {
  assert.deepEqual(ALLOWED_ACTORS, ["web", "mcp-agent", "sandbox-test"]);
  assert.deepEqual(ALLOWED_OPS, [
    "ping",
    "create_idea",
    "search_related",
    "search_related_by_id",
    "list_ideas",
    "update_status",
    "swarm_run",
    "sandbox_summary",
    "roundtable_run",
    "roundtable_llm",
  ]);

  const ev = buildActivityEvent({
    actor: "web",
    op: "search_related",
    ok: true,
    latency_ms: 142.4,
    woke_from_sleep: false,
    embedding_calls: 1,
    embedding_chars: 120,
    result_count: 3,
    top_similarity: 0.812,
    title: "SECRET USER TITLE",
    notes: "PRIVATE NOTES",
    queryText: "RAW USER QUERY",
    project_id: "should-strip",
  });

  assert.equal(Object.keys(ev).length, 18);
  assert.equal("title" in ev, false);
  assert.equal("notes" in ev, false);
  assert.equal("queryText" in ev, false);
  assert.equal("project_id" in ev, false);
  assert.equal(ev.v, 1);
  assert.equal(ev.latency_ms, 142);
  assert.equal(ev.llm_calls, 0);
  assert.equal(ev.llm_est_usd_micros, 0);

  const llmEv = buildActivityEvent({
    actor: "web",
    op: "roundtable_llm",
    ok: true,
    latency_ms: 1020,
    llm_calls: 1,
    llm_est_usd_micros: 3400,
    result_count: 1,
  });
  assert.equal(llmEv.llm_calls, 1);
  assert.equal(llmEv.llm_est_usd_micros, 3400);
  assert.ok(Buffer.byteLength(`${JSON.stringify(llmEv)}\n`, "utf8") < 512);

  const raw = JSON.stringify(ev);
  assert.ok(Buffer.byteLength(`${raw}\n`, "utf8") < 512);

  assert.throws(() =>
    buildActivityEvent({
      actor: "invalid-actor",
      op: "ping",
      ok: true,
    })
  );

  // Oversized string field (error_code capped, ts too large) triggers byte limit
  assert.throws(() =>
    buildActivityEvent({
      actor: "web",
      op: "ping",
      ok: false,
      ts: "x".repeat(520),
    })
  );
});

test("appendActivityEvent creates 0700 dir, 0600 file, writes zero stdout, and handles off kill-switch", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ideavault-log-"));
  const nestedDir = path.join(tmpDir, ".local");
  const targetLog = path.join(nestedDir, "activity.jsonl");

  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  let stdoutBytes = 0;
  process.stdout.write = (chunk, ...rest) => {
    stdoutBytes += Buffer.byteLength(String(chunk));
    return origStdoutWrite(chunk, ...rest);
  };

  try {
    await withTempEnv("IDEAVAULT_ACTIVITY_LOG", targetLog, async () => {
      const appended = await appendActivityEvent({
        actor: "mcp-agent",
        op: "create_idea",
        ok: true,
        latency_ms: 95,
        woke_from_sleep: false,
        embedding_calls: 1,
        embedding_chars: 84,
        result_count: 1,
        title: "do not persist",
      });
      assert.ok(appended !== null);
    });

    const dirStat = await fsp.stat(nestedDir);
    const fileStat = await fsp.stat(targetLog);
    assert.equal(dirStat.mode & 0o777, 0o700);
    assert.equal(fileStat.mode & 0o777, 0o600);

    await withTempEnv("IDEAVAULT_ACTIVITY_LOG", "off", async () => {
      const skipped = await appendActivityEvent({
        actor: "web",
        op: "ping",
        ok: true,
      });
      assert.equal(skipped, null);
    });

    const lines = (await fsp.readFile(targetLog, "utf8")).trim().split("\n");
    assert.equal(lines.length, 1);
    assert.equal(stdoutBytes, 0);
  } finally {
    process.stdout.write = origStdoutWrite;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("appendActivityEvent rejects symlinked target files and symlinked parent directories fail-open", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ideavault-sym-"));
  const realFile = path.join(tmpDir, "real.jsonl");
  const symFile = path.join(tmpDir, "link.jsonl");
  const realDir = path.join(tmpDir, "real-dir");
  const symDir = path.join(tmpDir, "sym-dir");

  await fsp.writeFile(realFile, "");
  await fsp.symlink(realFile, symFile);
  await fsp.mkdir(realDir);
  await fsp.symlink(realDir, symDir);

  const origStderrWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = () => true;

  try {
    await withTempEnv("IDEAVAULT_ACTIVITY_LOG", symFile, async () => {
      const res = await appendActivityEvent({ actor: "web", op: "ping", ok: true });
      assert.equal(res, null);
      assert.equal(await fsp.readFile(realFile, "utf8"), "");
    });

    await withTempEnv("IDEAVAULT_ACTIVITY_LOG", path.join(symDir, "activity.jsonl"), async () => {
      const res = await appendActivityEvent({ actor: "web", op: "ping", ok: true });
      assert.equal(res, null);
      assert.equal(fs.existsSync(path.join(realDir, "activity.jsonl")), false);
    });
  } finally {
    process.stderr.write = origStderrWrite;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("appendActivityEvent supports 10 concurrent appends producing 10 valid JSON lines", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ideavault-conc-"));
  const targetLog = path.join(tmpDir, ".local", "activity.jsonl");

  try {
    await withTempEnv("IDEAVAULT_ACTIVITY_LOG", targetLog, async () => {
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, idx) =>
          appendActivityEvent({
            actor: "sandbox-test",
            op: "create_idea",
            ok: true,
            latency_ms: 10 + idx,
            embedding_calls: 1,
            embedding_chars: 100 + idx,
            result_count: 1,
          })
        )
      );
      assert.equal(results.filter(Boolean).length, 10);
    });

    const lines = (await fsp.readFile(targetLog, "utf8")).trim().split("\n");
    assert.equal(lines.length, 10);
    for (const line of lines) {
      assert.ok(Buffer.byteLength(`${line}\n`, "utf8") < 512);
      const parsed = JSON.parse(line);
      assert.equal(parsed.v, 1);
      assert.equal(parsed.actor, "sandbox-test");
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("appendActivityEvent failClosed throws when disabled or symlinked, while fail-open returns null", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ideavault-failclosed-"));
  const symLog = path.join(tmpDir, "sym.jsonl");
  const targetLog = path.join(tmpDir, "target.jsonl");
  try {
    await withTempEnv("IDEAVAULT_ACTIVITY_LOG", "off", async () => {
      const resOpen = await appendActivityEvent({ actor: "web", op: "ping", ok: true });
      assert.equal(resOpen, null);
      await assert.rejects(
        () => appendActivityEvent({ actor: "web", op: "ping", ok: true }, { failClosed: true }),
        /IDEAVAULT_ACTIVITY_LOG=off/
      );
    });

    await fsp.writeFile(targetLog, "");
    await fsp.symlink(targetLog, symLog);
    const symOpen = await appendActivityEvent(
      { actor: "web", op: "roundtable_run", ok: true },
      { logPathOverride: symLog }
    );
    assert.equal(symOpen, null);
    await assert.rejects(
      () =>
        appendActivityEvent(
          { actor: "web", op: "roundtable_run", ok: true },
          { failClosed: true, logPathOverride: symLog }
        ),
      /symlink/
    );
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("config.js validates 0600/0400 non-symlink .env, rejects command substitution/overrides, and clamps roundtable limits", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "ideavault-cfg-"));
  const envFile = path.join(tmpDir, ".env");
  const symEnv = path.join(tmpDir, ".env.link");

  try {
    await fsp.writeFile(
      envFile,
      [
        "GCP_PROJECT_ID=synthetic-proj-123456",
        "GCP_EXPECTED_PROJECT_ID=synthetic-proj-123456",
        "DB_PASSWORD=strong-local-test-pw",
        "ROUNDTABLE_MAX_CALLS_PER_RUN=99",
        "ROUNDTABLE_MAX_RUNS_PER_DAY=abc",
        'DB_PASSWORD="MyStrong#Pass1234!"',
        "ROUNDTABLE_MODEL_ID=gemini-2.5-flash",
      ].join("\n"),
      { mode: 0o600 }
    );
    await fsp.chmod(envFile, 0o600);

    const cfg600 = loadEnvAndConfig({
      envPath: envFile,
      callerEnv: {},
      requireDb: true,
    });
    assert.equal(cfg600.roundtable.maxCallsPerRun, 4);
    assert.equal(cfg600.roundtable.maxRunsPerDay, 20);
    assert.equal(cfg600.roundtable.modelId, "gemini-2.5-flash");
    assert.equal(cfg600.db.password, "MyStrong#Pass1234!");
    assert.equal(cfg600.db.connectTimeoutMillis, 45000);
    assert.equal("gcp" in cfg600, false);

    assert.equal(resolveRoundtableModelId("unlisted-model"), "gemini-3.1-flash-lite");
    assert.equal(resolveRoundtableModelId("gemini-2.5-flash-lite"), "gemini-2.5-flash-lite");

    // Missing .env succeeds when requireDb: false (prototype preview mode) and fails when requireDb: true
    const missingEnvPath = path.join(tmpDir, "missing.env");
    const protoCfg = loadEnvAndConfig({ envPath: missingEnvPath, callerEnv: {}, requireDb: false });
    assert.equal(protoCfg.roundtable.modelId, "gemini-3.1-flash-lite");
    assert.throws(() => loadEnvAndConfig({ envPath: missingEnvPath, callerEnv: {}, requireDb: true }), /Missing repo-root \.env/);

    await fsp.chmod(envFile, 0o400);
    const parsed400 = parseSecureEnvFile(envFile);
    assert.equal(parsed400.GCP_EXPECTED_PROJECT_ID, "synthetic-proj-123456");

    await fsp.chmod(envFile, 0o644);
    assert.throws(() => parseSecureEnvFile(envFile), /0600 or 0400/);

    await fsp.symlink(envFile, symEnv);
    assert.throws(() => parseSecureEnvFile(symEnv), /non-symlink/);

    await fsp.chmod(envFile, 0o600);
    assert.throws(
      () =>
        loadEnvAndConfig({
          envPath: envFile,
          callerEnv: { GOOGLE_CLOUD_PROJECT: "other-project-999" },
          requireDb: true,
        }),
      /conflicts/
    );

    await fsp.writeFile(envFile, "DB_PASSWORD=unquoted#secret\n", { mode: 0o600 });
    assert.throws(() => parseSecureEnvFile(envFile), /HARD GUARDRAIL: Unquoted '#'/);

    await fsp.writeFile(envFile, "GCP_PROJECT_ID=$(whoami)\n", { mode: 0o600 });
    assert.throws(() => parseSecureEnvFile(envFile), /substitution syntax is forbidden/);

    const clamped = clampRoundtableLimits({
      ROUNDTABLE_MAX_CALLS_PER_RUN: "1",
      ROUNDTABLE_MAX_RUNS_PER_DAY: "999",
      ROUNDTABLE_MAX_RUNS_PER_MONTH: "9999",
      ROUNDTABLE_MAX_EST_USD_CENTS_PER_MONTH: "9999",
      ROUNDTABLE_MAX_EMBED_CHARS_PER_MONTH: "9999999",
      ROUNDTABLE_COOLDOWN_MS: "250",
      ROUNDTABLE_STATEMENT_TIMEOUT_MS: "100",
      ROUNDTABLE_CONNECT_TIMEOUT_MS: "999999",
    });
    assert.deepEqual(clamped, {
      maxCallsPerRun: 3,
      maxRunsPerDay: 40,
      maxRunsPerMonth: 400,
      maxEstUsdCentsPerMonth: 500,
      maxEmbedCharsPerMonth: 250000,
      cooldownMs: 1000,
      statementTimeoutMs: 10000,
      connectTimeoutMs: 60000,
    });
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("db.js opens 0 sockets on import and classifies AggregateError / pre-execution errors", () => {
  assert.deepEqual(getPoolStats(), { totalCount: 0, idleCount: 0, waitingCount: 0 });
  assert.equal(pool.totalCount, 0);

  const aggErr = new AggregateError([Object.assign(new Error("refused"), { code: "ECONNREFUSED" })], "connect failed");
  assert.equal(extractPgErrorCode(aggErr), "ECONNREFUSED");
  assert.equal(isPreExecutionError(aggErr), true);
  assert.equal(isPreExecutionError(Object.assign(new Error("timeout"), { message: "Connection terminated unexpectedly" })), true);
  assert.equal(isPreExecutionError(Object.assign(new Error("canceled"), { code: "57014" })), false);
});
