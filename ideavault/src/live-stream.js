import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { ALLOWED_ACTORS, ALLOWED_OPS, ensureSecureParentDir } from "./activity-log.js";

const INITIAL_BACKFILL_MAX_BYTES = 256 * 1024;
const INITIAL_BACKFILL_MAX_EVENTS = 200;
const RECENT_EVENT_CACHE_SIZE = 50;

function decodeSafeActivityLine(rawLine) {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;
  let obj;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object" || obj.v !== 1) return null;
  if (!ALLOWED_ACTORS.includes(obj.actor) || !ALLOWED_OPS.includes(obj.op)) return null;
  if (typeof obj.ts !== "string" || Number.isNaN(Date.parse(obj.ts))) return null;
  return obj;
}

/**
 * Watches `.local/` (or parent of custom `IDEAVAULT_ACTIVITY_LOG`), safely tails
 * byte-offset appends across processes, and distinguishes boot backfill from live events.
 */
export function createActivityTailer({
  activityLogPath,
  onEvent = () => {},
  pollIntervalMs = 1000,
} = {}) {
  const logPath = activityLogPath || null;
  const parentDir = logPath ? path.dirname(logPath) : null;
  const targetBase = logPath ? path.basename(logPath) : null;

  let status = logPath ? "idle" : "disabled";
  let closed = false;
  let ino = null;
  let offset = 0;
  let lineRemainder = "";
  let recentEvents = [];
  let latestOkTs = null;
  let watcher = null;
  let pollTimer = null;
  let fallbackEnabled = false;

  let readingPromise = null;
  let pendingRerunLive = false;

  function recordInMemoryEvent(ev) {
    recentEvents.push(ev);
    if (recentEvents.length > RECENT_EVENT_CACHE_SIZE) {
      recentEvents = recentEvents.slice(-RECENT_EVENT_CACHE_SIZE);
    }
    if (
      ev.op !== "sandbox_summary" &&
      ev.op !== "roundtable_run" &&
      (ev.ok || (ev.op === "swarm_run" && ev.connect_ms != null))
    ) {
      const tsMs = Date.parse(ev.ts);
      if (latestOkTs === null || tsMs > Date.parse(latestOkTs)) {
        latestOkTs = ev.ts;
      }
    }
  }

  async function readSlice({ isLive }) {
    if (!logPath || closed) return;

    let st;
    try {
      st = await fsp.lstat(logPath);
    } catch (err) {
      if (err?.code === "ENOENT") {
        ino = null;
        offset = 0;
        lineRemainder = "";
        return;
      }
      status = "error";
      return;
    }

    if (st.isSymbolicLink() || !st.isFile()) {
      status = "error";
      return;
    }

    // Reset offset on rotation/inode replacement or truncation
    const isInitial = ino === null;
    if (!isInitial && (st.ino !== ino || st.size < offset)) {
      offset = 0;
      lineRemainder = "";
    }
    ino = st.ino;

    if (isInitial && st.size > INITIAL_BACKFILL_MAX_BYTES) {
      offset = st.size - INITIAL_BACKFILL_MAX_BYTES;
    }
    const startedAtOffset = offset;

    if (st.size <= offset) {
      status = "watching";
      return;
    }

    let fh = null;
    let appended = "";
    try {
      const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
      fh = await fsp.open(logPath, flags);
      const openStat = await fh.stat();
      if (!openStat.isFile()) {
        status = "error";
        return;
      }

      const toRead = st.size - offset;
      const buf = Buffer.alloc(toRead);
      let totalRead = 0;
      while (totalRead < toRead) {
        const res = await fh.read(buf, totalRead, toRead - totalRead, offset + totalRead);
        if (res.bytesRead <= 0) break;
        totalRead += res.bytesRead;
      }
      offset += totalRead;
      appended = buf.slice(0, totalRead).toString("utf8");
    } catch (err) {
      if (err?.code !== "ENOENT") {
        status = "error";
      }
      return;
    } finally {
      if (fh) {
        await fh.close().catch(() => {});
      }
    }

    let combined = lineRemainder + appended;
    if (isInitial && startedAtOffset > 0) {
      const firstNl = combined.indexOf("\n");
      combined = firstNl === -1 ? "" : combined.slice(firstNl + 1);
    }

    const parts = combined.split(/\r?\n/);
    lineRemainder = parts.pop() || "";

    const parsedBatch = [];
    for (const rawLine of parts) {
      const ev = decodeSafeActivityLine(rawLine);
      if (ev) parsedBatch.push(ev);
    }

    const eventsToEmit = !isLive
      ? parsedBatch.slice(-INITIAL_BACKFILL_MAX_EVENTS)
      : parsedBatch;

    for (const ev of eventsToEmit) {
      recordInMemoryEvent(ev);
      await Promise.resolve(onEvent({ event: ev, isLive })).catch(() => {});
    }
    status = "watching";
  }

  function triggerRead(isLive = true) {
    if (!logPath || closed) return Promise.resolve();
    if (readingPromise) {
      if (isLive) pendingRerunLive = true;
      return readingPromise;
    }

    readingPromise = (async () => {
      try {
        await readSlice({ isLive });
        while (pendingRerunLive && !closed) {
          pendingRerunLive = false;
          await readSlice({ isLive: true });
        }
      } finally {
        readingPromise = null;
      }
    })();

    return readingPromise;
  }

  function updateFallbackTimer() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (!closed && fallbackEnabled && logPath && status !== "disabled") {
      pollTimer = setInterval(() => {
        triggerRead(true).catch(() => {});
      }, pollIntervalMs);
      pollTimer.unref?.();
    }
  }

  return {
    async start() {
      if (!logPath) {
        status = "disabled";
        return;
      }
      closed = false;
      await ensureSecureParentDir(parentDir);
      await triggerRead(false);

      if (!closed && !watcher) {
        try {
          watcher = fs.watch(parentDir, { persistent: false }, (_eventType, filename) => {
            if (!filename || filename === targetBase) {
              triggerRead(true).catch(() => {});
            }
          });
          watcher.on("error", () => {});
          if (status === "idle") status = "watching";
        } catch {
          status = "error";
        }
      }
      updateFallbackTimer();
    },

    setFallbackPolling(enabled) {
      fallbackEnabled = Boolean(enabled);
      updateFallbackTimer();
    },

    pollNow() {
      return triggerRead(true);
    },

    getState() {
      return {
        status,
        recentEvents: recentEvents.slice().reverse(),
        latestOkTs,
      };
    },

    async close() {
      closed = true;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // ignore
        }
        watcher = null;
      }
      if (readingPromise) {
        await readingPromise.catch(() => {});
      }
    },
  };
}

