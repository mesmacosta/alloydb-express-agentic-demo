import { maskIdeaForScreenshot } from "./render.js";

const SVG_NS = "http://www.w3.org/2000/svg";

const SAMPLE_CONSTELLATION = Object.freeze({
  updatedAt: "2026-12-10T00:00:00.000Z",
  totalCount: 5,
  truncated: false,
  nodeCount: 5,
  isSample: true,
  nodes: [
    {
      id: "sample-1",
      title: "Branch-per-PR Agent Sandbox",
      status: "prototyping",
      source: "web",
      tags: ["agents", "postgres"],
      x: 0.22,
      y: 0.74,
    },
    {
      id: "sample-2",
      title: "MCP Long-Term Agent Memory",
      status: "shipped",
      source: "mcp-agent",
      tags: ["mcp", "pgvector"],
      x: 0.42,
      y: 0.56,
    },
    {
      id: "sample-3",
      title: "In-Database Multi-Agent Idea Critic",
      status: "seed",
      source: "web",
      tags: ["agents", "alloydb", "pgvector"],
      x: 0.24,
      y: 0.28,
    },
    {
      id: "sample-4",
      title: "Zero-Wake Quota Telemetry",
      status: "shipped",
      source: "mcp-agent",
      tags: ["observability", "finops"],
      x: 0.78,
      y: 0.7,
    },
    {
      id: "sample-5",
      title: "BigQuery Partition Auditor",
      status: "seed",
      source: "web",
      tags: ["finops", "sql"],
      x: 0.76,
      y: 0.3,
    },
  ],
  edges: [
    { a: "sample-1", b: "sample-2", similarity: 0.86 },
    { a: "sample-1", b: "sample-3", similarity: 0.81 },
    { a: "sample-2", b: "sample-3", similarity: 0.78 },
    { a: "sample-4", b: "sample-5", similarity: 0.83 },
  ],
});

function svgEl(tag, attrs = {}, text = "") {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  if (text) el.textContent = text;
  return el;
}

function buildDotGridDefs() {
  const defs = svgEl("defs");
  const pattern = svgEl("pattern", {
    id: "map-dot-grid",
    width: 24,
    height: 24,
    patternUnits: "userSpaceOnUse",
  });
  pattern.append(svgEl("circle", { cx: 12, cy: 12, r: 1, class: "constell-bg-dot" }));
  defs.append(pattern);
  return defs;
}

function updateInspector(inspectorEl, constellation, selectedId, maskEnabled) {
  if (!inspectorEl) return;
  const nodes = constellation?.nodes || [];
  if (!nodes.length) {
    inspectorEl.textContent = "Click + Seed 5 Demo Ideas or save sparks in Vault to map semantic neighbors.";
    return;
  }

  const idx = nodes.findIndex((n) => n.id === selectedId);
  const targetIdx = idx === -1 ? 0 : idx;
  const rawNode = nodes[targetIdx];
  const node = maskIdeaForScreenshot(rawNode, targetIdx, maskEnabled);

  const neighborEdges = (constellation?.edges || [])
    .filter((e) => e.a === rawNode.id || e.b === rawNode.id)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, 3);

  const titleEl = document.createElement("strong");
  titleEl.textContent = node.title || "(untitled)";

  const detail = document.createElement("span");
  const nbrSummary = neighborEdges.length
    ? neighborEdges
        .map((e) => {
          const otherId = e.a === rawNode.id ? e.b : e.a;
          const otherIdx = nodes.findIndex((n) => n.id === otherId);
          const otherTitle =
            otherIdx >= 0
              ? maskIdeaForScreenshot(nodes[otherIdx], otherIdx, maskEnabled).title
              : otherId.slice(0, 8);
          return `${otherTitle} (${Math.round(e.similarity * 100)}%)`;
        })
        .join(" · ")
    : "No neighbors >= 50%";

  detail.textContent = ` · ${rawNode.status} · Nearest: ${nbrSummary}`;
  inspectorEl.replaceChildren(titleEl, detail);
}

/**
 * Renders the axis-free Semantic Memory Map in light editorial SVG pills (`viewBox="0 0 640 310"`).
 */
