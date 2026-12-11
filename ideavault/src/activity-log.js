import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ALLOWED_ACTORS = Object.freeze(["web", "mcp-agent", "sandbox-test"]);
export const ALLOWED_OPS = Object.freeze([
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

export const ACTOR_LABELS = Object.freeze({
  "mcp-agent": "Live MCP Agent (Antigravity)",
  "sandbox-test": "Sandbox Verification Script",
  web: "Web UI",
});

export function formatActivityItem(event) {
  let persistenceLabel = "Read / Search";
  if (event.op === "create_idea" || event.op === "update_status") persistenceLabel = "Permanent";
  else if (event.op === "roundtable_run" || event.op === "roundtable_llm") persistenceLabel = "Roundtable SQL";
  else if (event.op === "swarm_run" || event.op === "sandbox_summary") persistenceLabel = "Legacy Verification";
  return { event, actorLabel: ACTOR_LABELS[event.actor] || event.actor, persistenceLabel };
}

export const MAX_ACTIVITY_LINE_BYTES = 512;

function toNonNegInt(val, fallback = 0) {
  if (val == null || Number.isNaN(Number(val))) return fallback;
  return Math.max(0, Math.round(Number(val)));
}

function toNullableNonNegInt(val) {
  if (val == null || Number.isNaN(Number(val))) return null;
  return Math.max(0, Math.round(Number(val)));
}

function toNullableFloat(val) {
  if (val == null || Number.isNaN(Number(val))) return null;
  return Number(Number(val).toFixed(6));
}

function sanitizeErrorCode(val) {
  if (!val) return null;
  const cleaned = String(val)
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return cleaned || "DB_ERROR";
}

/**
 * Resolves `<repo>/.local/activity.jsonl` from module location so MCP hosts with
 * arbitrary working directories always write to the repository log file.
 * Supports `IDEAVAULT_ACTIVITY_LOG=off` (case-insensitive) or custom paths.
 */
export function resolveActivityLogPath() {
  const override = process.env.IDEAVAULT_ACTIVITY_LOG;
  if (override !== undefined) {
    const trimmed = override.trim();
    if (trimmed.toLowerCase() === "off") {
      return null;
    }
    if (trimmed.length > 0) {
      return path.resolve(process.cwd(), trimmed);
    }
  }
  return path.resolve(__dirname, "..", "..", ".local", "activity.jsonl");
}

/**
 * Builds and validates a strictly allowlisted v1 JSONL metadata event.
 * Throws if actor/op are invalid or the serialized UTF-8 line is >= 512 bytes.
 */
export function buildActivityEvent(fields) {
  if (!fields || typeof fields !== "object") {
    throw new Error("Activity event payload must be an object.");
  }

  const { actor, op } = fields;
  if (!ALLOWED_ACTORS.includes(actor)) {
    throw new Error(`Invalid activity actor: ${String(actor)}`);
  }
  if (!ALLOWED_OPS.includes(op)) {
    throw new Error(`Invalid activity op: ${String(op)}`);
  }

  const event = {
    v: 1,
    ts: typeof fields.ts === "string" && fields.ts ? fields.ts : new Date().toISOString(),
    actor,
    op,
    ok: Boolean(fields.ok),
    latency_ms: toNonNegInt(fields.latency_ms, 0),
    woke_from_sleep: Boolean(fields.woke_from_sleep),
    embedding_calls: toNonNegInt(fields.embedding_calls, 0),
    embedding_chars: toNonNegInt(fields.embedding_chars, 0),
    llm_calls: toNonNegInt(fields.llm_calls, 0),
    llm_est_usd_micros: toNonNegInt(fields.llm_est_usd_micros, 0),
    result_count: toNonNegInt(fields.result_count, 0),
    top_similarity: toNullableFloat(fields.top_similarity),
    control_similarity: toNullableFloat(fields.control_similarity),
    connect_ms: toNullableNonNegInt(fields.connect_ms),
    insert_embed_ms: toNullableNonNegInt(fields.insert_embed_ms),
    vector_search_ms: toNullableNonNegInt(fields.vector_search_ms),
    error_code: sanitizeErrorCode(fields.error_code),
  };

  const line = `${JSON.stringify(event)}\n`;
  if (Buffer.byteLength(line, "utf8") >= MAX_ACTIVITY_LINE_BYTES) {
    throw new Error(`Serialized activity event exceeds ${MAX_ACTIVITY_LINE_BYTES - 1} bytes.`);
  }
  return event;
}

/**
 * Validates and ensures `parentDir` is a non-symlink directory, enforcing `0o700`
 * on newly created directories or `.local` folders (avoiding `/var -> /private/var` issues).
 */
export async function ensureSecureParentDir(parentDir) {
  let createdDir = false;
  try {
    const parentStat = await fsp.lstat(parentDir);
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      throw new Error(`Refusing symlink or non-directory parent: ${parentDir}`);
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
    await fsp.mkdir(parentDir, { recursive: true, mode: 0o700 });
    const createdStat = await fsp.lstat(parentDir);
    if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
      throw new Error(`Refusing symlink or non-directory parent: ${parentDir}`);
    }
    createdDir = true;
  }

  if (createdDir || path.basename(parentDir) === ".local") {
    const parentStat = await fsp.lstat(parentDir);
    if ((parentStat.mode & 0o777) !== 0o700) {
      await fsp.chmod(parentDir, 0o700);
    }
  }
}

/**
 * Appends one v1 telemetry event with `0o700` dir / `0o600` file protections and `O_NOFOLLOW`.
 * Defaults to fail-open (`stderr` warning); pass `{ failClosed: true }` to throw on write/symlink/disabled errors.
 */
export async function appendActivityEvent(
  fields,
  { failClosed = false, logPathOverride = undefined } = {}
) {
  let fh = null;
  try {
    const logPath =
      logPathOverride !== undefined ? logPathOverride : resolveActivityLogPath();
    if (!logPath) {
      if (failClosed) {
        throw new Error(
          "Activity ledger disabled (IDEAVAULT_ACTIVITY_LOG=off); fail-closed write refused."
        );
      }
      return null;
    }

    const event = buildActivityEvent(fields);
    const payload = Buffer.from(`${JSON.stringify(event)}\n`, "utf8");
    const parentDir = path.dirname(logPath);

    await ensureSecureParentDir(parentDir);

    try {
      const fileStat = await fsp.lstat(logPath);
      if (fileStat.isSymbolicLink()) {
        throw new Error(`Refusing symlink activity log: ${logPath}`);
      }
    } catch (err) {
      if (err?.code !== "ENOENT") {
        throw err;
      }
    }

    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_APPEND |
      fs.constants.O_NOFOLLOW;
    fh = await fsp.open(logPath, flags, 0o600);
    const openStat = await fh.stat();
    if (!openStat.isFile()) {
      throw new Error(`Refusing non-regular activity log target: ${logPath}`);
    }
    if ((openStat.mode & 0o777) !== 0o600) {
      await fh.chmod(0o600);
    }

    await fh.writeFile(payload);
    return event;
  } catch (err) {
    if (failClosed) {
      throw err;
    }
    console.error("Activity telemetry write skipped:", err?.message || String(err));
    return null;
  } finally {
    if (fh) {
      await fh.close().catch(() => {});
    }
  }
}
