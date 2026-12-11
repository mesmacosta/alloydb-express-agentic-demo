import {
  createIdea,
  fetchIdeas,
  fetchRelated,
  fetchStandby,
  promoteRoundtable,
  resetRoundtable,
  seedDemoIdeas,
  startRoundtable,
  stopRoundtable,
  syncConstellation,
  updateIdeaStatus,
} from "./js/api.js";
import { renderConstellation } from "./js/constellation.js";
import { createDemoDriver } from "./js/demo-driver.js";
import { createHubController } from "./js/hub.js";
import { createIdeaCardController } from "./js/idea-card.js";
import {
  renderDbStatus,
  renderHybridFeed,
  renderIdeasList,
  renderRelatedMatches,
  setErrorBanner,
  setToast,
} from "./js/render.js";

const BACKOFF_SCHEDULE_MS = [1000, 2000, 5000, 10000];
const DEFAULT_RADAR_PROMPT = "Start typing an idea or search phrase to query AlloyDB vectors...";

const FALLBACK_STARTERS = Object.freeze([
  {
    key: "overlap-critic",
    label: "AI Agent Deduplicator",
    title: "AI Agent Idea Deduplicator on AlloyDB",
    notes:
      "Check incoming agent feature ideas against past sparks in AlloyDB Express using pgvector cosine search and Gemini SQL critique before saving to the vault.",
    tags: ["agents", "alloydb", "pgvector"],
  },
  {
    key: "pr-sandbox",
    label: "PR DB Branching",
    title: "Zero-Cost PR Database Branching for Agents",
    notes:
      "Provision an auto-pausing AlloyDB Express database per pull request so autonomous coding agents run real schema migrations and vector queries in CI.",
    tags: ["agents", "postgres", "ci"],
  },
  {
    key: "cost-guard",
    label: "SQL Cost Guardrail",
    title: "Real-Time SQL Query Cost Guardrail",
    notes:
      "Inspect BigQuery and PostgreSQL query plans before execution and halt runaway scans that exceed a per-session dollar budget.",
    tags: ["finops", "sql", "guardrails"],
  },
  {
    key: "bloat-trap",
    label: "Blockchain SQL (Trap)",
    title: "Full Blockchain Consensus Engine Inside AlloyDB Triggers",
    notes:
      "Replace PostgreSQL ACID transactions with a proof-of-work blockchain ledger written in PL/pgSQL triggers across 40 microservices for storing simple TODO notes.",
    tags: ["blockchain", "triggers", "overkill"],
  },
]);

const initialParams = new URLSearchParams(window.location.search);

const els = {
  tabBtnRoundtable: document.getElementById("tabBtnRoundtable"),
  tabBtnVault: document.getElementById("tabBtnVault"),
  vaultCountBadge: document.getElementById("vaultCountBadge"),
  tabRoundtable: document.getElementById("tabRoundtable"),
  tabVault: document.getElementById("tabVault"),

  dbDot: document.getElementById("dbDot"),
  dbStatusText: document.getElementById("dbStatusText"),
  estSpendPill: document.getElementById("estSpendPill"),
  stopRoundtableBtn: document.getElementById("stopRoundtableBtn"),
  resetDemoBtn: document.getElementById("resetDemoBtn"),
  maskToggleBtn: document.getElementById("maskToggleBtn"),

  budgetRunsText: document.getElementById("budgetRunsText"),
  budgetRunsProgress: document.getElementById("budgetRunsProgress"),
  budgetCharsText: document.getElementById("budgetCharsText"),
  budgetCharsProgress: document.getElementById("budgetCharsProgress"),
  budgetUsdText: document.getElementById("budgetUsdText"),
  budgetUsdProgress: document.getElementById("budgetUsdProgress"),

  errorBanner: document.getElementById("errorBanner"),
  toast: document.getElementById("toast"),

  emptyVaultCta: document.getElementById("emptyVaultCta"),
  seedVaultCtaBtn: document.getElementById("seedVaultCtaBtn"),

  starterChipsContainer: document.getElementById("starterChips"),
  customIdeaBar: document.getElementById("customIdeaBar"),
  customTitleInput: document.getElementById("customTitleInput"),
  customNotesInput: document.getElementById("customNotesInput"),
  runRoundtableBtn: document.getElementById("runRoundtableBtn"),
  replayDemoBtn: document.getElementById("replayDemoBtn"),

  hubSvgContainer: document.getElementById("hubSvgContainer"),
  sqlTraceLedger: document.getElementById("sqlTraceLedger"),
  mcpDockStatus: document.getElementById("mcpDockStatus"),
  ideaCardContainer: document.getElementById("ideaCardContainer"),

  constellationMetaBadge: document.getElementById("constellationMetaBadge"),
  constellationGuidance: document.getElementById("constellationGuidance"),
  constellationSvgContainer: document.getElementById("constellationSvgContainer"),
  constellationInspector: document.getElementById("constellationInspector"),
  seedDemoBtn: document.getElementById("seedDemoBtn"),
  seedDemoVaultBtn: document.getElementById("seedDemoVaultBtn"),
  syncVaultBtn: document.getElementById("syncVaultBtn"),
  feedFilterButtons: Array.from(document.querySelectorAll(".feed-filter-btn")),
  hybridFeedList: document.getElementById("hybridFeedList"),

  ideaForm: document.getElementById("ideaForm"),
  titleInput: document.getElementById("title"),
  notesInput: document.getElementById("notes"),
  tagsInput: document.getElementById("tags"),
  saveBtn: document.getElementById("saveBtn"),
  radarGateBtn: document.getElementById("radarGateBtn"),
  searchInput: document.getElementById("searchInput"),
  relatedContainer: document.getElementById("relatedContainer"),
  vaultFilterButtons: Array.from(document.querySelectorAll(".vault-filter-btn")),
  wakeVaultBtn: document.getElementById("wakeVaultBtn"),
  ideasList: document.getElementById("ideasList"),
};

