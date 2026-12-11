const SVG_NS = "http://www.w3.org/2000/svg";

const SPRITES = Object.freeze({
  architect: Object.freeze({
    idle: "/assets/agents/architect-idle.png",
    action: "/assets/agents/architect-action.png",
    win: "/assets/agents/architect-win.png",
    lose: "/assets/agents/architect-lose.png",
  }),
  skeptic: Object.freeze({
    idle: "/assets/agents/skeptic-idle.png",
    action: "/assets/agents/skeptic-action.png",
    win: "/assets/agents/skeptic-win.png",
    lose: "/assets/agents/skeptic-lose.png",
  }),
  scope_cutter: Object.freeze({
    idle: "/assets/agents/scope_cutter-idle.png",
    action: "/assets/agents/scope_cutter-action.png",
    win: "/assets/agents/scope_cutter-win.png",
    lose: "/assets/agents/scope_cutter-lose.png",
  }),
  alloydb: Object.freeze({
    sleep: "/assets/agents/alloydb-sleep.png",
    wake: "/assets/agents/alloydb-wake.png",
    active: "/assets/agents/alloydb-active.png",
    shield: "/assets/agents/alloydb-shield.png",
  }),
  "mcp-agent": Object.freeze({
    idle: "/assets/agents/mcp-idle.png",
    active: "/assets/agents/mcp-active.png",
  }),
  finale: Object.freeze({
    win: "/assets/agents/finale-win.png",
    lose: "/assets/agents/finale-lose.png",
  }),
});

const NODE_META = Object.freeze({
  architect: {
    label: "Architect",
    role: "SQL Draft",
    cx: 80,
    feetY: 96,
    spriteSize: 72,
    bubbleX: 120,
    bubbleY: 58,
    bubbleW: 112,
  },
  skeptic: {
    label: "Skeptic",
    role: "SQL Critique",
    cx: 440,
    feetY: 96,
    spriteSize: 72,
    bubbleX: 288,
    bubbleY: 58,
    bubbleW: 112,
  },
  scope_cutter: {
    label: "Scope Cutter",
    role: "Diff + Verdict",
    cx: 80,
    feetY: 278,
    spriteSize: 72,
    bubbleX: 22,
    bubbleY: 178,
    bubbleW: 118,
  },
  "mcp-agent": {
    label: "Antigravity IDE",
    role: "External IDE (stdio)",
    cx: 440,
    feetY: 276,
    spriteSize: 64,
    bubbleX: 380,
    bubbleY: 178,
    bubbleW: 118,
  },
});

const SPOKE_PATHS = Object.freeze({
  architect: "M 122 86 Q 170 112 210 148",
  skeptic: "M 398 86 Q 350 112 310 148",
  scope_cutter: "M 122 252 Q 170 226 210 202",
  "mcp-agent": "M 398 252 Q 350 226 310 202",
});

const SOURCE_TITLES = Object.freeze({
  architect: "Architect",
  hub: "pgvector Hub",
  skeptic: "Skeptic",
  scope_cutter: "Scope Cutter",
  "mcp-agent": "Antigravity MCP",
});

function createSvgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, val] of Object.entries(attrs)) {
    if (val !== undefined && val !== null) {
      el.setAttribute(key, String(val));
    }
  }
  return el;
}

function createDomEl(tag, { className = "", text = "" } = {}) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function formatLatencyText(ms) {
  if (ms == null || Number.isNaN(Number(ms))) return "—";
  const rounded = Math.round(Number(ms));
  return rounded >= 1000 ? `${(rounded / 1000).toFixed(2)}s` : `${rounded}ms`;
}

function stripOpLatency(label) {
  return String(label || "SQL query")
    .replace(/\s*·\s*\d+(?:\.\d+)?\s*(?:ms|s)\b/gi, "")
    .trim();
}

export function isWinningVerdict(verdict) {
  return verdict === "promote" || verdict === "pivot";
}

export function isLosingVerdict(verdict) {
  return verdict === "reject" || verdict === "merge";
}

function preloadSprites() {
  if (typeof Image !== "function") return;
  for (const group of Object.values(SPRITES)) {
    for (const url of Object.values(group)) {
      const img = new Image();
      img.src = url;
    }
  }
}

