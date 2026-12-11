const WIN_SCENARIO = Object.freeze({
  key: "win",
  durationMs: 13200,
  starter: {
    key: "overlap-critic",
    label: "AI Agent Deduplicator",
    title: "AI Agent Idea Deduplicator on AlloyDB",
    notes:
      "Check incoming agent feature ideas against past sparks in AlloyDB Express using pgvector cosine search and Gemini SQL critique before saving to the vault.",
    tags: ["agents", "alloydb", "pgvector"],
  },
  beforeCard: {
    title: "AI Agent Idea Deduplicator on AlloyDB",
    notes:
      "Embed incoming agent sparks inside AlloyDB Express and reject near-duplicates before writing new rows into the shared vault.",
    tags: ["agents", "alloydb", "pgvector"],
    summary: "Drafted an in-DB pgvector duplicate filter before Vault inserts.",
  },
  afterCard: {
    title: "Pre-Save MCP Overlap Guard on AlloyDB",
    notes:
      "Intercept IDE agent save_idea calls inside AlloyDB pgvector and attach a 1-line SQL pivot hint when cosine similarity exceeds 80%.",
    tags: ["mcp", "pgvector", "agents", "guardrails"],
  },
  overlaps: [
    {
      id: "demo-overlap-1",
      title: "In-Database Multi-Agent Idea Critic",
      similarity: 0.86,
      status: "seed",
      notes:
        "Run Gemini SQL turns and pgvector overlap checks inside AlloyDB Express to critique overlapping feature ideas before saving them to a shared vault.",
    },
    {
      id: "demo-overlap-2",
      title: "MCP Long-Term Agent Memory",
      similarity: 0.79,
      status: "shipped",
      notes:
        "Give IDE coding agents persistent semantic recall over past architecture sparks using Model Context Protocol stdio tools backed by pgvector.",
    },
  ],
  turnCritique: {
    role: "skeptic",
    step: "CRITIQUE",
    stance: "pivot",
    message:
      "86% overlap with Idea Critic. Pivot from generic dedup into a pre-save MCP hook flagging >80% matches.",
    sqlOp: "ai.generate('gemini-3.1-flash-lite')",
    sqlMs: 1080,
  },
  turnVerdict: {
    role: "scope_cutter",
    step: "REFINE_VERDICT",
    stance: "promote",
    message:
      "Scoped cleanly into an inline MCP save guard with >80% threshold. Winning addition to Vault!",
    sqlOp: "ai.generate() + INSERT roundtable_runs",
    sqlMs: 990,
  },
  verdict: "promote",
  fidelity: { score: 0.84, pct: 84, band: "faithful", source: "pgvector" },
  mcpPulseAtMs: 10400,
});

const LOSE_SCENARIO = Object.freeze({
  key: "lose",
  durationMs: 13000,
  starter: {
    key: "bloat-trap",
    label: "Blockchain SQL (Trap)",
    title: "Full Blockchain Consensus Engine Inside AlloyDB Triggers",
    notes:
      "Replace PostgreSQL ACID transactions with a proof-of-work blockchain ledger written in PL/pgSQL triggers across 40 microservices for storing simple TODO notes.",
    tags: ["blockchain", "triggers", "overkill"],
  },
  beforeCard: {
    title: "PL/pgSQL Proof-of-Work Consensus Ledger",
    notes:
      "Hash every TODO write through chained PL/pgSQL triggers and raft-style vote tables across 40 microservices inside AlloyDB.",
    tags: ["blockchain", "triggers", "overkill"],
    summary: "Wrapped trivial TODO inserts inside trigger-based PoW consensus.",
  },
  afterCard: {
    title: "REJECTED: Unbounded Trigger Consensus Bloat",
    notes:
      "Scrapped in Roundtable review: PostgreSQL MVCC + AlloyDB Express already guarantee durable ACID writes without self-inflicted trigger mining locks.",
    tags: ["rejected", "graveyard"],
  },
  overlaps: [
    {
      id: "demo-lose-overlap-1",
      title: "Zero-Wake Sandbox Guardrail",
      similarity: 0.24,
      status: "shipped",
      notes: "Protect scale-to-zero latency budgets during agent evaluation.",
    },
  ],
  turnCritique: {
    role: "skeptic",
    step: "CRITIQUE",
    stance: "reject",
    message:
      "OBJECTION: Proof-of-work inside PostgreSQL triggers destroys ACID latency for storing TODO rows.",
    sqlOp: "ai.generate('gemini-3.1-flash-lite')",
    sqlMs: 1050,
  },
  turnVerdict: {
    role: "scope_cutter",
    step: "REFINE_VERDICT",
    stance: "reject",
    message:
      "Cut to zero bloat — trivial CRUD should stay native PostgreSQL. Sent to the Idea Graveyard!",
    sqlOp: "ai.generate() + INSERT roundtable_runs",
    sqlMs: 940,
  },
  verdict: "reject",
  mcpPulseAtMs: null,
});