const state = {
  activeTab: "roundtable",
  uiMode: "live",
  standbyMeta: null,
  idleLastOkMs: null,
  starters: [...FALLBACK_STARTERS],
  selectedStarterKey: "overlap-critic",
  hasHydratedLastRun: false,
  liveRun: null,
  replayRun: null,
  selectedStep: null,
  isPromoting: false,
  constellation: null,
  pulsingIds: new Set(),
  selectedNodeId: null,
  feedItems: [],
  feedFilter: "all",
  vaultLoaded: false,
  allIdeas: [],
  activeStatusFilter: "",
  lastRelatedMatches: [],
  maskEnabled: initialParams.get("mask") === "1",
  radarArmed: false,
  sseBackoffIdx: 0,
  eventSource: null,
  reconnectTimer: null,
  stoppedByShutdown: false,
};

let toastTimer = null;
let turn1WarmupTimer = null;
let turn1WarmupActive = false;
let debounceTimer = null;
let searchController = null;

function showToast(message) {
  clearTimeout(toastTimer);
  setToast(els.toast, message);
  if (message) {
    toastTimer = setTimeout(() => setToast(els.toast, ""), 5000);
  }
}

function getIdleRemainingS() {
  if (!state.idleLastOkMs) return null;
  const elapsedS = (Date.now() - state.idleLastOkMs) / 1000;
  if (elapsedS < 0 || elapsedS >= 900) return null;
  return Math.max(0, 900 - Math.floor(elapsedS));
}

function getActiveStarterObject() {
  if (state.selectedStarterKey === "custom") {
    const rawTitle = els.customTitleInput.value.trim();
    const rawNotes = els.customNotesInput.value.trim();
    if (!rawTitle && !rawNotes) {
      return {
        key: "custom",
        label: "Custom Idea",
        title: "Enter a custom idea title above",
        notes: "Add a short title (and optional notes) above, then click Run Roundtable.",
        tags: [],
        isEmptyCustom: true,
      };
    }
    if (rawTitle && !rawNotes) {
      return {
        key: "custom",
        label: "Custom Idea",
        title: rawTitle,
        notes: `Evaluate the architecture, technical trade-offs, and a focused MVP scope for: ${rawTitle}.`,
        tags: ["custom"],
        isEmptyCustom: rawTitle.length < 3,
      };
    }
    return {
      key: "custom",
      label: "Custom Idea",
      title: rawTitle || "Custom Idea Pitch",
      notes: rawNotes,
      tags: ["custom"],
      isEmptyCustom: rawTitle.length < 3,
    };
  }
  return state.starters.find((s) => s.key === state.selectedStarterKey) || state.starters[0];
}

function getDisplayedRun() {
  if (state.uiMode === "replay" && state.replayRun) {
    return state.replayRun;
  }
  if (state.liveRun) {
    return state.liveRun;
  }
  return {
    runId: null,
    isReplay: false,
    step: "IDLE",
    status: "idle",
    starter: getActiveStarterObject(),
    beforeCard: null,
    currentCard: null,
    overlaps: [],
    turns: [],
    verdict: null,
    promotedIdeaId: null,
    llmCalls: 0,
    estUsdMicros: 0,
    coldWakeMs: null,
    errorCode: null,
  };
}

function applyMaskButtonUi() {
  els.maskToggleBtn.classList.toggle("active", state.maskEnabled);
  els.maskToggleBtn.setAttribute("aria-pressed", String(state.maskEnabled));
  els.maskToggleBtn.textContent = state.maskEnabled
    ? "Screenshot Mask: ON"
    : "Screenshot Mask: OFF";
}

