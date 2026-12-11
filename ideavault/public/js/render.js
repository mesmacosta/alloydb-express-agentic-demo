const IDEA_STATUSES = ["seed", "prototyping", "shipped"];

const SOURCE_META = {
  "mcp-agent": { label: "🤖 MCP Agent", badgeClass: "badge agent", feedTag: "MCP", feedClass: "mcp" },
  "sandbox-test": { label: "🧪 Sandbox", badgeClass: "badge sandbox", feedTag: "Sandbox", feedClass: "sandbox" },
  web: { label: "🌐 Web UI", badgeClass: "badge", feedTag: "Web", feedClass: "web" },
};

const OP_LABELS = {
  create_idea: "Saved spark + vector",
  search_related: "pgvector search",
  search_related_by_id: "pgvector neighbor scan",
  list_ideas: "Synced vault list",
  update_status: "Updated status",
  roundtable_run: "Roundtable session",
  roundtable_llm: "In-SQL ai.generate()",
  swarm_run: "Agent burst race",
  ping: "Health ping",
  sandbox_summary: "Sandbox test burst",
};

function createElement(tag, { className = "", text = "" } = {}) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

export function maskIdeaForScreenshot(item, index, maskEnabled) {
  if (!maskEnabled) return item;
  return {
    ...item,
    title: `Spark #${index + 1}`,
    notes: "[masked note]",
    tags: Array.isArray(item?.tags) && item.tags.length > 0 ? ["masked"] : [],
  };
}

export function maskRoundtableCard(card, maskEnabled) {
  if (!card || !maskEnabled) return card;
  return {
    ...card,
    title: "Masked Idea Title",
    notes: "[masked idea notes for screenshot capture]",
    tags: Array.isArray(card.tags) && card.tags.length > 0 ? ["masked"] : [],
    summary: card.summary ? "[masked summary]" : card.summary,
  };
}

export function maskOverlap(overlap, index, maskEnabled) {
  if (!overlap || !maskEnabled) return overlap;
  return {
    ...overlap,
    title: `Vault Spark #${index + 1}`,
    notes: "[masked overlap excerpt]",
  };
}

export function setErrorBanner(el, message) {
  if (!el) return;
  if (!message) {
    el.textContent = "";
    el.classList.remove("visible");
    return;
  }
  el.textContent = message;
  el.classList.add("visible");
}

export function setToast(el, message) {
  if (!el) return;
  if (!message) {
    el.textContent = "";
    el.classList.remove("visible");
    return;
  }
  el.textContent = message;
  el.classList.add("visible");
}

export function renderDbStatus(dotEl, textEl, state) {
  if (!dotEl || !textEl) return;
  dotEl.classList.remove("standby", "waking", "running", "warm", "replay", "offline");

  switch (state.status) {
    case "standby":
      dotEl.classList.add("standby");
      textEl.textContent = "Standby · 0 DB sockets";
      break;
    case "waking":
      dotEl.classList.add("waking");
      textEl.textContent = state.label || "Waking Express (~16s)...";
      break;
    case "running":
      dotEl.classList.add("running");
      textEl.textContent = state.label || "Roundtable running...";
      break;
    case "warm": {
      dotEl.classList.add("warm");
      const mode = state.wokeFromSleep
        ? `Woke in ${(Number(state.latencyMs || 0) / 1000).toFixed(1)}s`
        : `Warm · ${Number(state.latencyMs || 0)}ms`;
      textEl.textContent = mode;
      break;
    }
    case "replay":
      dotEl.classList.add("replay");
      textEl.textContent = "Replay · 0 DB sockets";
      break;
    case "prototype":
      dotEl.classList.add("replay");
      textEl.textContent = "Preview · 0 DB sockets";
      break;
    case "offline":
      dotEl.classList.add("offline");
      textEl.textContent = "DB offline (start ./scripts/proxy.sh)";
      break;
    case "disconnected":
      dotEl.classList.add("offline");
      textEl.textContent = "Server disconnected";
      break;
    default:
      dotEl.classList.add("standby");
      textEl.textContent = "Standby · 0 DB sockets";
      break;
  }
}

