"""Bounded `.local/activity.jsonl` reader and pure quota/spend/status math."""

from __future__ import annotations

import calendar
import json
import os
import stat
from datetime import UTC, datetime, timedelta
from pathlib import Path
from statistics import median
from typing import Any

from observability.config import (
    LAG_FUSION_WINDOW_S,
    MAX_ACTIVITY_READ_BYTES,
    MAX_ACTIVITY_TABLE_ROWS,
    VERTEX_EMBED_RATE_PER_1K_CHARS,
)
from observability.models import ComputeStatus, PanelResult, parse_iso_utc

_ALLOWED_ACTORS = frozenset({"web", "mcp-agent", "sandbox-test"})
_ALLOWED_OPS = frozenset(
    {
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
    }
)


def _decode_v1_line(raw_line: str) -> dict[str, Any] | None:
    line = raw_line.strip()
    if not line:
        return None
    try:
        obj = json.loads(line)
    except json.JSONDecodeError:
        return None
    if not isinstance(obj, dict):
        return None
    if obj.get("v") != 1:
        return None
    actor = obj.get("actor")
    op = obj.get("op")
    ts_raw = obj.get("ts")
    if actor not in _ALLOWED_ACTORS or op not in _ALLOWED_OPS or not isinstance(ts_raw, str):
        return None
    try:
        ts_dt = parse_iso_utc(ts_raw)
    except ValueError:
        return None

    return {
        "v": 1,
        "ts": ts_raw,
        "ts_dt": ts_dt,
        "actor": actor,
        "op": op,
        "ok": bool(obj.get("ok")),
        "latency_ms": max(0, int(obj.get("latency_ms") or 0)),
        "woke_from_sleep": bool(obj.get("woke_from_sleep")),
        "embedding_calls": max(0, int(obj.get("embedding_calls") or 0)),
        "embedding_chars": max(0, int(obj.get("embedding_chars") or 0)),
        "llm_calls": max(0, int(obj.get("llm_calls") or 0)),
        "llm_est_usd_micros": max(0, int(obj.get("llm_est_usd_micros") or 0)),
        "result_count": max(0, int(obj.get("result_count") or 0)),
        "top_similarity": (
            float(obj["top_similarity"]) if obj.get("top_similarity") is not None else None
        ),
        "control_similarity": (
            float(obj["control_similarity"])
            if obj.get("control_similarity") is not None
            else None
        ),
        "connect_ms": int(obj["connect_ms"]) if obj.get("connect_ms") is not None else None,
        "insert_embed_ms": (
            int(obj["insert_embed_ms"]) if obj.get("insert_embed_ms") is not None else None
        ),
        "vector_search_ms": (
            int(obj["vector_search_ms"]) if obj.get("vector_search_ms") is not None else None
        ),
        "error_code": str(obj["error_code"]) if obj.get("error_code") is not None else None,
    }