function updateTopbarAndBudget() {
  const meta = state.standbyMeta;
  const displayed = getDisplayedRun();
  const isLiveRunning = state.uiMode === "live" && state.liveRun?.status === "running";

  els.runRoundtableBtn.disabled = isLiveRunning;
  els.stopRoundtableBtn.disabled = !isLiveRunning;
  els.stopRoundtableBtn.classList.toggle("hidden", !isLiveRunning);
  els.resetDemoBtn.disabled = isLiveRunning;

  els.replayDemoBtn.classList.toggle("active", state.uiMode === "replay");
  els.replayDemoBtn.setAttribute("aria-pressed", String(state.uiMode === "replay"));
  els.replayDemoBtn.textContent =
    state.uiMode === "replay" ? "■ Stop Replay" : "↻ Replay Demo (Loop)";

  if (state.uiMode === "replay") {
    renderDbStatus(els.dbDot, els.dbStatusText, { status: "replay" });
  } else if (isLiveRunning) {
    if (displayed.step === "WAKING_DB") {
      renderDbStatus(els.dbDot, els.dbStatusText, { status: "waking" });
    } else if (displayed.step === "PROPOSE" && turn1WarmupActive) {
      renderDbStatus(els.dbDot, els.dbStatusText, {
        status: "running",
        label: "Warming in-DB Gemini model (~20s first call)...",
      });
    } else {
      renderDbStatus(els.dbDot, els.dbStatusText, {
        status: "running",
        label: `Roundtable · ${displayed.step}`,
      });
    }
  } else if (displayed.status === "failed" && displayed.errorCode === "DB_OFFLINE") {
    renderDbStatus(els.dbDot, els.dbStatusText, { status: "offline" });
  } else {
    renderDbStatus(els.dbDot, els.dbStatusText, { status: "standby" });
  }

  const runsUsed = meta?.budget?.runsToday ?? 0;
  const runsCap = meta?.budget?.runsPerDayCap ?? 20;
  const embedUsed = meta?.budget?.embedCharsUsed ?? 0;
  const embedCap = meta?.budget?.embedCharsCap ?? 100000;
  const llmMicros = meta?.budget?.llmEstUsdMicros ?? 0;
  const llmCapCents = meta?.limits?.maxEstUsdCentsPerMonth ?? 100;
  const estTotalUsd =
    Number(llmMicros) / 1_000_000 + (Number(embedUsed) / 1000) * 0.000025;

  els.estSpendPill.textContent = `Est. Spend: $${estTotalUsd.toFixed(2)} · ${runsUsed}/${runsCap}`;
  els.budgetRunsText.textContent = `Daily Runs: ${runsUsed} / ${runsCap}`;
  els.budgetRunsProgress.max = runsCap;
  els.budgetRunsProgress.value = Math.min(runsUsed, runsCap);

  els.budgetCharsText.textContent = `Embed Chars (MTD): ${embedUsed.toLocaleString()} / ${Math.round(embedCap / 1000)}k`;
  els.budgetCharsProgress.max = embedCap;
  els.budgetCharsProgress.value = Math.min(embedUsed, embedCap);

  const llmUsd = Number(llmMicros) / 1_000_000;
  const llmCapUsd = llmCapCents / 100;
  els.budgetUsdText.textContent = `Est. LLM (MTD): $${llmUsd.toFixed(2)} / $${llmCapUsd.toFixed(2)}`;
  els.budgetUsdProgress.max = llmCapCents;
  els.budgetUsdProgress.value = Math.min(Math.round(llmUsd * 100), llmCapCents);

  // Show conditional empty-Vault seed CTA only when Vault count is known zero
  const knownCount = state.vaultLoaded
    ? state.allIdeas.length
    : state.constellation?.totalCount ?? null;
  const showEmptyCta = knownCount === 0;
  els.emptyVaultCta.classList.toggle("hidden", !showEmptyCta);
}

const hubController = createHubController({
  svgContainer: els.hubSvgContainer,
  ledgerContainer: els.sqlTraceLedger,
});

const ideaCardController = createIdeaCardController({
  container: els.ideaCardContainer,
  onPromote: handlePromoteRun,
  onReplayFallback: startReplayMode,
  onViewVault: () => {
    setActiveTab("vault");
    if (!state.vaultLoaded) {
      loadVaultFromDb();
    }
  },
});

function renderRoundtable() {
  const run = getDisplayedRun();
  hubController.render({
    step: run.step,
    status: run.status,
    coldWakeMs: run.coldWakeMs,
    idleRemainingS: getIdleRemainingS(),
    isReplay: Boolean(run.isReplay),
    verdict: run.verdict || null,
    overlaps: run.overlaps || [],
    runId: run.runId || null,
  });
  ideaCardController.render(run, {
    maskEnabled: state.maskEnabled,
    selectedStep: state.selectedStep,
    onSelectStep: (stepKey) => {
      state.selectedStep = stepKey;
      renderRoundtable();
    },
    isPromoting: state.isPromoting,
  });
  updateTopbarAndBudget();
}

function updateTurn1WarmupWatch(run) {
  if (run?.status === "running" && run?.step === "PROPOSE") {
    if (!turn1WarmupTimer && !turn1WarmupActive) {
      turn1WarmupTimer = setTimeout(() => {
        turn1WarmupActive = true;
        updateTopbarAndBudget();
      }, 3000);
    }
  } else {
    clearTimeout(turn1WarmupTimer);
    turn1WarmupTimer = null;
    turn1WarmupActive = false;
  }
}

