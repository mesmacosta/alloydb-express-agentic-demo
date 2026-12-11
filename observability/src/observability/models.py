"""Core domain models and operational status enum for observability."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime
from enum import Enum
from pathlib import Path
from typing import Any, Generic, TypeVar

T = TypeVar("T")


def parse_iso_utc(raw: str) -> datetime:
    """Parses an ISO-8601 timestamp string and normalizes it to timezone-aware UTC."""
    normalized = raw[:-1] + "+00:00" if raw.endswith("Z") else raw
    dt = datetime.fromisoformat(normalized)
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


class ComputeStatus(str, Enum):
    """Operational run-state of the monitored AlloyDB Express instance."""

    DESTROYED = "DESTROYED"
    ACTIVE_LAGGING = "ACTIVE_LAGGING"
    UNKNOWN = "UNKNOWN"
    PENDING = "PENDING"
    STALE = "STALE"
    ACTIVE = "ACTIVE"
    PAUSED = "PAUSED"


@dataclass(frozen=True, slots=True)
class AppConfig:
    """Validated non-DB configuration and leak-gate literals."""

    repo_root: Path
    project_id: str
    expected_project_number: str
    expected_account: str | None
    region: str
    cluster_id: str
    instance_id: str
    activity_log_path: Path
    screenshots_dir: Path
    sensitive_literals: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class PanelResult(Generic[T]):
    """Outcome wrapper supporting per-panel degraded and stale-while-revalidate states."""

    ok: bool
    data: T | None = None
    stale: bool = False
    error_code: str | int | None = None
    scrubbed_hint: str | None = None
    truncated: bool = False


@dataclass(frozen=True, slots=True)
class RawSnapshot:
    """Unredacted snapshot collected from GCP REST APIs and local `.local/activity.jsonl`."""

    fetched_at_utc: datetime
    cluster: PanelResult[dict[str, Any]]
    instance: PanelResult[dict[str, Any]]
    vcpus: PanelResult[list[tuple[datetime, float]]]
    storage: PanelResult[list[tuple[datetime, float]]]
    activity: PanelResult[dict[str, Any]]


@dataclass(frozen=True, slots=True)
class DashboardViewModel:
    """Presentation-ready, redaction-aware dashboard view model."""

    fetched_at_utc: datetime
    masked: bool
    project_display: str
    project_number_display: str
    account_display: str
    region_display: str
    cluster_display: str
    instance_display: str
    compute_status: ComputeStatus
    compute_headline: str
    compute_subline: str
    cpu_count: int
    mtd_cu_hours: float | None
    compute_overage: bool
    latest_storage_mib: float | None
    mtd_storage_gb_months: float | None
    storage_overage: bool
    mtd_embedding_chars: int
    mtd_vertex_spend_usd: float
    vertex_spend_display: str
    idle_countdown_s: int | None
    latest_sample_age_s: int | None
    latest_sample_utc: datetime | None
    sparkline_buckets: tuple[float, ...]
    sparkline_window_minutes: int
    database_version: str | None
    control_plane_state: str | None
    require_connectors: bool | None
    ssl_mode: str | None
    cold_wake_median_ms: int | None
    cold_wake_latest_ms: int | None
    cold_wake_count: int
    warm_median_ms: int | None
    warm_latest_ms: int | None
    warm_count: int
    actor_counts: dict[str, int]
    sandbox_summary: dict[str, Any] | None
    recent_events: tuple[dict[str, Any], ...]
    skipped_lines: int
    panel_badges: dict[str, dict[str, Any]]
    mtd_llm_calls: int = 0
    mtd_llm_est_usd: float = 0.0