def read_activity_log(
    path: Path,
    now_utc: datetime,
    max_bytes: int = MAX_ACTIVITY_READ_BYTES,
) -> PanelResult[dict[str, Any]]:
    """Reads up to 5 MB trailing slice of `.local/activity.jsonl` safely without DB calls."""
    ts_now = now_utc.astimezone(UTC)
    month_start = ts_now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)

    empty_summary: dict[str, Any] = {
        "exists": False,
        "setup_hint": "Run `npm --prefix ideavault run test:sandbox` to record local timings.",
        "mtd_embedding_chars": 0,
        "mtd_llm_calls": 0,
        "mtd_llm_est_usd": 0.0,
        "actor_counts": {"web": 0, "mcp-agent": 0, "sandbox-test": 0},
        "cold_wake_latencies": [],
        "warm_latencies": [],
        "latest_ok_ts": None,
        "latest_sandbox_summary": None,
        "recent_events": [],
        "skipped_lines": 0,
    }

    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return PanelResult(ok=True, data=empty_summary)
    except OSError as exc:
        return PanelResult(
            ok=False,
            error_code="LOG_STAT_ERROR",
            scrubbed_hint=f"Unable to inspect activity log ({type(exc).__name__}).",
        )

    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        return PanelResult(
            ok=False,
            error_code="LOG_SYMLINK_REFUSED",
            scrubbed_hint="Refused symlinked or non-regular .local/activity.jsonl file.",
        )

    truncated = False
    open_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, open_flags)
    except OSError as exc:
        return PanelResult(
            ok=False,
            error_code="LOG_OPEN_ERROR",
            scrubbed_hint=f"Unable to open .local/activity.jsonl ({type(exc).__name__}).",
        )

    valid_events: list[dict[str, Any]] = []
    skipped_lines = 0
    with os.fdopen(fd, "rb") as handle:
        size = st.st_size
        if size > max_bytes:
            handle.seek(size - max_bytes)
            handle.readline()  # Discard partial leading line after seek.
            truncated = True

        for raw_bytes in handle:
            line_text = raw_bytes.decode("utf-8", errors="replace")
            if not line_text.strip():
                continue
            ev = _decode_v1_line(line_text)
            if ev is None:
                skipped_lines += 1
            else:
                valid_events.append(ev)

    actor_counts = {"web": 0, "mcp-agent": 0, "sandbox-test": 0}
    mtd_embedding_chars = 0
    mtd_llm_calls = 0
    mtd_llm_est_usd_micros = 0
    cold_wake_latencies: list[int] = []
    warm_latencies: list[int] = []
    latest_ok_ts: datetime | None = None
    latest_sandbox_summary: dict[str, Any] | None = None

    for ev in valid_events:
        actor = ev["actor"]
        actor_counts[actor] = actor_counts.get(actor, 0) + 1

        if ev["op"] == "sandbox_summary":
            latest_sandbox_summary = ev
            continue

        if ev["ts_dt"] >= month_start:
            mtd_embedding_chars += ev["embedding_chars"]
            mtd_llm_calls += ev["llm_calls"]
            mtd_llm_est_usd_micros += ev["llm_est_usd_micros"]

        if ev["op"] == "roundtable_run":
            continue

        if ev["op"] == "roundtable_llm":
            if ev["ok"] and (latest_ok_ts is None or ev["ts_dt"] > latest_ok_ts):
                latest_ok_ts = ev["ts_dt"]
            continue

        if ev["op"] == "swarm_run":
            if (ev["ok"] or ev["connect_ms"] is not None) and (
                latest_ok_ts is None or ev["ts_dt"] > latest_ok_ts
            ):
                latest_ok_ts = ev["ts_dt"]
            if ev["ok"]:
                if ev["woke_from_sleep"]:
                    if ev["connect_ms"] is not None:
                        cold_wake_latencies.append(ev["connect_ms"])
                elif ev["vector_search_ms"] is not None:
                    warm_latencies.append(ev["vector_search_ms"])
            continue

        if ev["ok"]:
            if latest_ok_ts is None or ev["ts_dt"] > latest_ok_ts:
                latest_ok_ts = ev["ts_dt"]
            if ev["woke_from_sleep"]:
                cold_wake_latencies.append(ev["latency_ms"])
            else:
                warm_latencies.append(ev["latency_ms"])

    recent_events = list(reversed(valid_events[-MAX_ACTIVITY_TABLE_ROWS:]))

    return PanelResult(
        ok=True,
        truncated=truncated,
        data={
            "exists": True,
            "setup_hint": None,
            "mtd_embedding_chars": mtd_embedding_chars,
            "mtd_llm_calls": mtd_llm_calls,
            "mtd_llm_est_usd": mtd_llm_est_usd_micros / 1_000_000.0,
            "actor_counts": actor_counts,
            "cold_wake_latencies": cold_wake_latencies,
            "warm_latencies": warm_latencies,
            "latest_ok_ts": latest_ok_ts,
            "latest_sandbox_summary": latest_sandbox_summary,
            "recent_events": recent_events,
            "skipped_lines": skipped_lines,
        },
    )


def summarize_latencies(values: list[int]) -> tuple[int | None, int | None, int]:
    """Returns `(median_ms, latest_ms, count)`."""
    if not values:
        return None, None, 0
    return round(median(values)), values[-1], len(values)


def compute_mtd_cu_hours(points: list[tuple[datetime, float]], month_start_utc: datetime) -> float:
    """Computes MTD CU-hours from 60s Monitoring samples strictly after `month_start_utc`."""
    return sum(max(val, 0.0) for ts, val in points if ts > month_start_utc) / 60.0


def compute_mtd_storage_gb_months(
    points: list[tuple[datetime, float]], now_utc: datetime
) -> float:
    """Computes discrete hourly GB-months against decimal 1e9 GB over existing hours only."""
    ts_now = now_utc.astimezone(UTC)
    month_start = ts_now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    total_month_hours = calendar.monthrange(ts_now.year, ts_now.month)[1] * 24
    if total_month_hours <= 0:
        return 0.0
    hourly_bytes = [max(val, 0.0) for ts, val in points if ts > month_start]
    if not hourly_bytes:
        return 0.0
    return sum(hourly_bytes) / (1_000_000_000.0 * total_month_hours)


def compute_vertex_spend_usd(total_chars: int) -> float:
    """Computes Vertex AI `text-embedding-005` online spend at `$0.000025 / 1,000 chars`."""
    return max(0, total_chars) / 1000.0 * VERTEX_EMBED_RATE_PER_1K_CHARS


def format_vertex_spend(spend_usd: float) -> str:
    """Formats Vertex AI USD spend clearly without misleading sub-cent phrasing."""
    if spend_usd <= 0.0:
        return "$0.000"
    if spend_usd < 0.001:
        return "< $0.001"
    return f"${spend_usd:.4f}"