const demoDriver = createDemoDriver({
  onUpdate(payload) {
    if (state.uiMode !== "replay") return;
    if (payload.step === "WAKING_DB") {
      state.selectedStep = null;
      hubController.resetLedger();
      renderMcpDockStatus();
    }
    state.replayRun = payload;
    if (payload.latestPulse) {
      hubController.triggerPulse(payload.latestPulse);
    }
    renderRoundtable();
  },
  onMcpPulse(pulse) {
    if (state.uiMode !== "replay") return;
    hubController.triggerPulse(pulse);
    if (els.mcpDockStatus) {
      const pct = pulse.similarityPct != null ? `${pulse.similarityPct}% match · ` : "";
      els.mcpDockStatus.textContent = `Antigravity IDE MCP (stdio): Replay search_related · ${pct}${pulse.latencyMs}ms`;
      els.mcpDockStatus.classList.add("active");
    }
  },
  onStateChange(active) {
    if (!active && state.uiMode === "replay") {
      state.uiMode = "live";
      state.replayRun = null;
      renderMcpDockStatus();
      renderRoundtable();
    }
  },
});

function startReplayMode() {
  setErrorBanner(els.errorBanner, "");
  state.selectedStep = null;
  state.uiMode = "replay";
  hubController.resetLedger();
  const startScenario = state.selectedStarterKey === "bloat-trap" ? "lose" : "win";
  demoDriver.start({ loop: true, startScenario });
  renderRoundtable();
}

function stopReplayMode() {
  demoDriver.stop();
  state.uiMode = "live";
  state.replayRun = null;
  state.selectedStep = null;
  hubController.resetLedger();
  renderMcpDockStatus();
  renderRoundtable();
}

function renderStarterChips() {
  const buttons = Array.from(els.starterChipsContainer.querySelectorAll(".starter-chip"));
  for (const btn of buttons) {
    const key = btn.dataset.starter;
    const starter = state.starters.find((s) => s.key === key);
    if (starter) {
      btn.textContent = starter.label;
    }
    btn.classList.toggle("active", key === state.selectedStarterKey);
  }
  els.customIdeaBar.classList.toggle("hidden", state.selectedStarterKey !== "custom");
}

function updateVaultBadge() {
  const count = state.vaultLoaded
    ? state.allIdeas.length
    : state.constellation?.totalCount ?? 0;
  els.vaultCountBadge.textContent = count > 0 ? `(${count})` : "";
}

function renderMap() {
  renderConstellation(
    els.constellationSvgContainer,
    els.constellationInspector,
    els.constellationMetaBadge,
    els.constellationGuidance,
    state.constellation,
    {
      maskEnabled: state.maskEnabled,
      pulsingIds: state.pulsingIds,
      selectedId: state.selectedNodeId,
      onSelect: (id) => {
        state.selectedNodeId = id;
      },
    }
  );
  updateVaultBadge();
}

function formatMcpEventSummary(ev) {
  if (!ev) {
    return "Antigravity IDE MCP (stdio): Listening for save_idea / search_similar_ideas / triage_idea via .local/activity.jsonl";
  }
  const msText = ev.latency_ms >= 1000 ? `${(ev.latency_ms / 1000).toFixed(2)}s` : `${Math.round(ev.latency_ms || 0)}ms`;
  const pct = ev.top_similarity != null ? `${Math.round(Number(ev.top_similarity) * 100)}% match · ` : "";
  return `Antigravity IDE MCP (stdio): Last call ${ev.op} · ${pct}${msText}`;
}

function renderMcpDockStatus() {
  if (!els.mcpDockStatus) return;
  const lastMcp = (state.feedItems || []).find((item) => item?.event?.actor === "mcp-agent")?.event || null;
  els.mcpDockStatus.textContent = formatMcpEventSummary(lastMcp);
  els.mcpDockStatus.classList.toggle("active", Boolean(lastMcp));
}

function renderFeed() {
  renderHybridFeed(els.hybridFeedList, state.feedItems, { filter: state.feedFilter });
  renderMcpDockStatus();
}

function renderVault() {
  const filteredIdeas = state.activeStatusFilter
    ? state.allIdeas.filter((i) => i.status === state.activeStatusFilter)
    : state.allIdeas;

  renderIdeasList(els.ideasList, filteredIdeas, handleStatusChange, {
    maskEnabled: state.maskEnabled,
    standby: !state.vaultLoaded,
    onWakeClick: loadVaultFromDb,
  });

  if (state.lastRelatedMatches.length > 0) {
    renderRelatedMatches(
      els.relatedContainer,
      state.lastRelatedMatches,
      "No past sparks stored yet.",
      { maskEnabled: state.maskEnabled }
    );
  }
  updateVaultBadge();
}

