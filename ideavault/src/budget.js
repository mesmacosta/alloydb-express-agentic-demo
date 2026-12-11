import fs from "node:fs";
import { appendActivityEvent, resolveActivityLogPath } from "./activity-log.js";
import {
  clampRoundtableLimits,
  DEFAULT_ROUNDTABLE_MODEL,
  ROUNDTABLE_MODEL_PRICING,
} from "./config.js";

export const OUTPUT_THINKING_FLOOR = 2048;
export const RESERVED_MICROS_PER_CALL = 3500;

const HYDRATE_MAX_BYTES = 4 * 1024 * 1024;

function utcDayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function utcMonthKey(ms) {
  return new Date(ms).toISOString().slice(0, 7);
}

/**
 * Estimates per-call Vertex AI Gemini cost in micro-USD using per-model rates
 * and a mandatory 2,048-token output/thinking floor for worst-case budget safety.
 */
export function estimateLlmMicros(
  promptChars,
  rawOutputChars,
  modelId = DEFAULT_ROUNDTABLE_MODEL
) {
  const pricing =
    ROUNDTABLE_MODEL_PRICING[modelId] || ROUNDTABLE_MODEL_PRICING[DEFAULT_ROUNDTABLE_MODEL];
  const pChars = Math.max(0, Number(promptChars || 0));
  const oChars = Math.max(0, Number(rawOutputChars || 0));
  const inputTokens = Math.ceil(pChars / 3);
  const outputTokens = Math.max(Math.ceil(oChars / 3), OUTPUT_THINKING_FLOOR);
  return Math.ceil(inputTokens * pricing.inputPer1M + outputTokens * pricing.outputPer1M);
}

function eventDedupKey(ev) {
  return [
    ev?.ts || "",
    ev?.actor || "",
    ev?.op || "",
    Number(ev?.latency_ms || 0),
    Number(ev?.embedding_chars || 0),
    Number(ev?.llm_calls || 0),
    Number(ev?.llm_est_usd_micros || 0),
  ].join("|");
}

/**
 * Single-ledger spend & rate budget monitor backed strictly by `.local/activity.jsonl`.
 * Opens 0 DB sockets on boot or standby reads.
 */
