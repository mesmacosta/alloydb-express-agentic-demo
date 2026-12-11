import { maskOverlap, maskRoundtableCard } from "./render.js";

const STAGE_STEPS = Object.freeze([
  { key: "PROPOSE", shortLabel: "1. Propose" },
  { key: "OVERLAP_CHECK", shortLabel: "2. Overlap" },
  { key: "CRITIQUE", shortLabel: "3. Critique" },
  { key: "REFINE_VERDICT", shortLabel: "4. Diff & Verdict" },
]);

const STEP_INDEX = Object.freeze({
  IDLE: -1,
  WAKING_DB: -1,
  PROPOSE: 0,
  OVERLAP_CHECK: 1,
  CRITIQUE: 2,
  REFINE_VERDICT: 3,
});

const STANCE_UI = Object.freeze({
  info: { glyph: "✦", label: "Draft", className: "stance-pill info" },
  promote: { glyph: "✓", label: "Promote", className: "stance-pill promote" },
  pivot: { glyph: "⇄", label: "Pivot", className: "stance-pill pivot" },
  merge: { glyph: "⊕", label: "Merge", className: "stance-pill merge" },
  reject: { glyph: "✕", label: "Reject", className: "stance-pill reject" },
});

const OUTCOME_BANNERS = Object.freeze({
  promote: {
    cls: "outcome-banner win",
    img: "/assets/agents/finale-win.png",
    title: "★ WINNING IDEA · READY FOR VAULT",
  },
  pivot: {
    cls: "outcome-banner win pivot",
    img: "/assets/agents/finale-win.png",
    title: "✦ EVOLVED WIN · PIVOTED FOR VAULT",
  },
  merge: {
    cls: "outcome-banner lose merge",
    img: "/assets/agents/finale-lose.png",
    title: "⊕ DUPLICATE BLOCKED · MERGE WITH VAULT",
  },
  reject: {
    cls: "outcome-banner lose",
    img: "/assets/agents/finale-lose.png",
    title: "✕ IDEA GRAVEYARD · REJECTED",
  },
});

function createEl(tag, { className = "", text = "" } = {}) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function formatEstUsd(micros) {
  const usd = Number(micros || 0) / 1_000_000;
  if (usd <= 0) return "$0.000";
  if (usd < 0.001) return "<$0.001";
  return `$${usd.toFixed(3)}`;
}

function isLosingOutcome(verdict) {
  return verdict === "reject" || verdict === "merge";
}

function resolveAgentAvatar(role, { status, verdict, currentStep }) {
  let pose = "idle";
  if (status === "completed" && verdict) {
    pose = isLosingOutcome(verdict) ? "lose" : "win";
  } else if (status === "running") {
    if (
      (role === "architect" && currentStep === "PROPOSE") ||
      (role === "skeptic" && currentStep === "CRITIQUE") ||
      (role === "scope_cutter" && currentStep === "REFINE_VERDICT")
    ) {
      pose = "action";
    }
  }
  return `/assets/agents/${role}-${pose}.png`;
}

function buildStageRail({ activeIndex, completedMaxIndex, selectedStep, onSelectStep }) {
  const rail = createEl("div", { className: "stage-rail" });
  rail.setAttribute("role", "tablist");
  rail.setAttribute("aria-label", "Roundtable Pipeline Steps");

  STAGE_STEPS.forEach((item, idx) => {
    const isCompleted = idx <= completedMaxIndex;
    const isCurrent = idx === activeIndex;
    const isSelected = selectedStep ? item.key === selectedStep : isCurrent;

    let cls = "stage-pill";
    if (isCompleted) cls += " done";
    if (isCurrent) cls += " active";
    if (isSelected) cls += " selected";

    const btn = createEl("button", { className: cls, text: item.shortLabel });
    btn.type = "button";
    btn.disabled = !isCompleted && !isCurrent;
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", String(isSelected));
    btn.addEventListener("click", () => {
      onSelectStep?.(item.key);
    });
    rail.append(btn);
  });

  return rail;
}

const FIDELITY_META = Object.freeze({
  faithful: { cls: "fidelity-badge faithful", label: "faithful to pitch" },
  heavy_pivot: { cls: "fidelity-badge heavy-pivot", label: "Heavy pivot" },
  drift: { cls: "fidelity-badge drift", label: "Drift warning — review before saving" },
});

