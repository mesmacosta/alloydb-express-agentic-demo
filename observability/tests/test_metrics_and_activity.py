"""Tests for JSONL telemetry reader, quota math, state machine, and sparkline slicing."""

from __future__ import annotations

import json
import os
import subprocess
from datetime import UTC, datetime, timedelta
from pathlib import Path

from observability.activity import (
    compute_idle_countdown_s,
    compute_mtd_cu_hours,
    compute_mtd_storage_gb_months,
    compute_vertex_spend_usd,
    format_vertex_spend,
    read_activity_log,
    reconcile_compute_status,
    slice_sparkline_series,
)
from observability.models import ComputeStatus, PanelResult

REPO_ROOT = Path(__file__).resolve().parents[2]


def test_compute_mtd_cu_hours_strict_boundary() -> None:
    month_start = datetime(2026, 12, 1, 0, 0, tzinfo=UTC)
    points = [
        (datetime(2026, 12, 1, 0, 0, tzinfo=UTC), 1.0),  # Excluded: prior month's last minute
        (datetime(2026, 12, 1, 0, 1, tzinfo=UTC), 1.0),
        (datetime(2026, 12, 1, 0, 2, tzinfo=UTC), 0.5),
        (datetime(2026, 12, 1, 0, 3, tzinfo=UTC), 0.0),
    ]
    assert compute_mtd_cu_hours(points, month_start) == (1.0 + 0.5) / 60.0


def test_storage_mtd_avoids_ephemeral_348x_overcount() -> None:
    # 2 hourly points of 700_000_000 bytes late on Dec 29 in a 31-day month (744h)
    now_utc = datetime(2026, 12, 29, 12, 0, tzinfo=UTC)
    points = [
        (datetime(2026, 12, 29, 10, 0, tzinfo=UTC), 700_000_000.0),
        (datetime(2026, 12, 29, 11, 0, tzinfo=UTC), 700_000_000.0),
    ]
    gb_mo = compute_mtd_storage_gb_months(points, now_utc)
    expected = (2 * 700_000_000.0) / (1_000_000_000.0 * 744)
    assert abs(gb_mo - expected) < 1e-12
    assert gb_mo < 0.01  # Not ~0.68 from mean * elapsed_hours!
    assert compute_mtd_storage_gb_months([], now_utc) == 0.0


def test_vertex_pricing_and_formatting() -> None:
    assert compute_vertex_spend_usd(662) == 662 / 1000.0 * 0.000025
    assert format_vertex_spend(0.0) == "$0.000"
    assert format_vertex_spend(0.00001655) == "< $0.001"
    assert format_vertex_spend(0.00875) == "$0.0088"


