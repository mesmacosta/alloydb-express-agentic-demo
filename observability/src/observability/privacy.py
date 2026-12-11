"""Data-layer placeholder masking, hint scrubbing, and fail-closed SVG leak detection."""

from __future__ import annotations

import html
import re
from datetime import UTC
from pathlib import Path
from typing import Any

from observability.activity import (
    compute_idle_countdown_s,
    compute_mtd_cu_hours,
    compute_mtd_storage_gb_months,
    compute_vertex_spend_usd,
    format_vertex_spend,
    reconcile_compute_status,
    slice_sparkline_series,
    summarize_latencies,
)
from observability.config import FREE_CU_HOURS_LIMIT, FREE_STORAGE_GB_LIMIT
from observability.models import (
    AppConfig,
    ComputeStatus,
    DashboardViewModel,
    RawSnapshot,
)

ACTOR_LABELS: dict[str, str] = {
    "web": "Web UI",
    "mcp-agent": "IDE Agent (MCP)",
    "sandbox-test": "Sandbox Test (ephemeral)",
}

_XML_TAG_RE = re.compile(r"<[^>]+>")

SECRET_DETECTORS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("GCP billing account ID", re.compile(r"\b0[0-9A-F]{5}-[0-9A-F]{6}-[0-9A-F]{6}\b", re.IGNORECASE)),
    ("Google API key", re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b")),
    ("Google OAuth token", re.compile(r"\bya29\.[0-9A-Za-z_-]{20,}\b")),
    ("Private key PEM block", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    ("GCP SA private_key_id", re.compile(r'"private_key_id"\s*:\s*"[0-9a-f]{20,}"')),
    (
        "AlloyDB Express Public DNS UUID",
        re.compile(
            r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
            r"\.[a-z0-9-]+\.alloydb\.s\.cloud\.goog",
            re.IGNORECASE,
        ),
    ),
)


class SecretLeakDetectedError(RuntimeError):
    """Raised before writing disk output if redacted content contains sensitive literals."""


def scrub_text(
    raw_text: str | None,
    sensitive_literals: tuple[str, ...],
    home_dir: Path | str | None = None,
    username: str | None = None,
) -> str | None:
    """Replaces local paths, sensitive config literals, and credential patterns in free text."""
    if not raw_text:
        return raw_text
    cleaned = str(raw_text)
    if home_dir:
        home_str = str(home_dir)
        if home_str:
            cleaned = cleaned.replace(home_str, "<home>")
    if username:
        for path_marker in (f"/Users/{username}", f"/home/{username}"):
            cleaned = cleaned.replace(path_marker, "<home>")
    for literal in sensitive_literals:
        if literal:
            cleaned = cleaned.replace(literal, "<redacted>")
    for _label, pattern in SECRET_DETECTORS:
        cleaned = pattern.sub("<redacted-secret>", cleaned)
    return cleaned


def mask_snapshot(
    raw: RawSnapshot,
    masked: bool,
    config: AppConfig,
    home_dir: Path | str | None = None,
    username: str | None = None,
) -> DashboardViewModel:
    """Applies data-layer placeholder masking and prepares presentation metrics."""
    resolved_home = Path.home() if home_dir is None else home_dir

    project_display = "<your-project-id>" if masked else config.project_id
    project_number_display = "<project-number>" if masked else config.expected_project_number
    account_display = (
        "<your-account>" if masked else (config.expected_account or "<adc-default-account>")
    )
    region_display = config.region
    cluster_display = "<your-express-cluster>" if masked else config.cluster_id
    instance_display = "<your-express-primary>" if masked else config.instance_id

    cpu_count = 1
    if raw.instance.data and raw.instance.data.get("cpuCount"):
        cpu_count = max(1, int(raw.instance.data["cpuCount"]))

    status, headline, subline = reconcile_compute_status(
        raw.cluster,
        raw.instance,
        raw.vcpus,
        raw.activity,
        raw.fetched_at_utc,
        cpu_count=cpu_count,
    )

    month_start = raw.fetched_at_utc.astimezone(UTC).replace(
        day=1, hour=0, minute=0, second=0, microsecond=0
    )

    vcpus_points = raw.vcpus.data if raw.vcpus.data else []
    mtd_cu_hours = (
        compute_mtd_cu_hours(vcpus_points, month_start) if raw.vcpus.data is not None else None
    )
    compute_overage = mtd_cu_hours is not None and mtd_cu_hours >= FREE_CU_HOURS_LIMIT

    storage_points = raw.storage.data if raw.storage.data else []
    latest_storage_mib = (
        max(storage_points[-1][1], 0.0) / 1_048_576.0 if storage_points else None
    )
    mtd_storage_gb_mo = (
        compute_mtd_storage_gb_months(storage_points, raw.fetched_at_utc)
        if raw.storage.data is not None
        else None
    )
    storage_overage = (
        mtd_storage_gb_mo is not None and mtd_storage_gb_mo >= FREE_STORAGE_GB_LIMIT
    )

    latest_sample_utc = vcpus_points[-1][0] if vcpus_points else None
    latest_sample_age_s = (
        max(0, int((raw.fetched_at_utc - latest_sample_utc).total_seconds()))
        if latest_sample_utc
        else None
    )
    sparkline_buckets = slice_sparkline_series(
        vcpus_points, raw.fetched_at_utc, window_minutes=1440, columns=48
    )

    act_data = raw.activity.data or {}
    mtd_chars = int(act_data.get("mtd_embedding_chars") or 0)
    mtd_llm_calls = int(act_data.get("mtd_llm_calls") or 0)
    mtd_llm_est_usd = float(act_data.get("mtd_llm_est_usd") or 0.0)
    mtd_spend = compute_vertex_spend_usd(mtd_chars) + mtd_llm_est_usd
    idle_countdown_s = compute_idle_countdown_s(act_data.get("latest_ok_ts"), raw.fetched_at_utc)

    cold_med, cold_lat, cold_cnt = summarize_latencies(
        list(act_data.get("cold_wake_latencies") or [])
    )
    warm_med, warm_lat, warm_cnt = summarize_latencies(list(act_data.get("warm_latencies") or []))

    raw_actor_counts = act_data.get("actor_counts") or {}
    actor_counts = {
        ACTOR_LABELS[k]: int(raw_actor_counts.get(k, 0)) for k in ("web", "mcp-agent", "sandbox-test")
    }

    recent_mapped: list[dict[str, Any]] = []
    for ev in act_data.get("recent_events") or []:
        recent_mapped.append(
            {
                **ev,
                "actor_label": ACTOR_LABELS.get(ev.get("actor", ""), ev.get("actor", "")),
            }
        )

    panel_badges: dict[str, dict[str, Any]] = {}
    for name, res in (
        ("cluster", raw.cluster),
        ("instance", raw.instance),
        ("vcpus", raw.vcpus),
        ("storage", raw.storage),
        ("activity", raw.activity),
    ):
        panel_badges[name] = {
            "ok": res.ok,
            "stale": res.stale,
            "truncated": res.truncated,
            "error_code": res.error_code,
            "hint": scrub_text(
                res.scrubbed_hint,
                config.sensitive_literals,
                resolved_home,
                username=username,
            ),
        }

    return DashboardViewModel(
        fetched_at_utc=raw.fetched_at_utc,
        masked=masked,
        project_display=project_display,
        project_number_display=project_number_display,
        account_display=account_display,
        region_display=region_display,
        cluster_display=cluster_display,
        instance_display=instance_display,
        compute_status=status,
        compute_headline=headline,
        compute_subline=subline,
        cpu_count=cpu_count,
        mtd_cu_hours=mtd_cu_hours,
        compute_overage=compute_overage,
        latest_storage_mib=latest_storage_mib,
        mtd_storage_gb_months=mtd_storage_gb_mo,
        storage_overage=storage_overage,
        mtd_embedding_chars=mtd_chars,
        mtd_vertex_spend_usd=mtd_spend,
        vertex_spend_display=format_vertex_spend(mtd_spend),
        mtd_llm_calls=mtd_llm_calls,
        mtd_llm_est_usd=mtd_llm_est_usd,
        idle_countdown_s=idle_countdown_s,
        latest_sample_age_s=latest_sample_age_s,
        latest_sample_utc=latest_sample_utc,
        sparkline_buckets=sparkline_buckets,
        sparkline_window_minutes=1440,
        database_version=(raw.cluster.data or {}).get("databaseVersion") if raw.cluster.data else None,
        control_plane_state=(
            (raw.cluster.data or {}).get("state")
            or (raw.instance.data or {}).get("state")
            or ("DESTROYED" if status == ComputeStatus.DESTROYED else None)
        ),
        require_connectors=(raw.instance.data or {}).get("requireConnectors")
        if raw.instance.data
        else None,
        ssl_mode=(raw.instance.data or {}).get("sslMode") if raw.instance.data else None,
        cold_wake_median_ms=cold_med,
        cold_wake_latest_ms=cold_lat,
        cold_wake_count=cold_cnt,
        warm_median_ms=warm_med,
        warm_latest_ms=warm_lat,
        warm_count=warm_cnt,
        actor_counts=actor_counts,
        sandbox_summary=act_data.get("latest_sandbox_summary"),
        recent_events=tuple(recent_mapped),
        skipped_lines=int(act_data.get("skipped_lines") or 0),
        panel_badges=panel_badges,
    )


def assert_no_leaks(
    text: str,
    sensitive_literals: tuple[str, ...],
    home_dir: Path | str | None = None,
    username: str | None = None,
) -> None:
    """Verifies neither raw output nor XML-stripped text contains `.env` literals or secrets."""
    stripped = html.unescape(_XML_TAG_RE.sub("", text)).replace("\u00a0", " ")
    surfaces = (text, stripped)

    for surface in surfaces:
        for literal in sensitive_literals:
            if len(literal) >= 6 and literal in surface:
                raise SecretLeakDetectedError(
                    "Export aborted: detected configured sensitive literal in rendered output."
                )
        if home_dir:
            home_str = str(home_dir)
            if home_str and home_str in surface:
                raise SecretLeakDetectedError(
                    "Export aborted: detected local HOME directory path in rendered output."
                )
        if username:
            for path_marker in (f"/Users/{username}", f"/home/{username}"):
                if path_marker in surface:
                    raise SecretLeakDetectedError(
                        "Export aborted: detected local OS home path in rendered output."
                    )
            if len(username) >= 6 and username in surface:
                raise SecretLeakDetectedError(
                    "Export aborted: detected local OS username in rendered output."
                )
        for label, pattern in SECRET_DETECTORS:
            if pattern.search(surface):
                raise SecretLeakDetectedError(
                    f"Export aborted: matched secret pattern ({label}) in rendered output."
                )


__all__ = [
    "ACTOR_LABELS",
    "SECRET_DETECTORS",
    "SecretLeakDetectedError",
    "assert_no_leaks",
    "mask_snapshot",
    "scrub_text",
]
