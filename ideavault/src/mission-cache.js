import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { ensureSecureParentDir } from "./activity-log.js";
import { REPO_ROOT } from "./config.js";

const MAX_CACHE_BYTES = 5 * 1024 * 1024;

function createEmptyCache() {
  return {
    version: 1,
    constellation: null,
    hasDemoRuns: false,
    lastRun: null,
  };
}

/**
 * Manages the single `0600` `.local/mission-cache.json` persistence file inside `localDir`.
 */
export function createMissionCache({ localDir = path.join(REPO_ROOT, ".local") } = {}) {
  const cachePath = path.join(localDir, "mission-cache.json");
  let writeQueue = Promise.resolve();
  let memoryState = null;

  async function readRawFromDisk() {
    let fh = null;
    try {
      const st = await fsp.lstat(cachePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Refusing symlink or non-regular cache file: ${cachePath}`);
      }
      if (st.size > MAX_CACHE_BYTES) {
        throw new Error("mission-cache.json exceeds 5 MB cap.");
      }
      const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
      fh = await fsp.open(cachePath, flags);
      const raw = await fh.readFile("utf8");
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || parsed.version !== 1) {
        return createEmptyCache();
      }
      return {
        version: 1,
        constellation:
          parsed.constellation && typeof parsed.constellation === "object"
            ? parsed.constellation
            : null,
        hasDemoRuns: Boolean(parsed.hasDemoRuns),
        lastRun:
          parsed.lastRun && typeof parsed.lastRun === "object" ? parsed.lastRun : null,
      };
    } catch (err) {
      if (err?.code === "ENOENT") {
        return createEmptyCache();
      }
      console.error("Mission cache read failed open:", err?.message || String(err));
      return createEmptyCache();
    } finally {
      if (fh) {
        await fh.close().catch(() => {});
      }
    }
  }

  async function ensureLoaded() {
    if (!memoryState) {
      memoryState = await readRawFromDisk();
    }
    return memoryState;
  }

  async function writeAtomically(nextState) {
    await ensureSecureParentDir(localDir);

    // Refuse writing if existing target was replaced with a symlink
    try {
      const existingStat = await fsp.lstat(cachePath);
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
        throw new Error(`Refusing symlink cache target: ${cachePath}`);
      }
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }

    const tmpPath = path.join(localDir, `mission-cache.${crypto.randomBytes(6).toString("hex")}.tmp`);
    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      (fs.constants.O_NOFOLLOW || 0);
    let fh = null;
    try {
      fh = await fsp.open(tmpPath, flags, 0o600);
      const openStat = await fh.stat();
      if ((openStat.mode & 0o777) !== 0o600) {
        await fh.chmod(0o600);
      }
      await fh.writeFile(JSON.stringify(nextState, null, 2), "utf8");
      await fh.close();
      fh = null;

      try {
        const recheckStat = await fsp.lstat(cachePath);
        if (recheckStat.isSymbolicLink()) {
          throw new Error(`Refusing symlink cache target: ${cachePath}`);
        }
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }

      await fsp.rename(tmpPath, cachePath);
      memoryState = nextState;
      return nextState;
    } catch (err) {
      if (fh) {
        await fh.close().catch(() => {});
      }
      await fsp.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  function enqueueMutation(mutatorFn) {
    const task = writeQueue.then(async () => {
      const current = await ensureLoaded();
      const cloned = structuredClone(current);
      const { nextState, result } = await mutatorFn(cloned);
      if (nextState) {
        await writeAtomically(nextState);
      }
      return result;
    });
    writeQueue = task.catch(() => {});
    return task;
  }

  return {
    cachePath,

    async getSnapshot() {
      const state = await ensureLoaded();
      return structuredClone(state);
    },

    async getConstellation() {
      const state = await ensureLoaded();
      return state.constellation ? structuredClone(state.constellation) : null;
    },

    async saveConstellation(constellation) {
      return enqueueMutation((state) => {
        state.constellation = structuredClone(constellation);
        return { nextState: state, result: structuredClone(state.constellation) };
      });
    },

    async patchNodeStatus(ideaId, status) {
      return enqueueMutation((state) => {
        if (!state.constellation || !Array.isArray(state.constellation.nodes)) {
          return { nextState: null, result: null };
        }
        const target = state.constellation.nodes.find((n) => n.id === ideaId);
        if (!target) {
          return { nextState: null, result: null };
        }
        target.status = status;
        state.constellation.updatedAt = new Date().toISOString();
        return { nextState: state, result: structuredClone(state.constellation) };
      });
    },

    async syncNodeStatusesFromIdeas(ideas) {
      if (!Array.isArray(ideas) || ideas.length === 0) return null;
      return enqueueMutation((state) => {
        if (!state.constellation || !Array.isArray(state.constellation.nodes)) {
          return { nextState: null, result: null };
        }
        const byId = new Map(ideas.map((item) => [item.id, item]));
        let changed = false;
        for (const node of state.constellation.nodes) {
          const fresh = byId.get(node.id);
          if (fresh && fresh.status !== node.status) {
            node.status = fresh.status;
            changed = true;
          }
        }
        if (!changed) {
          return { nextState: null, result: null };
        }
        state.constellation.updatedAt = new Date().toISOString();
        return { nextState: state, result: structuredClone(state.constellation) };
      });
    },

    async getHasDemoRuns() {
      const state = await ensureLoaded();
      return Boolean(state.hasDemoRuns);
    },

    async setHasDemoRuns(flag) {
      return enqueueMutation((state) => {
        const nextFlag = Boolean(flag);
        if (state.hasDemoRuns === nextFlag) {
          return { nextState: null, result: nextFlag };
        }
        state.hasDemoRuns = nextFlag;
        return { nextState: state, result: nextFlag };
      });
    },

    async getLastRun() {
      const state = await ensureLoaded();
      return state.lastRun ? structuredClone(state.lastRun) : null;
    },

    async saveLastRun(snapshot) {
      return enqueueMutation((state) => {
        state.lastRun = snapshot ? structuredClone(snapshot) : null;
        return { nextState: state, result: state.lastRun ? structuredClone(state.lastRun) : null };
      });
    },
  };
}