def test_reconcile_compute_status_covers_all_states_and_ignores_failed_local_ops() -> None:
    now_utc = datetime(2026, 12, 10, 12, 0, tzinfo=UTC)
    ok_cluster = PanelResult(ok=True, data={"state": "READY"})
    ok_inst = PanelResult(ok=True, data={"state": "READY", "cpuCount": 1})
    paused_act = PanelResult(ok=True, data={"latest_ok_ts": None})

    # 1. DESTROYED
    destroyed = PanelResult(ok=False, error_code=404)
    assert reconcile_compute_status(destroyed, ok_inst, PanelResult(ok=True, data=[(now_utc, 0.0)]), paused_act, now_utc)[0] == ComputeStatus.DESTROYED

    # 2. ACTIVE_LAGGING when latest ok local op < 180s ago and vcpus == 0
    recent_ok = PanelResult(ok=True, data={"latest_ok_ts": now_utc - timedelta(seconds=60)})
    assert reconcile_compute_status(ok_cluster, ok_inst, PanelResult(ok=True, data=[(now_utc - timedelta(seconds=90), 0.0)]), recent_ok, now_utc)[0] == ComputeStatus.ACTIVE_LAGGING

    # Failed local ops never set latest_ok_ts, so ECONNREFUSED does not fake ACTIVE_LAGGING
    assert reconcile_compute_status(ok_cluster, ok_inst, PanelResult(ok=True, data=[(now_utc - timedelta(seconds=30), 0.0)]), paused_act, now_utc)[0] == ComputeStatus.PAUSED

    # 3. UNKNOWN when Monitoring errors without recent ok local op
    err_vcpus = PanelResult(ok=False, error_code="OFFLINE")
    assert reconcile_compute_status(ok_cluster, ok_inst, err_vcpus, paused_act, now_utc)[0] == ComputeStatus.UNKNOWN

    # 4. PENDING when Monitoring ok with empty samples
    assert reconcile_compute_status(ok_cluster, ok_inst, PanelResult(ok=True, data=[]), paused_act, now_utc)[0] == ComputeStatus.PENDING

    # 5. STALE when latest sample > 10m old (even if vcpus > 0)
    stale_pts = [(now_utc - timedelta(minutes=12), 1.0)]
    assert reconcile_compute_status(ok_cluster, ok_inst, PanelResult(ok=True, data=stale_pts), paused_act, now_utc)[0] == ComputeStatus.STALE

    # 6. ACTIVE & PAUSED
    active_pts = [(now_utc - timedelta(minutes=2), 1.0)]
    assert reconcile_compute_status(ok_cluster, ok_inst, PanelResult(ok=True, data=active_pts), recent_ok, now_utc)[0] == ComputeStatus.ACTIVE
    assert compute_idle_countdown_s(now_utc - timedelta(seconds=60), now_utc) == 840
    assert compute_idle_countdown_s(now_utc - timedelta(minutes=20), now_utc) is None


def test_sparkline_slicing_fills_gaps_and_uses_bucket_max() -> None:
    now_utc = datetime(2026, 12, 10, 12, 0, tzinfo=UTC)
    pts = [
        (now_utc - timedelta(minutes=5), 1.0),
        (now_utc - timedelta(minutes=1), 0.0),
    ]
    buckets = slice_sparkline_series(pts, now_utc, window_minutes=1440, columns=48)
    assert len(buckets) == 48
    assert buckets[-1] == 1.0
    assert all(b == 0.0 for b in buckets[:-1])


def test_activity_reader_parses_node_fixture_handles_corruption_and_prevents_double_count(tmp_path: Path) -> None:
    # Generate real v1 JSONL records using Node's activity-log.js (`buildActivityEvent`)
    log_path = tmp_path / "activity.jsonl"
    script = (
        "import fs from 'node:fs';"
        f"import {{ buildActivityEvent }} from '{(REPO_ROOT / 'ideavault/src/activity-log.js').as_posix()}';"
        "const ev1 = buildActivityEvent({ ts: '2026-12-10T11:50:00Z', actor: 'sandbox-test', op: 'create_idea', ok: true, latency_ms: 4200, woke_from_sleep: true, embedding_calls: 1, embedding_chars: 170, result_count: 1 });"
        "const ev2 = buildActivityEvent({ ts: '2026-12-10T11:51:00Z', actor: 'sandbox-test', op: 'search_related', ok: true, latency_ms: 210, woke_from_sleep: false, embedding_calls: 1, embedding_chars: 492, result_count: 2, top_similarity: 0.761 });"
        "const sum = buildActivityEvent({ ts: '2026-12-10T11:52:00Z', actor: 'sandbox-test', op: 'sandbox_summary', ok: true, latency_ms: 4500, woke_from_sleep: true, embedding_calls: 0, embedding_chars: 0, result_count: 2, top_similarity: 0.761, control_similarity: 0.451, connect_ms: 4200, insert_embed_ms: 900, vector_search_ms: 210 });"
        "const priorMonth = buildActivityEvent({ ts: '2026-11-30T23:59:00Z', actor: 'web', op: 'create_idea', ok: true, latency_ms: 100, embedding_calls: 1, embedding_chars: 500, result_count: 1 });"
        "const failedOp = buildActivityEvent({ ts: '2026-12-10T11:53:00Z', actor: 'web', op: 'ping', ok: false, latency_ms: 2, embedding_calls: 0, embedding_chars: 0, error_code: 'ECONNREFUSED' });"
        f"fs.writeFileSync({json.dumps(str(log_path))}, [JSON.stringify(ev1), JSON.stringify(ev2), JSON.stringify(sum), JSON.stringify(priorMonth), JSON.stringify(failedOp), '{{corrupt-json', JSON.stringify({{v: 2, actor: 'web', op: 'ping', ts: '2026-12-10T00:00:00Z'}}) ].join('\\n') + '\\n');"
    )
    proc = subprocess.run(["node", "--input-type=module", "-e", script], capture_output=True, text=True, check=True)
    assert proc.returncode == 0

    now_utc = datetime(2026, 12, 10, 12, 0, tzinfo=UTC)
    res = read_activity_log(log_path, now_utc)
    assert res.ok is True and res.data is not None
    assert res.data["mtd_embedding_chars"] == 170 + 492  # Excludes Nov event & sandbox_summary
    assert res.data["skipped_lines"] == 2
    assert res.data["latest_sandbox_summary"]["control_similarity"] == 0.451
    assert res.data["latest_ok_ts"] == datetime(2026, 12, 10, 11, 51, tzinfo=UTC)  # Ignores failed ECONNREFUSED

    # Tail truncation > max_bytes skips partial leading line
    res_trunc = read_activity_log(log_path, now_utc, max_bytes=350)
    assert res_trunc.ok is True and res_trunc.truncated is True
    assert os.stat(log_path).st_size > 350