export function createBudgetMonitor({
  limits = clampRoundtableLimits({}),
  activityLogPath = resolveActivityLogPath(),
  nowFn = () => Date.now(),
} = {}) {
  let activeDayKey = utcDayKey(nowFn());
  let activeMonthKey = utcMonthKey(nowFn());

  let runsToday = 0;
  let runsThisMonth = 0;
  let llmCallsThisMonth = 0;
  let estUsdMicrosThisMonth = 0;
  let persistedEmbedChars = 0;
  let latestOkTs = null;
  let lastRunCompletedAtMs = null;

  let corruptOrSymlinked = false;
  let corruptReason = null;

  const pendingFromTail = new Map();

  function rollCalendarIfNeeded() {
    const now = nowFn();
    const dayKey = utcDayKey(now);
    const monthKey = utcMonthKey(now);
    if (dayKey !== activeDayKey) {
      activeDayKey = dayKey;
      runsToday = 0;
    }
    if (monthKey !== activeMonthKey) {
      activeMonthKey = monthKey;
      runsThisMonth = 0;
      llmCallsThisMonth = 0;
      estUsdMicrosThisMonth = 0;
      persistedEmbedChars = 0;
    }
  }

  function applyEventCounters(ev) {
    if (!ev || typeof ev !== "object" || typeof ev.ts !== "string") return;
    const evDay = ev.ts.slice(0, 10);
    const evMonth = ev.ts.slice(0, 7);

    if (evMonth === activeMonthKey) {
      persistedEmbedChars += Math.max(0, Number(ev.embedding_chars || 0));
      llmCallsThisMonth += Math.max(0, Number(ev.llm_calls || 0));
      estUsdMicrosThisMonth += Math.max(0, Number(ev.llm_est_usd_micros || 0));
      if (ev.op === "roundtable_run") {
        runsThisMonth += 1;
      }
    }

    if (evDay === activeDayKey && ev.op === "roundtable_run") {
      runsToday += 1;
    }

    // Roundtable run preflight markers must not reset standby idle wake timers
    if (ev.ok === true && ev.op !== "roundtable_run") {
      if (!latestOkTs || ev.ts > latestOkTs) {
        latestOkTs = ev.ts;
      }
    }
  }

  function verifyLogRegularFileSync() {
    if (!activityLogPath) return true;
    try {
      const stat = fs.lstatSync(activityLogPath);
      if (stat.isSymbolicLink()) {
        corruptOrSymlinked = true;
        corruptReason = "Refused symlinked .local/activity.jsonl file.";
        return false;
      }
      if (!stat.isFile()) {
        corruptOrSymlinked = true;
        corruptReason = "Activity log path is not a regular file.";
        return false;
      }
      corruptOrSymlinked = false;
      corruptReason = null;
      return true;
    } catch (err) {
      if (err?.code === "ENOENT") {
        corruptOrSymlinked = false;
        corruptReason = null;
        return true;
      }
      corruptOrSymlinked = true;
      corruptReason = err?.message || "Activity log verification failed.";
      return false;
    }
  }

  function hydrateSync() {
    rollCalendarIfNeeded();
    runsToday = 0;
    runsThisMonth = 0;
    llmCallsThisMonth = 0;
    estUsdMicrosThisMonth = 0;
    persistedEmbedChars = 0;
    latestOkTs = null;
    corruptOrSymlinked = false;
    corruptReason = null;
    pendingFromTail.clear();

    if (!activityLogPath) return;

    let fd = null;
    try {
      const lstat = fs.lstatSync(activityLogPath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        corruptOrSymlinked = true;
        corruptReason = lstat.isSymbolicLink()
          ? "Refused symlinked .local/activity.jsonl file."
          : "Activity log path is not a regular file.";
        return;
      }

      const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
      fd = fs.openSync(activityLogPath, flags);
      const fstat = fs.fstatSync(fd);
      if (!fstat.isFile()) {
        corruptOrSymlinked = true;
        corruptReason = "Activity log path is not a regular file.";
        return;
      }

      const fileSize = fstat.size;
      if (fileSize === 0) return;

      const bytesToRead = Math.min(fileSize, HYDRATE_MAX_BYTES);
      const startOffset = fileSize - bytesToRead;
      const buf = Buffer.allocUnsafe(bytesToRead);
      const bytesRead = fs.readSync(fd, buf, 0, bytesToRead, startOffset);
      let text = buf.subarray(0, bytesRead).toString("utf8");
      if (startOffset > 0) {
        const firstNewline = text.indexOf("\n");
        text = firstNewline === -1 ? "" : text.slice(firstNewline + 1);
      }

      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          applyEventCounters(JSON.parse(trimmed));
        } catch {
          // Ignore malformed or partial trailing lines
        }
      }
    } catch (err) {
      if (err?.code !== "ENOENT") {
        corruptOrSymlinked = true;
        corruptReason =
          err?.code === "ELOOP"
            ? "Refused symlinked .local/activity.jsonl file."
            : "Activity log unreadable.";
      }
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close errors
        }
      }
    }
  }

  hydrateSync();

  function maxMonthlyMicrosCap() {
    return limits.maxEstUsdCentsPerMonth * 10000;
  }

  return {
    limits,
    hydrateSync,

    ingestLiveEvent(ev) {
      rollCalendarIfNeeded();
      const key = eventDedupKey(ev);
      const pending = pendingFromTail.get(key) || 0;
      if (pending > 0) {
        if (pending === 1) pendingFromTail.delete(key);
        else pendingFromTail.set(key, pending - 1);
        return;
      }
      applyEventCounters(ev);
    },

    recordLocalEvent(ev) {
      rollCalendarIfNeeded();
      if (!ev || typeof ev !== "object") return;
      if (activityLogPath) {
        const key = eventDedupKey(ev);
        pendingFromTail.set(key, (pendingFromTail.get(key) || 0) + 1);
      }
      applyEventCounters(ev);
    },

    checkEmbedBudget(chars) {
      rollCalendarIfNeeded();
      if (!verifyLogRegularFileSync()) {
        return {
          ok: false,
          status: 503,
          errorCode: "BUDGET_CAPPED",
          error: corruptReason,
          limit: "ACTIVITY_LOG_INVALID",
        };
      }
      const needed = Math.max(0, Number(chars || 0));
      if (persistedEmbedChars + needed > limits.maxEmbedCharsPerMonth) {
        return {
          ok: false,
          status: 429,
          errorCode: "BUDGET_CAPPED",
          error: "Monthly Vertex AI embedding character cap reached.",
          limit: "ROUNDTABLE_MAX_EMBED_CHARS_PER_MONTH",
          measured: persistedEmbedChars,
          cap: limits.maxEmbedCharsPerMonth,
        };
      }
      return { ok: true };
    },

    checkRoundtablePreflight({ embedChars = 0 } = {}) {
      rollCalendarIfNeeded();

      if (!activityLogPath) {
        return {
          ok: false,
          status: 429,
          errorCode: "BUDGET_CAPPED",
          error:
            "Live Roundtable runs require .local/activity.jsonl fail-closed logging (unset IDEAVAULT_ACTIVITY_LOG=off).",
          limit: "ACTIVITY_LOG_DISABLED",
        };
      }

      if (!verifyLogRegularFileSync()) {
        return {
          ok: false,
          status: 429,
          errorCode: "BUDGET_CAPPED",
          error: corruptReason,
          limit: "ACTIVITY_LOG_INVALID",
        };
      }

      const nowMs = nowFn();
      if (lastRunCompletedAtMs !== null) {
        const elapsed = nowMs - lastRunCompletedAtMs;
        if (elapsed < limits.cooldownMs) {
          const retryAfterMs = Math.max(1, limits.cooldownMs - elapsed);
          return {
            ok: false,
            status: 429,
            errorCode: "COOLDOWN_ACTIVE",
            error: `Roundtable cooldown active. Wait ${Math.ceil(retryAfterMs / 1000)}s before running again.`,
            cooldownRemainingMs: retryAfterMs,
            retryAfterMs,
            limit: "ROUNDTABLE_COOLDOWN_MS",
          };
        }
      }

      if (runsToday >= limits.maxRunsPerDay) {
        return {
          ok: false,
          status: 429,
          errorCode: "BUDGET_CAPPED",
          error: `Daily Roundtable run cap reached (${runsToday}/${limits.maxRunsPerDay}).`,
          limit: "ROUNDTABLE_MAX_RUNS_PER_DAY",
          measured: runsToday,
          cap: limits.maxRunsPerDay,
        };
      }

      if (runsThisMonth >= limits.maxRunsPerMonth) {
        return {
          ok: false,
          status: 429,
          errorCode: "BUDGET_CAPPED",
          error: `Monthly Roundtable run cap reached (${runsThisMonth}/${limits.maxRunsPerMonth}).`,
          limit: "ROUNDTABLE_MAX_RUNS_PER_MONTH",
          measured: runsThisMonth,
          cap: limits.maxRunsPerMonth,
        };
      }

      const perCallReserveMicros = Math.max(
        RESERVED_MICROS_PER_CALL,
        estimateLlmMicros(4000, 0, limits.modelId)
      );
      const reservedMicros = limits.maxCallsPerRun * perCallReserveMicros;
      const usdCapMicros = maxMonthlyMicrosCap();
      if (estUsdMicrosThisMonth + reservedMicros > usdCapMicros) {
        return {
          ok: false,
          status: 429,
          errorCode: "BUDGET_CAPPED",
          error: "Monthly estimated LLM USD budget headroom exhausted.",
          limit: "ROUNDTABLE_MAX_EST_USD_CENTS_PER_MONTH",
          measured: estUsdMicrosThisMonth,
          cap: usdCapMicros,
        };
      }

      const neededEmbed = Math.max(0, Number(embedChars || 0));
      if (neededEmbed > 0 && persistedEmbedChars + neededEmbed > limits.maxEmbedCharsPerMonth) {
        return {
          ok: false,
          status: 429,
          errorCode: "BUDGET_CAPPED",
          error: "Monthly Vertex AI embedding character cap reached.",
          limit: "ROUNDTABLE_MAX_EMBED_CHARS_PER_MONTH",
          measured: persistedEmbedChars,
          cap: limits.maxEmbedCharsPerMonth,
        };
      }

      return { ok: true };
    },

    async recordRunStart({ latencyMs = 0 } = {}) {
      rollCalendarIfNeeded();
      try {
        const event = await appendActivityEvent(
          {
            ts: new Date(nowFn()).toISOString(),
            actor: "web",
            op: "roundtable_run",
            ok: true,
            latency_ms: latencyMs,
            woke_from_sleep: false,
            embedding_calls: 0,
            embedding_chars: 0,
            llm_calls: 0,
            llm_est_usd_micros: 0,
            result_count: 0,
            error_code: null,
          },
          { failClosed: true, logPathOverride: activityLogPath }
        );
        this.recordLocalEvent(event);
        return event;
      } catch (err) {
        err.errorCode = "BUDGET_CAPPED";
        throw err;
      }
    },

    async recordLlmCall({
      promptChars = 0,
      rawOutputChars = 0,
      latencyMs = 0,
      ok = true,
      errorCode = null,
      modelId = limits.modelId || DEFAULT_ROUNDTABLE_MODEL,
    } = {}) {
      rollCalendarIfNeeded();
      const estMicros = estimateLlmMicros(promptChars, rawOutputChars, modelId);
      try {
        const event = await appendActivityEvent(
          {
            ts: new Date(nowFn()).toISOString(),
            actor: "web",
            op: "roundtable_llm",
            ok: Boolean(ok),
            latency_ms: latencyMs,
            woke_from_sleep: false,
            embedding_calls: 0,
            embedding_chars: 0,
            llm_calls: 1,
            llm_est_usd_micros: estMicros,
            result_count: ok ? 1 : 0,
            error_code: ok ? null : errorCode || "LLM_ERROR",
          },
          { failClosed: true, logPathOverride: activityLogPath }
        );
        this.recordLocalEvent(event);
        const capMicros = maxMonthlyMicrosCap();
        return {
          event,
          estMicros,
          capExceeded: estUsdMicrosThisMonth > capMicros,
          estUsdMicrosThisMonth,
          maxEstUsdMicrosCap: capMicros,
        };
      } catch (err) {
        err.errorCode = "BUDGET_CAPPED";
        throw err;
      }
    },

    markRunEnded() {
      lastRunCompletedAtMs = nowFn();
    },

    getSnapshot() {
      rollCalendarIfNeeded();
      const cooldownRemainingMs =
        lastRunCompletedAtMs === null
          ? 0
          : Math.max(0, limits.cooldownMs - (nowFn() - lastRunCompletedAtMs));
      return {
        monthKey: activeMonthKey,
        dayKey: activeDayKey,
        embedCharsUsed: persistedEmbedChars,
        embedCharsCap: limits.maxEmbedCharsPerMonth,
        runsToday,
        runsPerDayCap: limits.maxRunsPerDay,
        runsThisMonth,
        runsPerMonthCap: limits.maxRunsPerMonth,
        llmCallsThisMonth,
        llmEstUsdMicros: estUsdMicrosThisMonth,
        llmEstUsdCentsCap: limits.maxEstUsdCentsPerMonth,
        cooldownRemainingMs,
        latestOkTs,
        persistenceWarning: !activityLogPath
          ? "Activity logging disabled (IDEAVAULT_ACTIVITY_LOG=off); live Roundtable runs blocked."
          : corruptOrSymlinked
            ? corruptReason
            : null,
      };
    },
  };
}