export function renderConstellation(
  svgContainerEl,
  inspectorEl,
  metaBadgeEl,
  guidanceEl,
  constellation,
  { maskEnabled = false, pulsingIds = new Set(), selectedId = null, onSelect = null } = {}
) {
  if (!svgContainerEl) return;

  const liveCount = constellation?.nodeCount ?? (constellation?.nodes?.length || 0);
  const usingSample = liveCount === 0;
  const data = usingSample ? SAMPLE_CONSTELLATION : constellation;
  const nodes = data.nodes || [];
  const edges = data.edges || [];
  const nodeCount = data.nodeCount ?? nodes.length;
  const totalCount = data.totalCount ?? nodeCount;

  if (metaBadgeEl) {
    if (usingSample) {
      metaBadgeEl.textContent = "Sample Preview · 0 DB sockets";
    } else if (data.truncated) {
      metaBadgeEl.textContent = `${nodeCount} of ${totalCount} sparks`;
    } else {
      metaBadgeEl.textContent = `${nodeCount} live ${nodeCount === 1 ? "spark" : "sparks"}`;
    }
  }

  if (guidanceEl) {
    if (usingSample) {
      guidanceEl.textContent =
        "Previewing sample clusters (0 DB sockets). Click \"+ Seed 5 Demo Ideas\" to store real pgvector embeddings.";
      guidanceEl.classList.remove("hidden");
    } else if (nodeCount < 3) {
      guidanceEl.textContent = "Add at least 3 stored sparks to reveal 2D similarity links.";
      guidanceEl.classList.remove("hidden");
    } else {
      guidanceEl.textContent = "";
      guidanceEl.classList.add("hidden");
    }
  }

  const width = 640;
  const height = 310;
  const pillH = 26;
  const padX = 76;
  const padY = 38;
  const innerW = width - padX * 2;
  const innerH = height - padY * 2;

  const svg = svgEl("svg", {
    viewBox: `0 0 ${width} ${height}`,
    class: "constell-svg",
    role: "img",
    "aria-label": "Semantic Memory Map",
  });
  svg.append(buildDotGridDefs());
  svg.append(svgEl("rect", { x: 0, y: 0, width, height, fill: "url(#map-dot-grid)" }));

  // Compute clamped pill bounding boxes so no text ever clips off the edges
  const boxesById = new Map();
  nodes.forEach((rawNode, idx) => {
    const masked = maskIdeaForScreenshot(rawNode, idx, maskEnabled);
    const shortTitle =
      (masked.title || "").length > 22
        ? `${masked.title.slice(0, 21)}…`
        : masked.title || "";
    const pillW = Math.min(204, Math.max(100, Math.round(32 + shortTitle.length * 6.5)));
    const targetCx = padX + (rawNode.x ?? 0.5) * innerW;
    const targetCy = padY + (1 - (rawNode.y ?? 0.5)) * innerH;
    const rx = Math.max(12, Math.min(width - pillW - 12, targetCx - pillW / 2));
    const ry = Math.max(14, Math.min(height - pillH - 14, targetCy - pillH / 2));
    boxesById.set(rawNode.id, {
      rx,
      ry,
      pillW,
      pillH,
      cx: rx + pillW / 2,
      cy: ry + pillH / 2,
      shortTitle,
    });
  });

  for (const edge of edges) {
    const b1 = boxesById.get(edge.a);
    const b2 = boxesById.get(edge.b);
    if (!b1 || !b2) continue;

    svg.append(
      svgEl("line", {
        x1: b1.cx.toFixed(1),
        y1: b1.cy.toFixed(1),
        x2: b2.cx.toFixed(1),
        y2: b2.cy.toFixed(1),
        class: edge.similarity >= 0.72 ? "constell-edge-strong" : "constell-edge",
      })
    );

    const mx = (b1.cx + b2.cx) / 2;
    const my = (b1.cy + b2.cy) / 2;
    svg.append(
      svgEl("rect", {
        x: (mx - 16).toFixed(1),
        y: (my - 9).toFixed(1),
        width: 32,
        height: 17,
        rx: 8,
        class: "constell-edge-pill",
      }),
      svgEl(
        "text",
        {
          x: mx.toFixed(1),
          y: (my + 3).toFixed(1),
          class: "constell-edge-pct",
          "text-anchor": "middle",
        },
        `${Math.round(edge.similarity * 100)}%`
      )
    );
  }

  nodes.forEach((rawNode, idx) => {
    const node = maskIdeaForScreenshot(rawNode, idx, maskEnabled);
    const box = boxesById.get(rawNode.id);
    const isSelected = rawNode.id === selectedId || (!selectedId && idx === 0);
    const isPulsing = pulsingIds.has(rawNode.id);
    const statusClass = `status-${rawNode.status || "seed"}`;

    const group = svgEl("g", {
      class: `constell-node ${statusClass}${isSelected ? " selected" : ""}${isPulsing ? " pulsing" : ""}`,
      tabindex: "0",
      role: "button",
      "aria-label": `${node.title} (${rawNode.status})`,
    });

    const pulseCircle = svgEl("circle", {
      cx: (box.rx + 14).toFixed(1),
      cy: box.cy.toFixed(1),
      r: 8,
      class: "constell-pulse",
    });
    const card = svgEl("rect", {
      x: box.rx.toFixed(1),
      y: box.ry.toFixed(1),
      width: box.pillW,
      height: box.pillH,
      rx: 13,
      class: "constell-card",
    });
    const dot = svgEl("circle", {
      cx: (box.rx + 14).toFixed(1),
      cy: box.cy.toFixed(1),
      r: 4.5,
      class: "constell-node-dot",
    });
    const label = svgEl(
      "text",
      {
        x: (box.rx + 24).toFixed(1),
        y: (box.cy + 3.8).toFixed(1),
        class: "constell-node-label",
      },
      box.shortTitle
    );

    const triggerSelect = () => {
      for (const nodeGroup of svg.querySelectorAll(".constell-node.selected")) {
        nodeGroup.classList.remove("selected");
      }
      group.classList.add("selected");
      updateInspector(inspectorEl, data, rawNode.id, maskEnabled);
      if (onSelect) onSelect(rawNode.id);
    };

    group.addEventListener("mouseenter", triggerSelect);
    group.addEventListener("focus", triggerSelect);
    group.addEventListener("click", triggerSelect);
    group.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        triggerSelect();
      }
    });

    group.append(pulseCircle, card, dot, label);
    svg.append(group);
  });

  svgContainerEl.replaceChildren(svg);
  updateInspector(inspectorEl, data, selectedId, maskEnabled);
}