def test_activity_reader_handles_extended_ops_swarm_latencies_and_failed_month_spend(tmp_path: Path) -> None:
    log_path = tmp_path / "activity.jsonl"
    script = (
        "import fs from 'node:fs';"
        f"import {{ buildActivityEvent }} from '{(REPO_ROOT / 'ideavault/src/activity-log.js').as_posix()}';"
        "const events = ["
        "buildActivityEvent({ ts: '2026-11-30T23:59:00Z', actor: 'web', op: 'create_idea', ok: false, latency_ms: 90, embedding_calls: 1, embedding_chars: 900, error_code: '57014' }),"
        "buildActivityEvent({ ts: '2026-12-10T11:45:00Z', actor: 'mcp-agent', op: 'update_status', ok: true, latency_ms: 15, result_count: 1 }),"
        "buildActivityEvent({ ts: '2026-12-10T11:46:00Z', actor: 'mcp-agent', op: 'list_ideas', ok: true, latency_ms: 12, result_count: 5 }),"
        "buildActivityEvent({ ts: '2026-12-10T11:47:00Z', actor: 'web', op: 'search_related', ok: false, latency_ms: 400, embedding_calls: 1, embedding_chars: 250, error_code: '57014' }),"
        "buildActivityEvent({ ts: '2026-12-10T11:48:00Z', actor: 'sandbox-test', op: 'swarm_run', ok: true, latency_ms: 14500, woke_from_sleep: true, connect_ms: 14500, vector_search_ms: 11, embedding_calls: 4, embedding_chars: 320, result_count: 24 }),"
        "buildActivityEvent({ ts: '2026-12-10T11:49:00Z', actor: 'sandbox-test', op: 'swarm_run', ok: true, latency_ms: 19, woke_from_sleep: false, connect_ms: 18, vector_search_ms: 9, embedding_calls: 0, embedding_chars: 0, result_count: 32 }),"
        "buildActivityEvent({ ts: '2026-12-10T11:55:00Z', actor: 'sandbox-test', op: 'swarm_run', ok: false, latency_ms: 12000, woke_from_sleep: true, connect_ms: 12000, embedding_calls: 0, embedding_chars: 0, result_count: 0, error_code: 'STOPPED' })"
        "];"
        f"fs.writeFileSync({json.dumps(str(log_path))}, events.map((e) => JSON.stringify(e)).join('\\n') + '\\n');"
    )
    subprocess.run(["node", "--input-type=module", "-e", script], capture_output=True, text=True, check=True)

    now_utc = datetime(2026, 12, 10, 12, 0, tzinfo=UTC)
    res = read_activity_log(log_path, now_utc)
    assert res.ok is True and res.data is not None
    assert res.data["skipped_lines"] == 0
    # Counts current-month failed search_related (250) + cold swarm (320), excludes Nov failed (900)
    assert res.data["mtd_embedding_chars"] == 250 + 320
    # Cold & warm latencies draw from swarm connect_ms / vector_search_ms (never stopped or batch totals)
    assert res.data["cold_wake_latencies"] == [14500]
    assert res.data["warm_latencies"] == [15, 12, 9]
    # Stopped swarm that touched AlloyDB (connect_ms=12000) still advances latest_ok_ts
    assert res.data["latest_ok_ts"] == datetime(2026, 12, 10, 11, 55, tzinfo=UTC)