function buildOutcomeBanner(run, status, maskEnabled) {
  if (status !== "completed" || !run.verdict) return null;
  const spec = OUTCOME_BANNERS[run.verdict];
  if (!spec) return null;

  const finalTurn = (run.turns || []).find((t) => t.role === "scope_cutter");
  const baseSub = finalTurn?.message || "Roundtable completed in AlloyDB Express SQL.";
  let subtitle = baseSub;
  if (run.verdict === "merge" && run.overlaps?.[0]) {
    const topMatch = maskOverlap(run.overlaps[0], 0, maskEnabled);
    const topPct = Math.round(Number(run.overlaps[0].similarity || 0) * 100);
    subtitle = `Matches "${topMatch.title || "Vault spark"}" (${topPct}%) · ${baseSub}`;
  }

  const banner = createEl("div", { className: spec.cls });
  const img = createEl("img", { className: "outcome-emblem sprite-img" });
  img.src = spec.img;
  img.alt = spec.title;
  img.width = 30;
  img.height = 30;

  const copy = createEl("div", { className: "outcome-copy" });
  copy.append(
    createEl("strong", { className: "outcome-title", text: spec.title }),
    createEl("span", {
      className: "outcome-sub",
      text: subtitle,
    })
  );

  banner.append(img, copy);
  return banner;
}

function buildOverlapsStrip(overlaps, maskEnabled) {
  const box = createEl("div", { className: "overlap-strip" });
  box.append(createEl("span", { className: "overlap-heading", text: "AlloyDB pgvector" }));

  if (!overlaps || overlaps.length === 0) {
    box.append(
      createEl("span", {
        className: "overlap-pill greenfield",
        text: "Greenfield · 0 stored sparks in Vault",
      })
    );
    return box;
  }

  const topSim = Number(overlaps[0]?.similarity || 0);
  if (topSim < 0.65) {
    box.append(
      createEl("span", {
        className: "overlap-pill greenfield",
        text: "Greenfield · No strong Vault overlap",
      })
    );
  }

  overlaps.slice(0, 3).forEach((raw, idx) => {
    const ov = maskOverlap(raw, idx, maskEnabled);
    const pct = Math.round(Number(raw.similarity || 0) * 100);
    let pillCls = "overlap-pill";
    let tierLabel = "related";
    if (pct >= 80) {
      pillCls = "overlap-pill high";
      tierLabel = "duplicate";
    } else if (pct < 65) {
      pillCls = "overlap-pill low";
      tierLabel = "low";
    }
    box.append(
      createEl("span", {
        className: pillCls,
        text: `${pct}% ${tierLabel} · ${ov.title || "Vault spark"}`,
      })
    );
  });

  return box;
}

function buildTagsRow(beforeTags, afterTags) {
  const row = createEl("div", { className: "card-tags-row" });
  const beforeSet = new Set(Array.isArray(beforeTags) ? beforeTags : []);
  const finalTags = Array.isArray(afterTags) ? afterTags : [];

  for (const tag of finalTags) {
    const isNew = beforeSet.size > 0 && !beforeSet.has(tag);
    row.append(
      createEl("span", {
        className: isNew ? "badge tag-added" : "badge",
        text: isNew ? `+#${tag}` : `#${tag}`,
      })
    );
  }
  row.append(createEl("span", { className: "badge tag-roundtable", text: "+#roundtable" }));
  return row;
}

function buildDecisionStrip(turns, { status, verdict, currentStep }) {
  const strip = createEl("div", { className: "decision-strip" });
  const roles = [
    { key: "architect", label: "Architect" },
    { key: "skeptic", label: "Skeptic" },
    { key: "scope_cutter", label: "Scope Cutter" },
  ];

  for (const r of roles) {
    const turn = (turns || []).find((t) => t.role === r.key);
    const tile = createEl("div", { className: "decision-tile" });
    const head = createEl("div", { className: "decision-head" });

    const idGroup = createEl("div", { className: "decision-agent-id" });
    const avatar = createEl("img", { className: "decision-avatar sprite-img" });
    avatar.src = resolveAgentAvatar(r.key, { status, verdict, currentStep });
    avatar.alt = r.label;
    avatar.width = 20;
    avatar.height = 20;
    idGroup.append(avatar, createEl("strong", { text: r.label }));
    head.append(idGroup);

    if (turn) {
      const meta = STANCE_UI[turn.stance] || STANCE_UI.info;
      head.append(
        createEl("span", {
          className: meta.className,
          text: `${meta.glyph} ${meta.label}`,
        })
      );
      tile.append(
        head,
        createEl("p", { className: "decision-msg", text: turn.message || "" })
      );
    } else {
      head.append(createEl("span", { className: "stance-pill pending", text: "Pending" }));
      tile.append(
        head,
        createEl("p", { className: "decision-msg muted", text: "Waiting for SQL turn..." })
      );
    }
    strip.append(tile);
  }

  return strip;
}