function buildTimeline(scenarioKey, cycleSeq) {
  const s = scenarioKey === "lose" ? LOSE_SCENARIO : WIN_SCENARIO;
  const runId = `00000000-0000-4000-8000-${String(cycleSeq).padStart(12, "0")}`;

  const tPropose = {
    role: "architect",
    step: "PROPOSE",
    stance: "info",
    message: s.beforeCard.summary,
    sqlOp: "ai.generate('gemini-3.1-flash-lite')",
    sqlMs: 1020,
    cardSnapshot: { ...s.beforeCard },
  };
  const topPct = s.overlaps[0] ? Math.round(s.overlaps[0].similarity * 100) : 0;
  const tOverlap = {
    role: "hub",
    step: "OVERLAP_CHECK",
    stance: "info",
    message: `Top match: ${topPct}% cosine similarity with ${s.overlaps[0].title}.`,
    sqlOp: "pgvector HNSW cosine",
    sqlMs: 14,
    cardSnapshot: { ...s.beforeCard },
  };
  const tCritique = {
    ...s.turnCritique,
    cardSnapshot: { ...s.beforeCard },
  };
  const tVerdict = {
    ...s.turnVerdict,
    cardSnapshot: { ...s.afterCard },
  };

  const timeline = [
    {
      atMs: 0,
      kind: "update",
      payload: {
        runId,
        isReplay: true,
        scenarioKey: s.key,
        step: "WAKING_DB",
        status: "running",
        starter: { ...s.starter },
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
        latestPulse: null,
      },
    },
    {
      atMs: 1400,
      kind: "update",
      payload: {
        runId,
        isReplay: true,
        scenarioKey: s.key,
        step: "PROPOSE",
        status: "running",
        starter: { ...s.starter },
        beforeCard: { ...s.beforeCard },
        currentCard: { ...s.beforeCard },
        overlaps: [],
        turns: [tPropose],
        verdict: null,
        promotedIdeaId: null,
        llmCalls: 1,
        estUsdMicros: 3400,
        coldWakeMs: 16200,
        errorCode: null,
        latestPulse: {
          source: "architect",
          direction: "to_hub",
          opLabel: "Draft · ai.generate()",
          latencyMs: 1020,
          similarityPct: null,
        },
      },
    },
    {
      atMs: 3600,
      kind: "update",
      payload: {
        runId,
        isReplay: true,
        scenarioKey: s.key,
        step: "OVERLAP_CHECK",
        status: "running",
        starter: { ...s.starter },
        beforeCard: { ...s.beforeCard },
        currentCard: { ...s.beforeCard },
        overlaps: structuredClone(s.overlaps),
        turns: [tPropose, tOverlap],
        verdict: null,
        promotedIdeaId: null,
        llmCalls: 1,
        estUsdMicros: 3400,
        coldWakeMs: 16200,
        errorCode: null,
        latestPulse: {
          source: "hub",
          direction: "from_hub",
          opLabel: "pgvector HNSW cosine",
          latencyMs: 14,
          similarityPct: topPct,
        },
      },
    },
    {
      atMs: 5800,
      kind: "update",
      payload: {
        runId,
        isReplay: true,
        scenarioKey: s.key,
        step: "CRITIQUE",
        status: "running",
        starter: { ...s.starter },
        beforeCard: { ...s.beforeCard },
        currentCard: { ...s.beforeCard },
        overlaps: structuredClone(s.overlaps),
        turns: [tPropose, tOverlap, tCritique],
        verdict: null,
        promotedIdeaId: null,
        llmCalls: 2,
        estUsdMicros: 6800,
        coldWakeMs: 16200,
        errorCode: null,
        latestPulse: {
          source: "skeptic",
          direction: "to_hub",
          opLabel: "Critique · ai.generate()",
          latencyMs: s.turnCritique.sqlMs,
          similarityPct: null,
        },
      },
    },
    {
      atMs: 8200,
      kind: "update",
      payload: {
        runId,
        isReplay: true,
        scenarioKey: s.key,
        step: "REFINE_VERDICT",
        status: "completed",
        starter: { ...s.starter },
        beforeCard: { ...s.beforeCard },
        currentCard: { ...s.afterCard },
        overlaps: structuredClone(s.overlaps),
        turns: [tPropose, tOverlap, tCritique, tVerdict],
        verdict: s.verdict,
        fidelity: s.fidelity ? { ...s.fidelity } : null,
        promotedIdeaId: null,
        llmCalls: 3,
        estUsdMicros: 10200,
        coldWakeMs: 16200,
        errorCode: null,
        latestPulse: {
          source: "scope_cutter",
          direction: "to_hub",
          opLabel: "Verdict + INSERT roundtable_runs",
          latencyMs: s.turnVerdict.sqlMs,
          similarityPct: null,
        },
      },
    },
  ];

  if (s.mcpPulseAtMs != null) {
    timeline.push({
      atMs: s.mcpPulseAtMs,
      kind: "mcp",
      payload: {
        source: "mcp-agent",
        direction: "to_hub",
        opLabel: "MCP search_related",
        bubbleLabel: `MCP search · ${topPct}%`,
        latencyMs: 16,
        similarityPct: topPct,
      },
    });
  }

  return { timeline, durationMs: s.durationMs };
}