function syncSelectedStarterFromRun(run) {
  const starterKey = run?.starter?.key;
  if (!starterKey) return;
  if (starterKey === "custom" && run?.starter?.title && els.customTitleInput.value.trim() === "") {
    els.customTitleInput.value = run.starter.title;
    if (els.customNotesInput.value.trim() === "") {
      els.customNotesInput.value = run.starter.notes || "";
    }
  }
  if (starterKey === "custom" || state.starters.some((s) => s.key === starterKey)) {
    state.selectedStarterKey = starterKey;
    renderStarterChips();
  }
}

function applyStandbySnapshot(snap) {
  state.standbyMeta = snap;
  state.idleLastOkMs = snap.idle?.lastOkTs ? Date.parse(snap.idle.lastOkTs) : null;
  if (Array.isArray(snap.starters) && snap.starters.length > 0) {
    state.starters = snap.starters;
    renderStarterChips();
  }
  state.constellation = snap.constellation;
  state.feedItems = snap.recentActivity || [];

  if (snap.activeRun) {
    state.liveRun = snap.activeRun;
    syncSelectedStarterFromRun(snap.activeRun);
    state.hasHydratedLastRun = true;
    updateTurn1WarmupWatch(snap.activeRun);
  } else if (snap.lastRun && !state.liveRun && !state.hasHydratedLastRun) {
    state.liveRun = snap.lastRun;
    syncSelectedStarterFromRun(snap.lastRun);
    state.hasHydratedLastRun = true;
  }

  renderRoundtable();
  renderMap();
  renderFeed();
  renderVault();
}

function handleLiveRoundtableUpdate(payload) {
  if (!payload) return;
  if (state.uiMode === "replay") {
    demoDriver.stop();
    state.uiMode = "live";
    state.replayRun = null;
  }
  if (payload.step === "WAKING_DB" && state.liveRun?.runId !== payload.runId) {
    state.selectedStep = null;
    hubController.resetLedger();
  }
  state.liveRun = payload;
  updateTurn1WarmupWatch(payload);
  if (payload.latestPulse) {
    hubController.triggerPulse(payload.latestPulse);
  }
  renderRoundtable();
}

function connectEventStream() {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
  const es = new EventSource("/api/stream");
  state.eventSource = es;

  es.addEventListener("standby_snapshot", (e) => {
    state.sseBackoffIdx = 0;
    try {
      applyStandbySnapshot(JSON.parse(e.data));
    } catch {
      // ignore parse failure
    }
  });

  es.addEventListener("roundtable_update", (e) => {
    try {
      handleLiveRoundtableUpdate(JSON.parse(e.data));
    } catch {
      // ignore
    }
  });

  es.addEventListener("activity", (e) => {
    try {
      const item = JSON.parse(e.data);
      state.feedItems = [item, ...state.feedItems].slice(0, 50);
      const ev = item.event;
      if (ev?.ts && ev.op !== "sandbox_summary" && ev.op !== "roundtable_run" && ev.ok) {
        state.idleLastOkMs = Date.parse(ev.ts);
      }
      if (state.standbyMeta?.budget && ev?.embedding_chars > 0 && ev.op !== "sandbox_summary") {
        state.standbyMeta.budget.embedCharsUsed += ev.embedding_chars;
      }
      if (state.standbyMeta?.budget && ev?.op === "roundtable_run") {
        state.standbyMeta.budget.runsToday += 1;
      }
      if (state.standbyMeta?.budget && ev?.llm_est_usd_micros > 0) {
        state.standbyMeta.budget.llmEstUsdMicros =
          (state.standbyMeta.budget.llmEstUsdMicros || 0) + ev.llm_est_usd_micros;
      }
      if (ev?.actor === "mcp-agent" && state.uiMode === "live") {
        const pct = ev.top_similarity != null ? Math.round(Number(ev.top_similarity) * 100) : null;
        let bubbleLabel = `MCP ${ev.op}`;
        if (ev.op === "search_related" || ev.op === "search_related_by_id") {
          bubbleLabel = pct != null ? `MCP search · ${pct}%` : "MCP search";
        } else if (ev.op === "create_idea") {
          bubbleLabel = "MCP save_idea!";
        } else if (ev.op === "update_status" || ev.op === "list_ideas") {
          bubbleLabel = "MCP triage!";
        }
        hubController.triggerPulse({
          source: "mcp-agent",
          direction: "to_hub",
          opLabel: `MCP ${ev.op}`,
          bubbleLabel,
          latencyMs: ev.latency_ms,
          similarityPct: pct,
        });
      }
      renderRoundtable();
      renderFeed();
    } catch {
      // ignore
    }
  });

  es.addEventListener("constellation_update", (e) => {
    try {
      const data = JSON.parse(e.data);
      if (data.constellation) {
        state.constellation = data.constellation;
        renderMap();
        updateTopbarAndBudget();
      }
    } catch {
      // ignore
    }
  });

  es.addEventListener("vault_sync", (e) => {
    try {
      const data = JSON.parse(e.data);
      state.allIdeas = data.ideas || [];
      state.vaultLoaded = true;
      renderVault();
      updateTopbarAndBudget();
    } catch {
      // ignore
    }
  });

  es.addEventListener("server_shutdown", () => {
    state.stoppedByShutdown = true;
    es.close();
    renderDbStatus(els.dbDot, els.dbStatusText, { status: "disconnected" });
  });

  es.onerror = () => {
    es.close();
    state.eventSource = null;
    if (state.uiMode !== "replay") {
      renderDbStatus(els.dbDot, els.dbStatusText, { status: "disconnected" });
    }
    if (state.stoppedByShutdown) return;
    const delay = BACKOFF_SCHEDULE_MS[Math.min(state.sseBackoffIdx, BACKOFF_SCHEDULE_MS.length - 1)];
    state.sseBackoffIdx += 1;
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = setTimeout(connectEventStream, delay);
  };
}