def compute_idle_countdown_s(latest_ok_ts: datetime | None, now_utc: datetime) -> int | None:
    """Returns remaining estimated seconds until 15-minute idle scale-to-zero, if active."""
    if latest_ok_ts is None:
        return None
    elapsed_s = (now_utc.astimezone(UTC) - latest_ok_ts.astimezone(UTC)).total_seconds()
    if 0 <= elapsed_s < 900:
        return max(0, 900 - int(elapsed_s))
    return None


def slice_sparkline_series(
    points: list[tuple[datetime, float]],
    now_utc: datetime,
    window_minutes: int = 1440,
    columns: int = 48,
) -> tuple[float, ...]:
    """Builds fixed-window minute grid with 0.0 gap-fill and per-bucket `max` downsampling."""
    end_min = now_utc.astimezone(UTC).replace(second=0, microsecond=0)
    start_min = end_min - timedelta(minutes=window_minutes - 1)
    by_slot: dict[int, float] = {}

    for ts, val in points:
        ts_min = ts.astimezone(UTC).replace(second=0, microsecond=0)
        slot = int((ts_min - start_min).total_seconds() // 60)
        if 0 <= slot < window_minutes:
            by_slot[slot] = max(val, 0.0)

    bucket_size = max(1, window_minutes // columns)
    buckets: list[float] = []
    for col in range(columns):
        lo = col * bucket_size
        hi = window_minutes if col == columns - 1 else min(window_minutes, (col + 1) * bucket_size)
        peak = max((by_slot.get(i, 0.0) for i in range(lo, hi)), default=0.0)
        buckets.append(peak)
    return tuple(buckets)


def reconcile_compute_status(
    cluster_res: PanelResult[dict[str, Any]],
    instance_res: PanelResult[dict[str, Any]],
    vcpus_res: PanelResult[list[tuple[datetime, float]]],
    activity_res: PanelResult[dict[str, Any]],
    now_utc: datetime,
    cpu_count: int = 1,
) -> tuple[ComputeStatus, str, str]:
    """Total 6-branch operational state machine separating run-state from monthly quota."""
    ts_now = now_utc.astimezone(UTC)

    # Branch 1: Cluster or Instance deleted (`404`)
    if cluster_res.error_code == 404 or instance_res.error_code == 404:
        return (
            ComputeStatus.DESTROYED,
            "DESTROYED · $0.00/hr",
            "Cluster deleted (v1beta 404)",
        )

    latest_ok_ts: datetime | None = None
    if activity_res.ok and activity_res.data:
        latest_ok_ts = activity_res.data.get("latest_ok_ts")

    local_age_s: float | None = (
        (ts_now - latest_ok_ts.astimezone(UTC)).total_seconds() if latest_ok_ts else None
    )

    points = vcpus_res.data if vcpus_res.data else []
    latest_ts, latest_val = points[-1] if points else (None, None)
    sample_age_s: float | None = (
        (ts_now - latest_ts.astimezone(UTC)).total_seconds() if latest_ts else None
    )

    # Branch 2: Recent `ok == True` local DB op within lag window overriding 0/missing/stale metrics
    recent_local_active = local_age_s is not None and 0 <= local_age_s < LAG_FUSION_WINDOW_S
    monitoring_behind_local = (
        not vcpus_res.ok
        or latest_val is None
        or latest_val <= 0.0
        or (sample_age_s is not None and sample_age_s > 600)
    )
    if recent_local_active and monitoring_behind_local:
        return (
            ComputeStatus.ACTIVE_LAGGING,
            "ACTIVE · Local <3m ago",
            f"Last op {int(local_age_s)}s ago (lag)",
        )

    # Branch 3: Cloud Monitoring error without fresh local override
    if not vcpus_res.ok:
        hint = vcpus_res.scrubbed_hint or "Monitoring v3 unavailable"
        return ComputeStatus.UNKNOWN, "UNKNOWN · No GCP metrics", hint

    # Branch 4: No datapoints published yet
    if not points or latest_ts is None or latest_val is None or sample_age_s is None:
        return (
            ComputeStatus.PENDING,
            "PENDING · No metrics yet",
            "Waiting (1–3m GCP lag)",
        )

    # Branch 5: Latest Monitoring datapoint older than 10 minutes
    if sample_age_s > 600:
        return (
            ComputeStatus.STALE,
            "STALE · Sample >10m old",
            f"{latest_val:g} vCPU ({int(sample_age_s // 60)}m ago)",
        )

    # Branch 6: Fresh datapoint (<= 10m old)
    if latest_val > 0.0:
        vcpu_label = f"{max(cpu_count, round(latest_val))} vCPU"
        countdown = compute_idle_countdown_s(latest_ok_ts, ts_now)
        sub = (
            f"Est. ~{countdown // 60:02d}:{countdown % 60:02d} to pause"
            if countdown is not None
            else f"Sample age {max(0, int(sample_age_s))}s"
        )
        return ComputeStatus.ACTIVE, f"ACTIVE · {vcpu_label}", sub

    return (
        ComputeStatus.PAUSED,
        "PAUSED · 0 vCPU · $0.00/hr",
        f"Idle pause ({max(0, int(sample_age_s))}s ago)",
    )