/**
 * Single multiplexed SSE stream manager capped at 4 concurrent clients
 * to preserve HTTP/1.1 control socket headroom for immediate STOP calls.
 */
export function createSseHub({
  maxClients = 4,
  keepaliveMs = 20000,
  onClientCountChange = () => {},
} = {}) {
  const clients = new Set();
  let keepaliveTimer = null;

  function ensureKeepaliveTimer() {
    if (clients.size > 0 && !keepaliveTimer) {
      keepaliveTimer = setInterval(() => {
        for (const client of clients) {
          try {
            client.res.write(": keepalive\n\n");
          } catch {
            // drop handled by close listener
          }
        }
      }, keepaliveMs);
      keepaliveTimer.unref?.();
    } else if (clients.size === 0 && keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
  }

  function formatSseFrame(eventName, payload) {
    return `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  }

  return {
    get clientCount() {
      return clients.size;
    },

    handleConnection(req, res, { initialSnapshot, replayFrames = [] } = {}) {
      if (clients.size >= maxClients) {
        res.status(429).json({
          error: `Maximum concurrent SSE streams reached (${maxClients}). Close another tab before reconnecting.`,
        });
        return;
      }

      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders?.();

      const client = { res };
      clients.add(client);
      ensureKeepaliveTimer();
      onClientCountChange(clients.size);

      res.write(formatSseFrame("standby_snapshot", initialSnapshot));

      for (const frame of replayFrames || []) {
        if (frame && typeof frame.event === "string" && frame.event) {
          res.write(formatSseFrame(frame.event, frame.data));
        }
      }

      const cleanup = () => {
        if (!clients.has(client)) return;
        clients.delete(client);
        ensureKeepaliveTimer();
        onClientCountChange(clients.size);
      };

      req.on("close", cleanup);
      res.on("close", cleanup);
    },

    broadcast(eventName, payload) {
      if (clients.size === 0) return;
      const frame = formatSseFrame(eventName, payload);
      for (const client of clients) {
        try {
          client.res.write(frame);
        } catch {
          // cleaned up on close
        }
      }
    },

    closeAll() {
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      const shutdownFrame = formatSseFrame("server_shutdown", { reason: "shutdown" });
      for (const client of clients) {
        try {
          client.res.write(shutdownFrame);
          client.res.end();
        } catch {
          // ignore already-closed sockets
        }
      }
      clients.clear();
      onClientCountChange(0);
    },
  };
}