function setActiveTab(tab) {
  state.activeTab = tab;
  const isRoundtable = tab === "roundtable";
  els.tabRoundtable.classList.toggle("hidden", !isRoundtable);
  els.tabVault.classList.toggle("hidden", isRoundtable);
  els.tabBtnRoundtable.classList.toggle("active", isRoundtable);
  els.tabBtnRoundtable.setAttribute("aria-selected", String(isRoundtable));
  els.tabBtnVault.classList.toggle("active", !isRoundtable);
  els.tabBtnVault.setAttribute("aria-selected", String(!isRoundtable));
}

async function handlePromoteRun(runId, variant = "after") {
  setErrorBanner(els.errorBanner, "");
  state.isPromoting = true;
  renderRoundtable();
  try {
    const res = await promoteRoundtable(runId, { variant });
    if (state.liveRun && state.liveRun.runId === runId) {
      state.liveRun.promotedIdeaId = res.idea?.id || res.ideaId || "promoted";
    }
    showToast(
      variant === "architect"
        ? "Promoted Architect draft to AlloyDB Vault."
        : "Promoted evolved idea to AlloyDB Vault."
    );
  } catch (err) {
    if (err.status === 409 && err.payload?.ideaId && state.liveRun?.runId === runId) {
      state.liveRun.promotedIdeaId = err.payload.ideaId;
      showToast("Idea was already promoted to Vault.");
    } else {
      setErrorBanner(els.errorBanner, err.message);
    }
  } finally {
    state.isPromoting = false;
    renderRoundtable();
  }
}

async function handleStatusChange(id, status, actionsEl) {
  if (actionsEl) {
    for (const btn of actionsEl.querySelectorAll("button")) btn.disabled = true;
  }
  try {
    const res = await updateIdeaStatus(id, status);
    const updated = res.idea;
    state.allIdeas = state.allIdeas.map((item) => (item.id === id ? { ...item, ...updated } : item));
    setErrorBanner(els.errorBanner, "");
    renderVault();
  } catch (err) {
    setErrorBanner(els.errorBanner, err.message);
    if (actionsEl) {
      for (const btn of actionsEl.querySelectorAll("button")) btn.disabled = false;
    }
  }
}

async function loadVaultFromDb() {
  try {
    const data = await fetchIdeas("");
    state.allIdeas = data.ideas || [];
    state.vaultLoaded = true;
    setErrorBanner(els.errorBanner, "");
    renderVault();
    updateTopbarAndBudget();
    renderDbStatus(els.dbDot, els.dbStatusText, { status: "warm", latencyMs: 12 });
  } catch (err) {
    setErrorBanner(els.errorBanner, err.message);
  }
}

async function handleSeedDemo() {
  setErrorBanner(els.errorBanner, "");
  els.seedDemoBtn.disabled = true;
  if (els.seedDemoVaultBtn) els.seedDemoVaultBtn.disabled = true;
  if (els.seedVaultCtaBtn) els.seedVaultCtaBtn.disabled = true;
  try {
    const res = await seedDemoIdeas();
    state.allIdeas = res.ideas || [];
    state.vaultLoaded = true;
    state.constellation = res.constellation;
    renderMap();
    renderVault();
    updateTopbarAndBudget();
    renderDbStatus(els.dbDot, els.dbStatusText, { status: "warm", latencyMs: 18 });
    showToast(
      res.seededCount > 0
        ? `Seeded ${res.seededCount} demo sparks with AlloyDB SQL embeddings.`
        : "Demo sparks already stored; synced Semantic Memory Map."
    );
  } catch (err) {
    setErrorBanner(els.errorBanner, err.message);
  } finally {
    els.seedDemoBtn.disabled = false;
    if (els.seedDemoVaultBtn) els.seedDemoVaultBtn.disabled = false;
    if (els.seedVaultCtaBtn) els.seedVaultCtaBtn.disabled = false;
  }
}