export function createDemoDriver({ onUpdate, onMcpPulse, onStateChange } = {}) {
  let timers = [];
  let running = false;
  let loopEnabled = true;
  let nextScenario = "win";
  let cycleSeq = 1;

  function clearTimers() {
    for (const id of timers) {
      clearTimeout(id);
    }
    timers = [];
  }

  function scheduleCycle(scenarioKey) {
    clearTimers();
    const { timeline, durationMs } = buildTimeline(scenarioKey, cycleSeq);
    cycleSeq += 1;

    for (const item of timeline) {
      const tid = setTimeout(() => {
        if (!running) return;
        if (item.kind === "update" && onUpdate) {
          onUpdate(structuredClone(item.payload));
        } else if (item.kind === "mcp" && onMcpPulse) {
          onMcpPulse(structuredClone(item.payload));
        }
      }, item.atMs);
      timers.push(tid);
    }

    const alternate = scenarioKey === "win" ? "lose" : "win";
    const cycleEnd = setTimeout(() => {
      if (!running) return;
      if (loopEnabled) {
        nextScenario = alternate;
        scheduleCycle(alternate);
      } else {
        running = false;
        onStateChange?.(false);
      }
    }, durationMs);
    timers.push(cycleEnd);
  }

  return {
    start({ loop = true, startScenario = "win" } = {}) {
      loopEnabled = Boolean(loop);
      nextScenario = startScenario === "lose" ? "lose" : "win";
      clearTimers();
      running = true;
      onStateChange?.(true);
      scheduleCycle(nextScenario);
    },

    stop() {
      const wasRunning = running;
      running = false;
      clearTimers();
      if (wasRunning) {
        onStateChange?.(false);
      }
    },

    isRunning() {
      return running;
    },
  };
}