export function createHubController({ svgContainer, ledgerContainer }) {
  preloadSprites();

  const spokeBeams = new Map();
  const spokeOrbs = new Map();
  const agentNodes = new Map();
  const bubbleGroups = new Map();
  const bubbleTextEls = new Map();
  let ledgerRows = [];
  let pulseClearTimer = null;
  let mcpPingTimer = null;
  let burstResetTimer = null;
  let lastFinaleBurstKey = null;

  let lastState = {
    step: "IDLE",
    status: "idle",
    verdict: null,
    runId: null,
    overlaps: [],
    hubMode: "standby",
    hubBadgeText: "Paused · $0.00/hr",
    activeRole: null,
    pulseText: "Idle · 0 DB sockets",
  };

  let svgRootEl = null;
  let hubRingGroup = null;
  let hubCoreSpriteEl = null;
  let hubStateLabelEl = null;
  let hubSonarEl = null;
  let hubStatGroupEl = null;
  let hubStatTextEl = null;
  let finaleBannerGroup = null;
  let finaleEmblemEl = null;
  let finaleTitleEl = null;
  let finaleSubEl = null;
  let confettiLayer = null;
  let graveyardLayer = null;
  let hubPulseLabelEl = null;

  function buildCharacterNode(svg, key) {
    const meta = NODE_META[key];
    const isMcp = key === "mcp-agent";
    const group = createSvgEl("g", { class: `hub-agent-node role-${key}` });

    // Ground pedestal shadow + active turn spotlight halo
    group.append(
      createSvgEl("ellipse", {
        cx: meta.cx,
        cy: meta.feetY - 1,
        rx: 26,
        ry: 6.5,
        class: "agent-pedestal-ring",
      }),
      createSvgEl("ellipse", {
        cx: meta.cx,
        cy: meta.feetY - 1,
        rx: 21,
        ry: 4.8,
        class: "agent-ground-shadow",
      })
    );

    // Animated sprite wrapper (keeps nameplate + bubble anchored during lunges/hops)
    const spriteWrap = createSvgEl("g", { class: "agent-sprite-wrap" });
    const size = meta.spriteSize;
    const spriteEl = createSvgEl("image", {
      x: meta.cx - size / 2,
      y: meta.feetY - size,
      width: size,
      height: size,
      href: SPRITES[key].idle,
      preserveAspectRatio: "xMidYMid meet",
      class: "sprite-img agent-sprite",
    });
    spriteWrap.append(spriteEl);
    group.append(spriteWrap);

    // Compact RPG nameplate directly below feet
    const plateW = 112;
    const plateH = 30;
    const plateX = meta.cx - plateW / 2;
    const plateY = meta.feetY + 4;
    group.append(
      createSvgEl("rect", {
        x: plateX,
        y: plateY,
        width: plateW,
        height: plateH,
        rx: 9,
        class: isMcp ? "mcp-dock-card" : "agent-node-bg",
      })
    );
    const titleEl = createSvgEl("text", {
      x: meta.cx,
      y: plateY + 13,
      "text-anchor": "middle",
      class: "agent-node-title",
    });
    titleEl.textContent = meta.label;
    const roleEl = createSvgEl("text", {
      x: meta.cx,
      y: plateY + 24,
      "text-anchor": "middle",
      class: "agent-node-sub",
    });
    roleEl.textContent = meta.role;
    group.append(titleEl, roleEl);

    // Non-overlapping RPG speech bubble
    const bubbleGroup = createSvgEl("g", {
      class: `agent-bubble bubble-${key}`,
      "aria-hidden": "true",
    });
    bubbleGroup.append(
      createSvgEl("rect", {
        x: meta.bubbleX,
        y: meta.bubbleY,
        width: meta.bubbleW,
        height: 23,
        rx: 8,
        class: "agent-bubble-bg",
      })
    );
    const bubbleText = createSvgEl("text", {
      x: meta.bubbleX + meta.bubbleW / 2,
      y: meta.bubbleY + 14.5,
      "text-anchor": "middle",
      class: "agent-bubble-text",
    });
    bubbleGroup.append(bubbleText);
    group.append(bubbleGroup);

    svg.append(group);
    agentNodes.set(key, { group, spriteEl, spriteWrap });
    bubbleGroups.set(key, bubbleGroup);
    bubbleTextEls.set(key, bubbleText);
  }

  function buildParticleLayers(svg) {
    confettiLayer = createSvgEl("g", {
      class: "arena-particles confetti-layer",
      "aria-hidden": "true",
    });
    for (let i = 1; i <= 12; i += 1) {
      confettiLayer.append(
        createSvgEl("rect", {
          x: 257,
          y: 150,
          width: 6,
          height: 6,
          rx: 1,
          class: `confetti-piece c-${i}`,
        })
      );
    }

    graveyardLayer = createSvgEl("g", {
      class: "arena-particles graveyard-layer",
      "aria-hidden": "true",
    });
    for (let i = 1; i <= 6; i += 1) {
      graveyardLayer.append(
        createSvgEl("rect", {
          x: 220 + (i - 1) * 16,
          y: 162,
          width: 7,
          height: 7,
          rx: 2,
          class: `graveyard-mote g-${i}`,
        })
      );
    }

    svg.append(confettiLayer, graveyardLayer);
  }

  function buildSvgCanvas() {
    if (!svgContainer) return;

    const svg = createSvgEl("svg", {
      viewBox: "0 0 520 370",
      class: "hub-svg",
      role: "img",
      "aria-label": "Animated AlloyDB Express Multi-Agent RPG Arena",
    });
    svgRootEl = svg;

    // Subtle concentric arena guide rings
    svg.append(
      createSvgEl("circle", { cx: 260, cy: 178, r: 144, class: "hub-guide-ring" }),
      createSvgEl("circle", { cx: 260, cy: 178, r: 92, class: "hub-guide-ring inner" })
    );

    // Expanding pgvector sonar pulse wave ring
    hubSonarEl = createSvgEl("circle", {
      cx: 260,
      cy: 178,
      r: 58,
      class: "hub-sonar-ring",
    });
    svg.append(hubSonarEl);

    // Curved spoke tracks + animated SQL beams + traveling glowing spell orb heads
    for (const [key, pathD] of Object.entries(SPOKE_PATHS)) {
      const isMcp = key === "mcp-agent";
      const track = createSvgEl("path", {
        d: pathD,
        class: isMcp ? "hub-spoke-track mcp-cable" : "hub-spoke-track",
      });
      const beam = createSvgEl("path", {
        d: pathD,
        pathLength: "100",
        class: `hub-pulse-beam spoke-${key}`,
      });
      const orb = createSvgEl("path", {
        d: pathD,
        pathLength: "100",
        class: `hub-spell-orb spoke-${key}`,
      });
      svg.append(track, beam, orb);
      spokeBeams.set(key, beam);
      spokeOrbs.set(key, orb);
    }

    // Central AlloyDB Express Crystal Core station
    hubRingGroup = createSvgEl("g", { class: "hub-center hub-standby" });
    hubRingGroup.append(
      createSvgEl("circle", { cx: 260, cy: 178, r: 64, class: "hub-center-halo" }),
      createSvgEl("circle", { cx: 260, cy: 178, r: 56, class: "hub-center-core" })
    );
    hubCoreSpriteEl = createSvgEl("image", {
      x: 221,
      y: 126,
      width: 78,
      height: 78,
      href: SPRITES.alloydb.sleep,
      preserveAspectRatio: "xMidYMid meet",
      class: "sprite-img core-sprite",
    });
    hubRingGroup.append(hubCoreSpriteEl);

    // Compact Core Nameplate pill below crystal base
    hubRingGroup.append(
      createSvgEl("rect", {
        x: 198,
        y: 206,
        width: 124,
        height: 29,
        rx: 9,
        class: "hub-core-plate",
      })
    );
    const titleText = createSvgEl("text", {
      x: 260,
      y: 219,
      "text-anchor": "middle",
      class: "hub-center-title",
    });
    titleText.textContent = "AlloyDB Express";
    hubStateLabelEl = createSvgEl("text", {
      x: 260,
      y: 230,
      "text-anchor": "middle",
      class: "hub-center-sub",
    });
    hubStateLabelEl.textContent = "Paused · $0.00/hr";
    hubRingGroup.append(titleText, hubStateLabelEl);

    // Floating RPG overlap stat callout above Core
    hubStatGroupEl = createSvgEl("g", { class: "hub-stat-popup" });
    hubStatGroupEl.append(
      createSvgEl("rect", {
        x: 202,
        y: 96,
        width: 116,
        height: 21,
        rx: 10,
        class: "hub-stat-pill",
      })
    );
    hubStatTextEl = createSvgEl("text", {
      x: 260,
      y: 110,
      "text-anchor": "middle",
      class: "hub-stat-text",
    });
    hubStatGroupEl.append(hubStatTextEl);
    hubRingGroup.append(hubStatGroupEl);

    svg.append(hubRingGroup);

    // Four RPG Character Stations
    for (const key of ["architect", "skeptic", "scope_cutter", "mcp-agent"]) {
      buildCharacterNode(svg, key);
    }

    // Top-center Finale Crest Banner (Win Trophy / Lose Graveyard Tombstone)
    finaleBannerGroup = createSvgEl("g", { class: "hub-finale-banner" });
    finaleBannerGroup.append(
      createSvgEl("rect", {
        x: 152,
        y: 8,
        width: 216,
        height: 44,
        rx: 12,
        class: "hub-finale-card",
      })
    );
    finaleEmblemEl = createSvgEl("image", {
      x: 161,
      y: 10,
      width: 40,
      height: 40,
      href: SPRITES.finale.win,
      preserveAspectRatio: "xMidYMid meet",
      class: "sprite-img finale-emblem",
    });
    finaleTitleEl = createSvgEl("text", {
      x: 208,
      y: 26,
      class: "hub-finale-title",
    });
    finaleSubEl = createSvgEl("text", {
      x: 208,
      y: 41,
      class: "hub-finale-sub",
    });
    finaleBannerGroup.append(finaleEmblemEl, finaleTitleEl, finaleSubEl);
    svg.append(finaleBannerGroup);

    // Pixel confetti & graveyard particles
    buildParticleLayers(svg);

    // Floating pulse status pill bottom-center of Arena
    const pillGroup = createSvgEl("g", { class: "hub-pulse-pill-group" });
    pillGroup.append(
      createSvgEl("rect", {
        x: 100,
        y: 332,
        width: 320,
        height: 26,
        rx: 13,
        class: "hub-pulse-pill-bg",
      })
    );
    hubPulseLabelEl = createSvgEl("text", {
      x: 260,
      y: 349,
      "text-anchor": "middle",
      class: "hub-pulse-pill-text",
    });
    hubPulseLabelEl.textContent = "Idle · 0 DB sockets";
    pillGroup.append(hubPulseLabelEl);
    svg.append(pillGroup);

    svgContainer.replaceChildren(svg);
  }

  function renderLedger() {
    if (!ledgerContainer) return;
    const frag = document.createDocumentFragment();
    const padded = [...ledgerRows];
    while (padded.length < 3) {
      padded.push({ placeholder: true });
    }

    for (const row of padded.slice(0, 3)) {
      if (row.placeholder) {
        const emptyRow = createDomEl("div", { className: "trace-row trace-placeholder" });
        emptyRow.append(
          createDomEl("span", { className: "trace-source", text: "Idle" }),
          createDomEl("span", { className: "trace-op", text: "Waiting for next AlloyDB SQL turn..." }),
          createDomEl("span", { className: "trace-ms", text: "—" })
        );
        frag.append(emptyRow);
        continue;
      }

      const cleanOp = stripOpLatency(row.opLabel);
      const item = createDomEl("div", { className: `trace-row src-${row.source}` });
      item.append(
        createDomEl("span", { className: "trace-source", text: SOURCE_TITLES[row.source] || row.source }),
        createDomEl("span", { className: "trace-op", text: cleanOp })
      );
      const metrics = createDomEl("div", { className: "trace-metrics" });
      if (row.similarityPct != null) {
        metrics.append(
          createDomEl("span", { className: "trace-sim-badge", text: `${row.similarityPct}% overlap` })
        );
      }
      metrics.append(
        createDomEl("span", { className: "trace-ms", text: formatLatencyText(row.latencyMs) })
      );
      item.append(metrics);
      frag.append(item);
    }

    ledgerContainer.replaceChildren(frag);
  }

  function setBubble(role, text, tone = "info") {
    const g = bubbleGroups.get(role);
    const label = bubbleTextEls.get(role);
    if (!g || !label) return;
    g.classList.remove("visible", "tone-info", "tone-win", "tone-lose", "tone-mcp");
    if (!text) {
      label.textContent = "";
      return;
    }
    label.textContent = text;
    g.classList.add("visible", `tone-${tone}`);
  }

  function clearAllParticles() {
    confettiLayer?.classList.remove("bursting");
    graveyardLayer?.classList.remove("rising");
    svgRootEl?.classList.remove("arena-shake");
  }

  function triggerOneShotBurst(outcomeType) {
    clearTimeout(burstResetTimer);
    clearAllParticles();
    if (!svgRootEl) return;
    // Force clean CSS keyframe trigger for distinct completed run outcomes
    void svgRootEl.getBoundingClientRect();
    if (outcomeType === "win") {
      confettiLayer?.classList.add("bursting");
    } else if (outcomeType === "lose") {
      graveyardLayer?.classList.add("rising");
      svgRootEl.classList.add("arena-shake");
    }
    burstResetTimer = setTimeout(() => {
      svgRootEl?.classList.remove("arena-shake");
    }, 500);
  }

  function updateVisualScene() {
    if (!hubRingGroup || !hubStateLabelEl || !hubPulseLabelEl || !hubCoreSpriteEl) return;

    const { step, status, verdict, overlaps, runId } = lastState;
    const topPct = overlaps?.[0] != null ? Math.round(Number(overlaps[0].similarity || 0) * 100) : null;

    // 1. Central Core state + sprite
    hubRingGroup.classList.remove(
      "hub-standby",
      "hub-waking",
      "hub-active",
      "hub-warm",
      "hub-victory",
      "hub-defeat",
      "hub-error"
    );
    hubRingGroup.classList.add(`hub-${lastState.hubMode}`);
    hubStateLabelEl.textContent = lastState.hubBadgeText;
    hubPulseLabelEl.textContent = lastState.pulseText;

    let corePose = "sleep";
    if (status === "running" && step === "WAKING_DB") corePose = "wake";
    else if (status === "completed" && isLosingVerdict(verdict)) corePose = "shield";
    else if (status === "running" || lastState.hubMode === "active" || status === "completed") corePose = "active";
    else if (lastState.hubMode === "warm") corePose = "active";
    else if (status === "failed" || status === "budget_capped") corePose = "shield";
    hubCoreSpriteEl.setAttribute("href", SPRITES.alloydb[corePose] || SPRITES.alloydb.sleep);

    // 2. pgvector Sonar wave + floating stat callout during OVERLAP_CHECK / CRITIQUE
    const showSonar = status === "running" && step === "OVERLAP_CHECK";
    hubSonarEl?.classList.toggle("scanning", showSonar);
    if (hubStatGroupEl && hubStatTextEl) {
      const showStat = status === "running" && (step === "OVERLAP_CHECK" || step === "CRITIQUE");
      hubStatGroupEl.classList.remove("visible", "stat-warn", "stat-clear");
      if (showStat) {
        if (topPct != null && topPct > 0) {
          hubStatTextEl.textContent = `${topPct}% TOP MATCH!`;
          hubStatGroupEl.classList.add("visible", topPct >= 75 ? "stat-warn" : "stat-clear");
        } else {
          hubStatTextEl.textContent = "GREENFIELD! 0%";
          hubStatGroupEl.classList.add("visible", "stat-clear");
        }
      }
    }

    // 3. Corner AI Agent poses, spotlight classes, and RPG speech bubbles
    const outcomeWin = status === "completed" && isWinningVerdict(verdict);
    const outcomeLose = status === "completed" && isLosingVerdict(verdict);

    for (const role of ["architect", "skeptic", "scope_cutter"]) {
      const entry = agentNodes.get(role);
      if (!entry) continue;
      const { group, spriteEl } = entry;
      const isActing = status === "running" && lastState.activeRole === role;
      const isDimmed =
        status === "running" &&
        lastState.activeRole !== null &&
        lastState.activeRole !== role;

      group.classList.remove("acting", "standby-dim", "pose-win", "pose-lose");

      let pose = "idle";
      if (isActing) {
        pose = "action";
        group.classList.add("acting");
      } else if (outcomeWin) {
        pose = "win";
        group.classList.add("pose-win");
      } else if (outcomeLose) {
        pose = "lose";
        group.classList.add("pose-lose");
      } else if (isDimmed) {
        group.classList.add("standby-dim");
      }
      spriteEl.setAttribute("href", SPRITES[role][pose]);

      // Speech bubble callout per phase
      if (status === "running") {
        if (step === "PROPOSE" && role === "architect") setBubble(role, "Drafting SQL...", "info");
        else if (step === "OVERLAP_CHECK" && role === "architect") setBubble(role, "SQL sent!", "info");
        else if (step === "CRITIQUE" && role === "skeptic") {
          const msg = topPct != null && topPct >= 75 ? `${topPct}% overlap?!` : "Checking bloat...";
          setBubble(role, msg, topPct != null && topPct >= 75 ? "lose" : "info");
        } else if (step === "REFINE_VERDICT" && role === "scope_cutter") {
          setBubble(role, "Trimming scope...", "info");
        } else {
          setBubble(role, "");
        }
      } else if (outcomeWin) {
        if (role === "architect") setBubble(role, "Vault ready!", "win");
        else if (role === "skeptic") setBubble(role, verdict === "pivot" ? "Smart pivot!" : "Distinct!", "win");
        else if (role === "scope_cutter") setBubble(role, verdict === "pivot" ? "Pivoted win!" : "Ship it!", "win");
      } else if (outcomeLose) {
        if (role === "architect") setBubble(role, "Scrapped...", "lose");
        else if (role === "skeptic") setBubble(role, verdict === "merge" ? "Duplicate!" : "OBJECTION!", "lose");
        else if (role === "scope_cutter") setBubble(role, verdict === "merge" ? "Merge block!" : "Cut to zero!", "lose");
      } else {
        setBubble(role, "");
      }
    }

    // 4. Finale Crest Banner + One-Shot Burst Deduplication
    if (finaleBannerGroup && finaleEmblemEl && finaleTitleEl && finaleSubEl) {
      finaleBannerGroup.classList.remove("visible", "win", "lose");
      if (outcomeWin) {
        finaleEmblemEl.setAttribute("href", SPRITES.finale.win);
        finaleTitleEl.textContent = verdict === "pivot" ? "★ EVOLVED WIN!" : "★ WINNING IDEA!";
        finaleSubEl.textContent = verdict === "pivot" ? "Pivoted cleanly · Vault ready" : "Distinct · Ready for Vault";
        finaleBannerGroup.classList.add("visible", "win");

        const burstKey = `${runId || "anon"}:${verdict}`;
        if (lastFinaleBurstKey !== burstKey) {
          lastFinaleBurstKey = burstKey;
          triggerOneShotBurst("win");
        }
      } else if (outcomeLose) {
        finaleEmblemEl.setAttribute("href", SPRITES.finale.lose);
        finaleTitleEl.textContent = verdict === "merge" ? "⊕ DUPLICATE BLOCKED" : "✕ IDEA GRAVEYARD!";
        finaleSubEl.textContent = verdict === "merge" ? "Merged into existing Vault spark" : "Rejected · Zero bloat saved";
        finaleBannerGroup.classList.add("visible", "lose");

        const burstKey = `${runId || "anon"}:${verdict}`;
        if (lastFinaleBurstKey !== burstKey) {
          lastFinaleBurstKey = burstKey;
          triggerOneShotBurst("lose");
        }
      } else if (status === "idle" || step === "WAKING_DB") {
        lastFinaleBurstKey = null;
        clearAllParticles();
      }
    }
  }

  function triggerPulse(pulse) {
    if (!pulse || !pulse.source) return;
    const targetSpoke = pulse.source === "hub" ? "skeptic" : pulse.source;
    const beam = spokeBeams.get(targetSpoke);
    const orb = spokeOrbs.get(targetSpoke);

    for (const pathEl of [beam, orb]) {
      if (!pathEl) continue;
      pathEl.classList.remove("active-to-hub", "active-from-hub", "is-mcp");
      void pathEl.getBoundingClientRect();
      pathEl.classList.add(pulse.direction === "from_hub" ? "active-from-hub" : "active-to-hub");
      if (pulse.source === "mcp-agent") {
        pathEl.classList.add("is-mcp");
      }
    }

    if (pulse.source === "mcp-agent") {
      const mcpNode = agentNodes.get("mcp-agent");
      clearTimeout(mcpPingTimer);
      mcpNode?.group.classList.add("mcp-pinged");
      mcpNode?.spriteEl.setAttribute("href", SPRITES["mcp-agent"].active);
      setBubble("mcp-agent", pulse.bubbleLabel || "MCP tool call!", "mcp");
      mcpPingTimer = setTimeout(() => {
        mcpNode?.group.classList.remove("mcp-pinged");
        mcpNode?.spriteEl.setAttribute("href", SPRITES["mcp-agent"].idle);
        setBubble("mcp-agent", "");
      }, 2200);
    }

    const cleanOp = stripOpLatency(pulse.opLabel || "SQL pulse completed");
    lastState.pulseText =
      pulse.latencyMs != null ? `${cleanOp} · ${formatLatencyText(pulse.latencyMs)}` : cleanOp;
    updateVisualScene();

    const dedupeKey = `${pulse.source}:${cleanOp}:${pulse.latencyMs}`;
    if (!ledgerRows.length || ledgerRows[0]._key !== dedupeKey) {
      ledgerRows = [
        {
          _key: dedupeKey,
          source: pulse.source,
          opLabel: cleanOp,
          latencyMs: pulse.latencyMs,
          similarityPct: pulse.similarityPct ?? null,
        },
        ...ledgerRows,
      ].slice(0, 3);
      renderLedger();
    }

    clearTimeout(pulseClearTimer);
    pulseClearTimer = setTimeout(() => {
      beam?.classList.remove("active-to-hub", "active-from-hub");
      orb?.classList.remove("active-to-hub", "active-from-hub");
    }, 850);
  }

  function render({
    step = "IDLE",
    status = "idle",
    coldWakeMs = null,
    idleRemainingS = null,
    isReplay = false,
    verdict = null,
    overlaps = [],
    runId = null,
  } = {}) {
    let hubMode = "standby";
    let hubBadgeText = "Paused · $0.00/hr";
    let activeRole = null;
    let pulseText = lastState.pulseText;

    if (step === "WAKING_DB" && status === "running") {
      hubMode = "waking";
      hubBadgeText = "Waking Express (~16s)...";
      pulseText = isReplay ? "Replay · Waking Express..." : "Waking Express from $0...";
    } else if (status === "running") {
      hubMode = "active";
      hubBadgeText = coldWakeMs ? `Warm (${(coldWakeMs / 1000).toFixed(1)}s wake)` : "Warm · In-SQL AI";
      if (step === "PROPOSE") activeRole = "architect";
      else if (step === "OVERLAP_CHECK") activeRole = "hub";
      else if (step === "CRITIQUE") activeRole = "skeptic";
      else if (step === "REFINE_VERDICT") activeRole = "scope_cutter";
    } else if (status === "completed") {
      if (isLosingVerdict(verdict)) {
        hubMode = "defeat";
        hubBadgeText = "Vault Protected";
      } else {
        hubMode = "victory";
        hubBadgeText = "Warm · Vault Ready";
      }
    } else if (status === "failed" || status === "budget_capped") {
      hubMode = "error";
      hubBadgeText = status === "budget_capped" ? "Budget Capped" : "Halted";
    } else if (idleRemainingS != null && idleRemainingS > 0) {
      const mm = String(Math.floor(idleRemainingS / 60)).padStart(2, "0");
      const ss = String(idleRemainingS % 60).padStart(2, "0");
      hubMode = "warm";
      hubBadgeText = `Warm · $0 in ${mm}:${ss}`;
    } else {
      hubMode = "standby";
      hubBadgeText = "Paused · $0.00/hr";
      pulseText = "Idle · 0 DB sockets";
    }

    lastState = {
      ...lastState,
      step,
      status,
      verdict,
      overlaps: Array.isArray(overlaps) ? overlaps : [],
      runId,
      hubMode,
      hubBadgeText,
      activeRole,
      pulseText,
    };
    updateVisualScene();
  }

  function resetLedger() {
    ledgerRows = [];
    lastFinaleBurstKey = null;
    clearAllParticles();
    lastState.pulseText = "Idle · 0 DB sockets";
    renderLedger();
    updateVisualScene();
  }

  buildSvgCanvas();
  renderLedger();
  updateVisualScene();

  return {
    render,
    triggerPulse,
    resetLedger,
  };
}