async function searchRelated(queryText) {
  if (!state.radarArmed) return;
  if (searchController) {
    searchController.abort();
    searchController = null;
  }
  if (!queryText || queryText.trim().length < 4) {
    state.lastRelatedMatches = [];
    renderRelatedMatches(els.relatedContainer, [], DEFAULT_RADAR_PROMPT);
    return;
  }

  const controller = new AbortController();
  searchController = controller;
  renderRelatedMatches(els.relatedContainer, [], "Searching AlloyDB vectors...");

  try {
    const data = await fetchRelated(queryText, { signal: controller.signal });
    if (controller.signal.aborted) return;
    state.lastRelatedMatches = data.matches || [];
    renderRelatedMatches(els.relatedContainer, state.lastRelatedMatches, "No past sparks stored yet.", {
      maskEnabled: state.maskEnabled,
    });
    setErrorBanner(els.errorBanner, "");
  } catch (err) {
    if (err?.name === "AbortError") return;
    setErrorBanner(els.errorBanner, err.message);
  } finally {
    if (searchController === controller) searchController = null;
  }
}

// --- Event Bindings ---

els.tabBtnRoundtable.addEventListener("click", () => setActiveTab("roundtable"));
els.tabBtnVault.addEventListener("click", () => setActiveTab("vault"));

els.maskToggleBtn.addEventListener("click", () => {
  state.maskEnabled = !state.maskEnabled;
  applyMaskButtonUi();
  renderRoundtable();
  renderMap();
  renderVault();
});

els.starterChipsContainer.addEventListener("click", (e) => {
  const btn = e.target.closest(".starter-chip");
  if (!btn) return;
  const key = btn.dataset.starter;
  if (!key) return;
  state.selectedStarterKey = key;
  renderStarterChips();
  setErrorBanner(els.errorBanner, "");
  if (state.uiMode === "replay") {
    startReplayMode();
    return;
  }
  if (state.uiMode === "live" && (!state.liveRun || state.liveRun.status !== "running")) {
    if (state.liveRun && (key === "custom" || state.liveRun.starter?.key !== key)) {
      state.liveRun = null;
      state.selectedStep = null;
      hubController.resetLedger();
    }
    renderRoundtable();
  }
});

for (const customEl of [els.customTitleInput, els.customNotesInput]) {
  customEl.addEventListener("input", () => {
    setErrorBanner(els.errorBanner, "");
    if (state.selectedStarterKey !== "custom" || state.uiMode !== "live") return;
    if (state.liveRun?.status === "running") return;
    if (state.liveRun) {
      state.liveRun = null;
      state.selectedStep = null;
      hubController.resetLedger();
    }
    renderRoundtable();
  });
}

els.runRoundtableBtn.addEventListener("click", async () => {
  setErrorBanner(els.errorBanner, "");
  if (state.selectedStarterKey === "custom" && els.customTitleInput.value.trim().length < 3) {
    setErrorBanner(
      els.errorBanner,
      "Enter a custom idea title (at least 3 characters) before running the Roundtable."
    );
    return;
  }
  state.selectedStep = null;
  if (state.uiMode === "replay") {
    stopReplayMode();
  }
  const starter = getActiveStarterObject();
  try {
    await startRoundtable({
      starterKey: starter.key === "custom" ? undefined : starter.key,
      title: starter.title,
      notes: starter.notes,
      tags: starter.tags,
    });
  } catch (err) {
    const fallbackMsg =
      err.status === 404
        ? "Roundtable backend endpoints land in Phase 2 — use Replay Demo (Loop) to preview UI now."
        : err.message;
    setErrorBanner(els.errorBanner, fallbackMsg);
  }
});

els.replayDemoBtn.addEventListener("click", () => {
  if (state.uiMode === "replay") {
    stopReplayMode();
  } else {
    startReplayMode();
  }
});

els.stopRoundtableBtn.addEventListener("click", async () => {
  els.stopRoundtableBtn.disabled = true;
  renderDbStatus(els.dbDot, els.dbStatusText, {
    status: "running",
    label: "Canceling in-SQL turn...",
  });
  try {
    await stopRoundtable();
  } catch (err) {
    setErrorBanner(els.errorBanner, err.message);
  }
});

els.resetDemoBtn.addEventListener("click", async () => {
  setErrorBanner(els.errorBanner, "");
  if (state.uiMode === "replay") {
    stopReplayMode();
    showToast("Stopped replay preview and cleared local Hub ledger.");
    return;
  }
  try {
    await resetRoundtable({});
    state.liveRun = null;
    state.selectedStep = null;
    hubController.resetLedger();
    renderRoundtable();
    showToast("Cleared demo runs while keeping personal Vault sparks intact.");
  } catch (err) {
    setErrorBanner(
      els.errorBanner,
      err.status === 404
        ? "Reset endpoint lands in Phase 2 — local preview cleared."
        : err.message
    );
  }
});

els.seedDemoBtn.addEventListener("click", handleSeedDemo);
if (els.seedDemoVaultBtn) {
  els.seedDemoVaultBtn.addEventListener("click", handleSeedDemo);
}
if (els.seedVaultCtaBtn) {
  els.seedVaultCtaBtn.addEventListener("click", handleSeedDemo);
}

