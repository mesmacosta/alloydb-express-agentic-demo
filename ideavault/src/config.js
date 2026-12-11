import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const REPO_ROOT = path.resolve(__dirname, "..", "..");
export const DEFAULT_ENV_PATH = path.join(REPO_ROOT, ".env");
export const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

const CALLER_PROJECT_OVERRIDES = [
  "GCP_PROJECT_ID",
  "GCP_EXPECTED_PROJECT_ID",
  "GOOGLE_CLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "GOOGLE_PROJECT",
  "GCLOUD_PROJECT",
];

export const DEFAULT_ROUNDTABLE_MODEL = "gemini-3.1-flash-lite";
export const ROUNDTABLE_MODEL_PRICING = Object.freeze({
  "gemini-3.1-flash-lite": Object.freeze({ inputPer1M: 0.25, outputPer1M: 1.5 }),
  "gemini-2.5-flash-lite": Object.freeze({ inputPer1M: 0.1, outputPer1M: 0.4 }),
  "gemini-2.5-flash": Object.freeze({ inputPer1M: 0.3, outputPer1M: 2.5 }),
});
export const ALLOWED_ROUNDTABLE_MODELS = new Set(Object.keys(ROUNDTABLE_MODEL_PRICING));

export const ROUNDTABLE_LIMIT_SPECS = Object.freeze({
  maxCallsPerRun: { envKey: "ROUNDTABLE_MAX_CALLS_PER_RUN", fallback: 4, min: 3, max: 4 },
  maxRunsPerDay: { envKey: "ROUNDTABLE_MAX_RUNS_PER_DAY", fallback: 20, min: 1, max: 40 },
  maxRunsPerMonth: { envKey: "ROUNDTABLE_MAX_RUNS_PER_MONTH", fallback: 200, min: 1, max: 400 },
  maxEstUsdCentsPerMonth: {
    envKey: "ROUNDTABLE_MAX_EST_USD_CENTS_PER_MONTH",
    fallback: 100,
    min: 5,
    max: 500,
  },
  maxEmbedCharsPerMonth: {
    envKey: "ROUNDTABLE_MAX_EMBED_CHARS_PER_MONTH",
    fallback: 100000,
    min: 1000,
    max: 250000,
  },
  cooldownMs: { envKey: "ROUNDTABLE_COOLDOWN_MS", fallback: 5000, min: 1000, max: 30000 },
  statementTimeoutMs: {
    envKey: "ROUNDTABLE_STATEMENT_TIMEOUT_MS",
    fallback: 45000,
    min: 10000,
    max: 60000,
  },
  connectTimeoutMs: {
    envKey: "ROUNDTABLE_CONNECT_TIMEOUT_MS",
    fallback: 45000,
    min: 5000,
    max: 60000,
  },
});