function buildCardFooter(run, { status, isPromoting, onPromote, onViewVault }) {
  const footer = createEl("div", { className: "idea-card-footer" });
  const summaryLeft = createEl("div", { className: "card-footer-meta" });
  const lose = status === "completed" && isLosingOutcome(run.verdict);

  if (run.verdict) {
    const vMeta = STANCE_UI[run.verdict] || STANCE_UI.promote;
    summaryLeft.append(
      createEl("span", {
        className: vMeta.className,
        text: `Verdict: ${vMeta.glyph} ${vMeta.label}`,
      })
    );
  }
  const summaryText =
    status === "idle" && !run.verdict
      ? `${formatEstUsd(0)} est · Ready for 3 SQL LLM turns`
      : `${formatEstUsd(run.estUsdMicros)} est · ${run.llmCalls || 0} SQL LLM turns`;
  summaryLeft.append(createEl("span", { className: "cost-pill", text: summaryText }));

  const actionsWrap = createEl("div", { className: "footer-actions" });

  if (status === "completed" && run.verdict === "merge" && onViewVault) {
    const viewVaultBtn = createEl("button", {
      className: "secondary-btn compact-btn",
      text: "View in Vault",
    });
    viewVaultBtn.type = "button";
    viewVaultBtn.addEventListener("click", () => onViewVault?.());
    actionsWrap.append(viewVaultBtn);
  }

  const hasDiff =
    run.beforeCard &&
    run.currentCard &&
    (run.beforeCard.title !== run.currentCard.title ||
      run.beforeCard.notes !== run.currentCard.notes);
  if (
    status === "completed" &&
    !lose &&
    hasDiff &&
    !run.promotedIdeaId
  ) {
    const keepArchBtn = createEl("button", {
      className: "secondary-btn compact-btn",
      text: "Keep Architect Draft",
    });
    keepArchBtn.type = "button";
    keepArchBtn.disabled = isPromoting || Boolean(run.isReplay);
    keepArchBtn.title = run.isReplay
      ? "Available on live AlloyDB runs"
      : "Save Architect's Before card instead of Scope Cutter's After card";
    keepArchBtn.addEventListener("click", () => {
      if (run.runId && !run.promotedIdeaId && !run.isReplay) {
        onPromote?.(run.runId, "architect");
      }
    });
    actionsWrap.append(keepArchBtn);
  }

  let btnClass = lose ? "secondary-btn graveyard-override-btn" : "primary compact-btn win-promote-btn";
  let btnLabel = lose ? "Override & Save Anyway" : "Promote to Vault";
  if (isPromoting) {
    btnLabel = "Promoting...";
  } else if (run.promotedIdeaId) {
    btnClass = "secondary-btn promoted-btn";
    btnLabel = lose ? "Saved via Override ✓" : "Promoted to Vault ✓";
  }

  const promoteBtn = createEl("button", { className: btnClass, text: btnLabel });
  promoteBtn.type = "button";
  promoteBtn.disabled =
    isPromoting || Boolean(run.promotedIdeaId) || Boolean(run.isReplay) || status !== "completed";
  if (run.isReplay) {
    promoteBtn.title = "Available on live AlloyDB runs";
  } else if (status === "idle") {
    promoteBtn.title = "Run a Roundtable to promote the refined spark";
  } else if (lose) {
    promoteBtn.title = "Rejected by Roundtable — click only if you want to override";
  }
  promoteBtn.addEventListener("click", () => {
    if (run.runId && !run.promotedIdeaId && !run.isReplay) {
      onPromote?.(run.runId, "after");
    }
  });

  actionsWrap.append(promoteBtn);
  footer.append(summaryLeft, actionsWrap);
  return footer;
}