def test_activity_reader_parses_roundtable_ops_isolates_llm_latency_and_sums_mtd_usd(
    tmp_path: Path,
) -> None:
    log_path = tmp_path / "activity.jsonl"
    script = (
        "import fs from 'node:fs';"
        f"import {{ buildActivityEvent }} from '{(REPO_ROOT / 'ideavault/src/activity-log.js').as_posix()}';"
        "const events = ["
        "buildActivityEvent({ ts: '2026-11-30T23:59:00Z', actor: 'web', op: 'roundtable_llm', ok: true, latency_ms: 950, llm_calls: 1, llm_est_usd_micros: 3400, result_count: 1 }),"
        "buildActivityEvent({ ts: '2026-12-10T11:40:00Z', actor: 'web', op: 'ping', ok: true, latency_ms: 14, result_count: 5 }),"
        "buildActivityEvent({ ts: '2026-12-10T11:45:00Z', actor: 'web', op: 'roundtable_run', ok: true, latency_ms: 0 }),"
        "buildActivityEvent({ ts: '2026-12-10T11:46:00Z', actor: 'web', op: 'roundtable_llm', ok: true, latency_ms: 1850, llm_calls: 1, llm_est_usd_micros: 3400, result_count: 1 }),"
        "buildActivityEvent({ ts: '2026-12-10T11:47:00Z', actor: 'sandbox-test', op: 'swarm_run', ok: true, latency_ms: 16, woke_from_sleep: false, connect_ms: 12, vector_search_ms: 8 })"
        "];"
        f"fs.writeFileSync({json.dumps(str(log_path))}, events.map((e) => JSON.stringify(e)).join('\\n') + '\\n');"
    )
    subprocess.run(["node", "--input-type=module", "-e", script], capture_output=True, text=True, check=True)

    now_utc = datetime(2026, 12, 10, 12, 0, tzinfo=UTC)
    res = read_activity_log(log_path, now_utc)
    assert res.ok is True and res.data is not None
    assert res.data["skipped_lines"] == 0
    assert res.data["mtd_llm_calls"] == 1
    assert abs(res.data["mtd_llm_est_usd"] - 0.0034) < 1e-9
    # ai.generate latency (1850ms) stays excluded from SQL cold/warm latency buckets
    assert res.data["cold_wake_latencies"] == []
    assert res.data["warm_latencies"] == [14, 8]
    # swarm_run advancing latest_ok_ts after ping, whereas standalone roundtable_run does not
    assert res.data["latest_ok_ts"] == datetime(2026, 12, 10, 11, 47, tzinfo=UTC)

    # Standalone roundtable_run alone leaves latest_ok_ts unset
    run_only_path = tmp_path / "run_only.jsonl"
    run_only_script = (
        "import fs from 'node:fs';"
        f"import {{ buildActivityEvent }} from '{(REPO_ROOT / 'ideavault/src/activity-log.js').as_posix()}';"
        "const ev = buildActivityEvent({ ts: '2026-12-10T11:50:00Z', actor: 'web', op: 'roundtable_run', ok: true, latency_ms: 0 });"
        f"fs.writeFileSync({json.dumps(str(run_only_path))}, JSON.stringify(ev) + '\\n');"
    )
    subprocess.run(["node", "--input-type=module", "-e", run_only_script], capture_output=True, text=True, check=True)
    run_only = read_activity_log(run_only_path, now_utc)
    assert run_only.data is not None
    assert run_only.data["latest_ok_ts"] is None