els.syncVaultBtn.addEventListener("click", async () => {
  setErrorBanner(els.errorBanner, "");
  els.syncVaultBtn.disabled = true;
  try {
    const res = await syncConstellation();
    state.allIdeas = res.ideas || [];
    state.vaultLoaded = true;
    state.constellation = res.constellation;
    renderMap();
    renderVault();
    updateTopbarAndBudget();
    renderDbStatus(els.dbDot, els.dbStatusText, { status: "warm", latencyMs: 15 });
    showToast("Synced Vault sparks and Semantic Memory Map from AlloyDB Express.");
  } catch (err) {
    setErrorBanner(els.errorBanner, err.message);
  } finally {
    els.syncVaultBtn.disabled = false;
  }
});

for (const btn of els.feedFilterButtons) {
  btn.addEventListener("click", () => {
    for (const other of els.feedFilterButtons) {
      const selected = other === btn;
      other.classList.toggle("active", selected);
      other.setAttribute("aria-pressed", String(selected));
    }
    state.feedFilter = btn.dataset.feedFilter || "all";
    renderFeed();
  });
}

els.radarGateBtn.addEventListener("click", () => {
  state.radarArmed = !state.radarArmed;
  els.radarGateBtn.setAttribute("aria-pressed", String(state.radarArmed));
  els.radarGateBtn.textContent = state.radarArmed
    ? "Live Radar: Armed (Active)"
    : "Live Radar: Paused — Click to Search";
  if (state.radarArmed) {
    const query =
      els.searchInput.value.trim() || `${els.titleInput.value} ${els.notesInput.value}`.trim();
    if (query.length >= 4) {
      searchRelated(query);
    } else {
      renderRelatedMatches(els.relatedContainer, [], DEFAULT_RADAR_PROMPT);
    }
  } else {
    state.lastRelatedMatches = [];
    renderRelatedMatches(els.relatedContainer, [], "Live Radar is paused in Zero-Wake Standby.");
  }
});

els.wakeVaultBtn.addEventListener("click", loadVaultFromDb);

els.ideaForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  clearTimeout(debounceTimer);
  if (searchController) {
    searchController.abort();
    searchController = null;
  }

  els.saveBtn.textContent = "Embedding & Saving...";
  els.saveBtn.disabled = true;

  try {
    const saved = await createIdea({
      title: els.titleInput.value,
      notes: els.notesInput.value,
      tags: els.tagsInput.value,
    });

    e.target.reset();
    setErrorBanner(els.errorBanner, "");
    state.lastRelatedMatches = saved.related || [];
    renderRelatedMatches(
      els.relatedContainer,
      state.lastRelatedMatches,
      "Saved! No prior related sparks stored yet.",
      { maskEnabled: state.maskEnabled }
    );
    showToast("Saved spark and checked related ideas via stored AlloyDB embeddings.");
    await loadVaultFromDb();
  } catch (err) {
    setErrorBanner(els.errorBanner, err.message);
  } finally {
    els.saveBtn.textContent = "Save Spark to AlloyDB";
    els.saveBtn.disabled = false;
  }
});

for (const inputEl of [els.titleInput, els.notesInput, els.searchInput]) {
  inputEl.addEventListener("input", () => {
    clearTimeout(debounceTimer);
    if (!state.radarArmed) return;
    debounceTimer = setTimeout(() => {
      const manual = els.searchInput.value.trim();
      const draft = `${els.titleInput.value} ${els.notesInput.value}`.trim();
      searchRelated(manual || draft);
    }, 750);
  });
}

for (const btn of els.vaultFilterButtons) {
  btn.addEventListener("click", () => {
    for (const other of els.vaultFilterButtons) {
      const selected = other === btn;
      other.classList.toggle("active", selected);
      other.setAttribute("aria-pressed", String(selected));
    }
    state.activeStatusFilter = btn.dataset.status || "";
    renderVault();
  });
}

// --- Zero-Wake Boot Initialization (0 DB sockets!) ---

applyMaskButtonUi();
renderStarterChips();
renderRoundtable();
renderVault();
renderMap();
renderFeed();

fetchStandby()
  .then(applyStandbySnapshot)
  .catch((err) => setErrorBanner(els.errorBanner, err.message));
connectEventStream();

const idleTickTimer = setInterval(() => {
  if (state.uiMode === "live" && state.liveRun?.status !== "running") {
    const run = getDisplayedRun();
    hubController.render({
      step: run.step,
      status: run.status,
      coldWakeMs: run.coldWakeMs,
      idleRemainingS: getIdleRemainingS(),
      isReplay: false,
      verdict: run.verdict || null,
      overlaps: run.overlaps || [],
      runId: run.runId || null,
    });
  }
}, 1000);
if (typeof idleTickTimer === "object" && idleTickTimer.unref) {
  idleTickTimer.unref();
}