export function createIdeaCardController({ container, onPromote, onReplayFallback, onViewVault }) {
  function render(
    snapshot,
    {
      maskEnabled = false,
      selectedStep = null,
      onSelectStep = null,
      isPromoting = false,
    } = {}
  ) {
    if (!container) return;

    const run = snapshot || {};
    const turns = Array.isArray(run.turns) ? run.turns : [];
    const currentStep = run.step || "IDLE";
    const status = run.status || "idle";
    const activeIndex = STEP_INDEX[currentStep] ?? -1;
    const completedMaxIndex = turns.reduce((maxIdx, t) => {
      const idx = STEP_INDEX[t.step] ?? -1;
      return Math.max(maxIdx, idx);
    }, activeIndex);

    const inspectedStep = selectedStep || currentStep;
    const inspectedIndex = STEP_INDEX[inspectedStep] ?? activeIndex;
    const isInspectingEarlier = Boolean(selectedStep && selectedStep !== currentStep);

    let wrapperCls = "idea-card-inner";
    if (status === "running" && currentStep === "REFINE_VERDICT") {
      wrapperCls += " turn-slashing";
    } else if (status === "completed" && run.verdict) {
      wrapperCls += isLosingOutcome(run.verdict) ? " outcome-lose" : " outcome-win";
    }
    const wrapper = createEl("div", { className: wrapperCls });

    // Header row: title + replay/step inspection badge
    const header = createEl("div", { className: "idea-card-header" });
    const titleGroup = createEl("div", { className: "idea-card-title-group" });
    titleGroup.append(createEl("h2", { text: "Evolving Idea Card" }));
    if (run.isReplay) {
      titleGroup.append(createEl("span", { className: "mode-badge replay", text: "REPLAY · $0" }));
    } else if (status === "running") {
      titleGroup.append(createEl("span", { className: "mode-badge live", text: "LIVE SQL" }));
    } else if (status === "completed") {
      const isLose = isLosingOutcome(run.verdict);
      titleGroup.append(
        createEl("span", {
          className: isLose ? "mode-badge lose" : "mode-badge done",
          text: isLose ? "GRAVEYARD" : "COMPLETED",
        })
      );
    }
    header.append(titleGroup);

    if (isInspectingEarlier) {
      const backBtn = createEl("button", { className: "secondary-btn compact-step-btn", text: "Back to latest" });
      backBtn.type = "button";
      backBtn.addEventListener("click", () => onSelectStep?.(null));
      header.append(backBtn);
    }
    wrapper.append(header);

    // 4-step clickable stage rail
    wrapper.append(
      buildStageRail({
        activeIndex,
        completedMaxIndex,
        selectedStep,
        onSelectStep,
      })
    );

    // Outcome celebration / graveyard stamp on completion
    const outcomeBanner = buildOutcomeBanner(run, status, maskEnabled);
    if (outcomeBanner) {
      wrapper.append(outcomeBanner);
    }

    // Typed error / budget banner if present
    if (run.errorCode) {
      const errBox = createEl("div", { className: "inline-run-alert" });
      errBox.append(
        createEl("div", {
          className: "inline-run-alert-text",
          text: `${run.errorCode}: ${run.errorMessage || "Roundtable halted safely."}`,
        })
      );
      const replayBtn = createEl("button", { className: "secondary-btn", text: "Replay Demo" });
      replayBtn.type = "button";
      replayBtn.addEventListener("click", () => onReplayFallback?.());
      errBox.append(replayBtn);
      wrapper.append(errBox);
    }

    // Idle state before any run or starter selected
    if (currentStep === "IDLE" && !run.beforeCard && !run.currentCard) {
      const emptyBox = createEl("div", { className: "idea-empty-state" });
      emptyBox.append(
        createEl("strong", {
          text: run.starter?.title || "Pick a starter idea above to start the Roundtable.",
        }),
        createEl("p", {
          className: "subtitle",
          text:
            run.starter?.notes ||
            "Architect drafts in SQL -> AlloyDB pgvector finds overlaps -> Skeptic challenges bloat -> Scope Cutter promotes or sends to the Idea Graveyard.",
        })
      );
      if (Array.isArray(run.starter?.tags) && run.starter.tags.length > 0) {
        emptyBox.append(buildTagsRow(null, run.starter.tags));
      }
      wrapper.append(
        emptyBox,
        buildDecisionStrip([], { status: "idle", verdict: null, currentStep: "IDLE" }),
        buildCardFooter(run, { status: "idle", isPromoting, onPromote })
      );
      container.replaceChildren(wrapper);
      return;
    }

    // Waking preamble state before Turn 1 finishes
    if (currentStep === "WAKING_DB" && !run.beforeCard) {
      const wakeBox = createEl("div", { className: "idea-wake-state" });
      wakeBox.append(
        createEl("strong", { text: run.starter?.title || "Connecting to AlloyDB Express..." }),
        createEl("p", {
          className: "subtitle",
          text: "Waking AlloyDB Express instance from $0 scale-to-zero and preparing Architect prompt...",
        })
      );
      wrapper.append(
        wakeBox,
        buildDecisionStrip([], { status: "running", verdict: null, currentStep: "WAKING_DB" }),
        buildCardFooter(run, { status: "running", isPromoting, onPromote })
      );
      container.replaceChildren(wrapper);
      return;
    }

    // Overlap strip visible once OVERLAP_CHECK has run (or inspected >= Step 2)
    if (inspectedIndex >= 1 || (run.overlaps && run.overlaps.length > 0)) {
      wrapper.append(buildOverlapsStrip(run.overlaps, maskEnabled));
    }

    // Main Card Body: Diff view in Step 4 (or when inspecting REFINE_VERDICT), draft view otherwise
    const inspectedTurn = turns.find((t) => t.step === inspectedStep);
    const rawBefore = maskRoundtableCard(run.beforeCard || run.starter, maskEnabled);
    const rawAfter = maskRoundtableCard(
      inspectedTurn?.cardSnapshot || run.currentCard || run.beforeCard || run.starter,
      maskEnabled
    );
    const showDiff =
      (inspectedStep === "REFINE_VERDICT" || (status === "completed" && !isInspectingEarlier)) &&
      run.beforeCard &&
      run.currentCard &&
      (run.beforeCard.title !== run.currentCard.title || run.beforeCard.notes !== run.currentCard.notes);

    const cardBody = createEl("div", { className: "idea-evolution-box" });

    const starterTitle = String(run.starter?.title || "").trim();
    const beforeTitle = String(run.beforeCard?.title || "").trim();
    const afterTitle = String(run.currentCard?.title || "").trim();
    if (
      starterTitle &&
      (starterTitle.toLowerCase() !== beforeTitle.toLowerCase() ||
        starterTitle.toLowerCase() !== afterTitle.toLowerCase())
    ) {
      cardBody.append(
        createEl("div", {
          className: "original-pitch-bar",
          text: `Original pitch: ${maskEnabled ? "[masked starter pitch]" : starterTitle}`,
        })
      );
    }

    if (showDiff) {
      const titleDiff = createEl("div", { className: "diff-title-row" });
      if (rawBefore.title !== rawAfter.title) {
        titleDiff.append(
          createEl("span", { className: "diff-old-inline", text: rawBefore.title }),
          createEl("span", { className: "diff-arrow", text: "→" })
        );
      }
      titleDiff.append(
        createEl("strong", {
          className: isLosingOutcome(run.verdict) ? "diff-new-title lose" : "diff-new-title",
          text: rawAfter.title || "",
        })
      );

      const notesDiff = createEl("div", { className: "diff-notes-grid" });
      const beforeBlock = createEl("div", { className: "diff-block before" });
      beforeBlock.append(
        createEl("span", { className: "diff-label", text: "Before (Architect)" }),
        createEl("p", { text: rawBefore.notes || "" })
      );
      const afterBlock = createEl("div", {
        className: isLosingOutcome(run.verdict) ? "diff-block after lose" : "diff-block after",
      });
      afterBlock.append(
        createEl("span", { className: "diff-label", text: "After (Scope Cutter)" }),
        createEl("p", { text: rawAfter.notes || "" })
      );
      notesDiff.append(beforeBlock, afterBlock);

      cardBody.append(titleDiff, notesDiff, buildTagsRow(rawBefore.tags, rawAfter.tags));
    } else {
      cardBody.append(
        createEl("strong", { className: "draft-title", text: rawAfter?.title || "" }),
        createEl("p", { className: "draft-notes", text: rawAfter?.notes || "" }),
        buildTagsRow(null, rawAfter?.tags)
      );
      if (status === "completed" && run.verdict === "promote") {
        cardBody.append(createEl("span", { className: "approved-pill", text: "Approved as drafted" }));
      }
    }

    if (
      status === "completed" &&
      (run.verdict === "promote" || run.verdict === "pivot") &&
      run.fidelity
    ) {
      const fMeta = FIDELITY_META[run.fidelity.band];
      if (fMeta) {
        const pct = Number(run.fidelity.pct || 0);
        const badgeText =
          run.fidelity.band === "drift"
            ? `⚠ ${pct}% fidelity · ${fMeta.label}`
            : run.fidelity.band === "heavy_pivot"
            ? `${pct}% fidelity · ${fMeta.label}`
            : `${pct}% ${fMeta.label}`;
        cardBody.append(createEl("span", { className: fMeta.cls, text: badgeText }));
      }
    }

    wrapper.append(cardBody);

    // 3-Agent Decision Strip
    wrapper.append(buildDecisionStrip(turns, { status, verdict: run.verdict, currentStep }));

    // Footer: verdict/spend summary + Promote/Override action
    wrapper.append(buildCardFooter(run, { status, isPromoting, onPromote, onViewVault }));

    container.replaceChildren(wrapper);
  }

  return { render };
}