export function renderRelatedMatches(
  container,
  matches,
  emptyMessage,
  { maskEnabled = false } = {}
) {
  if (!container) return;

  if (!matches || matches.length === 0) {
    const empty = createElement("p", {
      className: "subtitle",
      text: emptyMessage || "No past sparks stored yet.",
    });
    container.replaceChildren(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  matches.forEach((rawMatch, idx) => {
    const match = maskIdeaForScreenshot(rawMatch, idx, maskEnabled);
    const item = createElement("div", { className: "spark-item" });
    const top = createElement("div", { className: "spark-top" });
    const title = createElement("strong", {
      className: "spark-title",
      text: match.title || "",
    });
    const pct = Math.round(Number(rawMatch.similarity || 0) * 100);
    const score = createElement("span", {
      className: "score-badge",
      text: `${pct}% match`,
    });
    const notes = createElement("p", {
      className: "spark-notes",
      text: match.notes || "",
    });

    top.append(title, score);
    item.append(top, notes);
    fragment.append(item);
  });

  container.replaceChildren(fragment);
}

export function renderIdeasList(
  container,
  ideas,
  onStatusChange,
  { maskEnabled = false, standby = false, onWakeClick = null } = {}
) {
  if (!container) return;

  if (standby && (!ideas || ideas.length === 0)) {
    const card = createElement("div", { className: "card" });
    const msg = createElement("p", {
      className: "subtitle",
      text: "Standby (0 DB sockets): Click 'Wake & Load Vault' or '+ Seed 5 Demo Ideas' to query AlloyDB Express.",
    });
    card.append(msg);
    if (onWakeClick) {
      const btn = createElement("button", {
        className: "secondary-btn",
        text: "Wake & Load Vault",
      });
      btn.type = "button";
      btn.addEventListener("click", onWakeClick);
      card.append(btn);
    }
    container.replaceChildren(card);
    return;
  }

  if (!ideas || ideas.length === 0) {
    const card = createElement("div", { className: "card" });
    const msg = createElement("p", {
      className: "subtitle compact",
      text: "No sparks stored yet: click '+ Seed 5 Demo Ideas' or add one above.",
    });
    card.append(msg);
    container.replaceChildren(card);
    return;
  }

  const fragment = document.createDocumentFragment();
  ideas.forEach((rawIdea, idx) => {
    const idea = maskIdeaForScreenshot(rawIdea, idx, maskEnabled);
    const row = createElement("div", { className: "idea-row" });

    const body = createElement("div", { className: "idea-body" });
    const title = createElement("strong", { text: idea.title || "" });
    const notes = createElement("p", {
      className: "idea-notes",
      text: idea.notes || "",
    });

    const badges = createElement("div", { className: "meta-badges" });
    const sourceInfo = SOURCE_META[rawIdea.source] || SOURCE_META.web;
    badges.append(
      createElement("span", {
        className: sourceInfo.badgeClass,
        text: sourceInfo.label,
      })
    );

    for (const tag of idea.tags || []) {
      badges.append(
        createElement("span", {
          className: "badge",
          text: `#${tag}`,
        })
      );
    }

    body.append(title, notes, badges);

    const actions = createElement("div", { className: "status-actions" });
    for (const status of IDEA_STATUSES) {
      const isCurrent = rawIdea.status === status;
      const btn = createElement("button", {
        className: isCurrent ? "status-btn current" : "status-btn",
        text: status,
      });
      btn.type = "button";
      btn.dataset.ideaId = String(rawIdea.id || "");
      btn.dataset.status = status;
      btn.setAttribute("aria-pressed", String(isCurrent));
      if (onStatusChange) {
        btn.addEventListener("click", () => {
          onStatusChange(rawIdea.id, status, actions);
        });
      }
      actions.append(btn);
    }

    row.append(body, actions);
    fragment.append(row);
  });

  container.replaceChildren(fragment);
}

export function renderHybridFeed(container, items, { filter = "all" } = {}) {
  if (!container) return;

  const filtered = (items || []).filter((entry) => {
    const actor = entry?.event?.actor;
    const op = entry?.event?.op || "";
    if (filter === "mcp") return actor === "mcp-agent";
    if (filter === "mcp_web") return actor === "mcp-agent" || actor === "web";
    if (filter === "roundtable" || filter === "swarm") {
      return actor === "sandbox-test" || op.startsWith("roundtable_");
    }
    return true;
  });

  if (filtered.length === 0) {
    const empty = createElement("p", {
      className: "subtitle compact",
      text: "No activity recorded for this filter yet.",
    });
    container.replaceChildren(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const entry of filtered.slice(0, 30)) {
    const ev = entry.event;
    const row = createElement("div", { className: "feed-row" });

    const sourceInfo = SOURCE_META[ev.actor] || {
      feedTag: ev.actor || "app",
      feedClass: "",
    };
    const actorBadge = createElement("span", {
      className: sourceInfo.feedClass ? `feed-actor ${sourceInfo.feedClass}` : "feed-actor",
      text: sourceInfo.feedTag,
    });

    const baseOp = OP_LABELS[ev.op] || ev.op;
    const opLabel = ev.ok ? baseOp : `${baseOp} (${ev.error_code || "ERR"})`;
    const opEl = createElement("span", {
      className: ev.ok ? "feed-op" : "feed-op err",
      text: opLabel,
    });

    const latMs = Number(ev.latency_ms || 0);
    const latText = latMs >= 1000 ? `${(latMs / 1000).toFixed(1)}s` : `${latMs}ms`;
    const latEl = createElement("span", { className: "feed-latency", text: latText });

    const tsShort = typeof ev.ts === "string" && ev.ts.length >= 16 ? ev.ts.slice(11, 16) : "";
    const timeEl = createElement("span", { className: "feed-time", text: tsShort });

    row.append(actorBadge, opEl, latEl, timeEl);
    fragment.append(row);
  }

  container.replaceChildren(fragment);
}