function parseClampedInt(raw, { fallback, min, max }) {
  if (raw === undefined || raw === null) return fallback;
  const trimmed = String(raw).trim();
  if (!/^-?\d+$/.test(trimmed)) return fallback;
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

export function resolveRoundtableModelId(rawModelId) {
  const candidate = String(rawModelId || "").trim();
  return ALLOWED_ROUNDTABLE_MODELS.has(candidate) ? candidate : DEFAULT_ROUNDTABLE_MODEL;
}

/**
 * Clamps all runtime Roundtable and spend limits to server-side hard ceilings.
 */
export function clampRoundtableLimits(envLike = {}) {
  const result = {};
  for (const [key, spec] of Object.entries(ROUNDTABLE_LIMIT_SPECS)) {
    result[key] = parseClampedInt(envLike[spec.envKey], spec);
  }
  return result;
}

/**
 * Safely opens, stats, scans, and parses `.env` using `O_NOFOLLOW`, owner-only
 * `0600`/`0400` permissions check, command-substitution rejection, and `dotenv.parse()`.
 */
export function parseSecureEnvFile(envPath = DEFAULT_ENV_PATH) {
  let fd = null;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(envPath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new Error("HARD GUARDRAIL: .env must be a regular non-symlink file.");
    }
    const mode = st.mode & 0o777;
    if (mode !== 0o600 && mode !== 0o400) {
      throw new Error(
        `HARD GUARDRAIL: .env permissions are ${mode.toString(8).padStart(4, "0")} (must be owner-only 0600 or 0400).`
      );
    }

    const rawText = fs.readFileSync(fd, "utf8");
    const lines = rawText.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (trimmed.includes("$(") || trimmed.includes("`")) {
        throw new Error(
          `HARD GUARDRAIL: Shell command substitution syntax is forbidden in .env (line ${i + 1}).`
        );
      }
      const kvMatch = trimmed.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
      if (kvMatch) {
        const [, key, rawVal] = kvMatch;
        const isQuoted =
          rawVal.length >= 2 &&
          ((rawVal.startsWith('"') && rawVal.endsWith('"')) ||
            (rawVal.startsWith("'") && rawVal.endsWith("'")));
        if (!isQuoted && rawVal.includes("#")) {
          throw new Error(
            `HARD GUARDRAIL: Unquoted '#' in .env (line ${i + 1}, key ${key}). Wrap values containing '#' in double quotes or move comments to their own line.`
          );
        }
      }
    }
    return dotenv.parse(rawText);
  } catch (err) {
    if (err?.code === "ELOOP") {
      throw new Error("HARD GUARDRAIL: .env must be a regular non-symlink file.");
    }
    if (err?.code === "ENOENT") {
      const missingErr = new Error(
        "HARD GUARDRAIL: Missing repo-root .env file. Run `cp .env.example .env && chmod 600 .env`."
      );
      missingErr.code = "ENOENT";
      throw missingErr;
    }
    throw err;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

/**
 * Enforces project-lock and DB transport guardrails before connecting to PostgreSQL.
 */
export function assertProjectGuardrail(mergedEnv = process.env, callerEnv = process.env) {
  const projectId = String(mergedEnv.GCP_PROJECT_ID || "").trim();
  const expectedProjectId = String(mergedEnv.GCP_EXPECTED_PROJECT_ID || "").trim();

  if (!projectId || !expectedProjectId) {
    throw new Error(
      "HARD GUARDRAIL: GCP_PROJECT_ID and GCP_EXPECTED_PROJECT_ID must be set in .env before running IdeaVault."
    );
  }
  if (projectId.includes("your-gcp") || expectedProjectId.includes("your-gcp")) {
    throw new Error(
      "HARD GUARDRAIL: Replace placeholder GCP project IDs in .env before running IdeaVault."
    );
  }
  if (projectId !== expectedProjectId) {
    throw new Error(
      `HARD GUARDRAIL: GCP_PROJECT_ID ('${projectId}') must match GCP_EXPECTED_PROJECT_ID ('${expectedProjectId}').`
    );
  }

  for (const key of CALLER_PROJECT_OVERRIDES) {
    const callerVal = callerEnv?.[key];
    if (callerVal && String(callerVal).trim() !== expectedProjectId) {
      throw new Error(
        `HARD GUARDRAIL: Environment variable ${key} ('${callerVal}') conflicts with expected project '${expectedProjectId}'.`
      );
    }
  }

  const dbPassword = String(mergedEnv.DB_PASSWORD || "");
  if (!dbPassword || dbPassword.includes("replace-with")) {
    throw new Error(
      "HARD GUARDRAIL: DB_PASSWORD must be configured with a non-placeholder value in .env."
    );
  }

  const dbHost = String(mergedEnv.DB_HOST || "127.0.0.1").trim();
  const useSsl = String(mergedEnv.DB_SSL || "false").toLowerCase() === "true";
  if (!LOOPBACK_HOSTS.has(dbHost) && !useSsl) {
    throw new Error(
      `SECURITY GUARDRAIL: DB_SSL=true is required when connecting to non-loopback host '${dbHost}'.`
    );
  }
}

/**
 * Loads configuration without side effects on import. Supports `envOverride` DI for unit tests.
 */
export function loadEnvAndConfig({
  envPath = DEFAULT_ENV_PATH,
  callerEnv = process.env,
  requireDb = true,
  envOverride = null,
} = {}) {
  let fileEnv = {};
  if (envOverride) {
    fileEnv = { ...envOverride };
  } else {
    try {
      fileEnv = parseSecureEnvFile(envPath);
    } catch (err) {
      if (!requireDb && err?.code === "ENOENT") {
        fileEnv = {};
      } else {
        throw err;
      }
    }
  }
  const mergedEnv = { ...fileEnv };

  for (const passthrough of [
    "HOST",
    "PORT",
    "ALLOW_NON_LOOPBACK",
    "IDEAVAULT_ACTIVITY_LOG",
    "IDEAVAULT_APP_NAME",
    "DB_CONNECT_TIMEOUT_MS",
    "DB_STATEMENT_TIMEOUT_MS",
    "ROUNDTABLE_MODEL_ID",
    ...Object.values(ROUNDTABLE_LIMIT_SPECS).map((s) => s.envKey),
  ]) {
    if (callerEnv && callerEnv[passthrough] !== undefined && callerEnv[passthrough] !== "") {
      mergedEnv[passthrough] = callerEnv[passthrough];
    }
  }

  if (requireDb) {
    assertProjectGuardrail(mergedEnv, callerEnv);
  }

  const host = String(mergedEnv.HOST || "127.0.0.1").trim();
  const port = parseClampedInt(mergedEnv.PORT, { fallback: 3000, min: 0, max: 65535 });
  const allowNonLoopback = String(mergedEnv.ALLOW_NON_LOOPBACK || "false").toLowerCase() === "true";
  const dbHost = String(mergedEnv.DB_HOST || "127.0.0.1").trim();
  const dbPort = parseClampedInt(mergedEnv.DB_PORT, { fallback: 5432, min: 1, max: 65535 });
  const useSsl = String(mergedEnv.DB_SSL || "false").toLowerCase() === "true";
  const connectTimeoutMs = parseClampedInt(mergedEnv.DB_CONNECT_TIMEOUT_MS, {
    fallback: 45000,
    min: 1000,
    max: 60000,
  });
  const statementTimeoutMs = parseClampedInt(mergedEnv.DB_STATEMENT_TIMEOUT_MS, {
    fallback: 30000,
    min: 1000,
    max: 60000,
  });

  return {
    repoRoot: REPO_ROOT,
    envPath,
    prototypeMode: !requireDb,
    host,
    port,
    allowNonLoopback,
    applicationName: String(mergedEnv.IDEAVAULT_APP_NAME || "ideavault-web"),
    db: {
      host: dbHost,
      port: dbPort,
      user: String(mergedEnv.DB_USER || "postgres"),
      password: mergedEnv.DB_PASSWORD,
      database: String(mergedEnv.DB_NAME || "postgres"),
      ssl: useSsl ? { rejectUnauthorized: true } : false,
      connectTimeoutMillis: connectTimeoutMs,
      statement_timeout: statementTimeoutMs,
    },
    roundtable: {
      ...clampRoundtableLimits(mergedEnv),
      modelId: resolveRoundtableModelId(mergedEnv.ROUNDTABLE_MODEL_ID),
    },
    raw: mergedEnv,
  };
}
