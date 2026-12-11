"""Tests for placeholder masking, XML-stripped SVG leak gating, and `0600` file export."""

from __future__ import annotations

import os
import stat
from datetime import UTC, datetime
from pathlib import Path

import pytest

from observability.config import load_config
from observability.models import AppConfig, PanelResult, RawSnapshot
from observability.render import (
    SecretLeakDetectedError,
    assert_no_leaks,
    export_masked_svg,
    mask_snapshot,
)


def _cfg(tmp_path: Path) -> AppConfig:
    return AppConfig(
        repo_root=tmp_path,
        project_id="synthetic-proj-123456",
        expected_project_number="999999999999",
        expected_account="synthetic-user@example.com",
        region="us-west1",
        cluster_id="synthetic-cluster",
        instance_id="synthetic-primary",
        activity_log_path=tmp_path / ".local" / "activity.jsonl",
        screenshots_dir=tmp_path / ".local" / "screenshots",
        sensitive_literals=(
            "synthetic-proj-123456",
            "synthetic-user@example.com",
            "synthetic-cluster",
            "synthetic-primary",
            "999999999999",
        ),
    )


def _sample_raw(hint: str | None = None) -> RawSnapshot:
    now_utc = datetime(2026, 12, 10, 12, 0, tzinfo=UTC)
    return RawSnapshot(
        fetched_at_utc=now_utc,
        cluster=PanelResult(ok=True, data={"state": "READY", "databaseVersion": "POSTGRES_18"}),
        instance=PanelResult(
            ok=True,
            data={"state": "READY", "cpuCount": 1, "requireConnectors": True, "sslMode": "ENCRYPTED_ONLY"},
        ),
        vcpus=PanelResult(ok=True, data=[(now_utc, 0.0)], scrubbed_hint=hint),
        storage=PanelResult(ok=True, data=[(now_utc, 73_400_320.0)]),
        activity=PanelResult(
            ok=True,
            data={
                "exists": True,
                "mtd_embedding_chars": 662,
                "actor_counts": {"web": 0, "mcp-agent": 0, "sandbox-test": 2},
                "cold_wake_latencies": [4100],
                "warm_latencies": [220],
                "latest_ok_ts": None,
                "latest_sandbox_summary": {
                    "top_similarity": 0.761,
                    "control_similarity": 0.451,
                    "connect_ms": 1335,
                    "insert_embed_ms": 28249,
                    "vector_search_ms": 283,
                },
                "recent_events": [
                    {
                        "ts": "2026-12-10T11:58:00Z",
                        "actor": "sandbox-test",
                        "op": "search_related",
                        "ok": True,
                        "latency_ms": 220,
                        "embedding_chars": 170,
                        "top_similarity": 0.761,
                    }
                ],
                "skipped_lines": 0,
            },
        ),
    )


def test_mask_snapshot_redacts_identifiers_and_error_hints(tmp_path: Path) -> None:
    cfg = _cfg(tmp_path)
    raw = _sample_raw(hint="Error touching /Users/alice and synthetic-proj-123456")

    masked_vm = mask_snapshot(raw, masked=True, config=cfg, home_dir="/Users/alice", username="alice")
    assert masked_vm.project_display == "<your-project-id>"
    assert masked_vm.cluster_display == "<your-express-cluster>"
    assert masked_vm.instance_display == "<your-express-primary>"
    assert "synthetic-proj-123456" not in (masked_vm.panel_badges["vcpus"]["hint"] or "")
    assert "/Users/alice" not in (masked_vm.panel_badges["vcpus"]["hint"] or "")

    unmasked_vm = mask_snapshot(raw, masked=False, config=cfg, home_dir="/Users/alice", username="alice")
    assert unmasked_vm.project_display == "synthetic-proj-123456"
    # Hints remain scrubbed even unmasked
    assert "synthetic-proj-123456" not in (unmasked_vm.panel_badges["vcpus"]["hint"] or "")


def test_assert_no_leaks_catches_tspan_and_nbsp_without_short_username_false_positives() -> None:
    svg_with_split = '<svg><text><tspan>AIza</tspan><tspan>Sy' + ("A" * 33) + "</tspan>&#160;end</text></svg>"
    with pytest.raises(SecretLeakDetectedError, match="Google API key"):
        assert_no_leaks(svg_with_split, ("synthetic-proj-123456",), home_dir="/Users/dev", username="dev")

    svg_split_proj = "<svg><text><tspan>synthetic-</tspan><tspan>proj-123456</tspan></text></svg>"
    with pytest.raises(SecretLeakDetectedError, match="sensitive literal"):
        assert_no_leaks(svg_split_proj, ("synthetic-proj-123456",))

    # Short username ("dev", "user") in ordinary UI prose must NOT block export, while /Users/dev DOES
    clean_ui = "<svg><text>Developer Mode&#160;User Free Tier</text></svg>"
    assert_no_leaks(clean_ui, ("synthetic-proj-123456",), home_dir="/Users/dev", username="dev")

    with pytest.raises(SecretLeakDetectedError, match="HOME"):
        assert_no_leaks("<svg><text>/Users/dev/.env</text></svg>", (), home_dir="/Users/dev", username="dev")


def test_export_masked_svg_creates_0600_files_with_collision_suffix_and_fail_closed(tmp_path: Path) -> None:
    cfg = _cfg(tmp_path)
    raw = _sample_raw()

    rel1 = export_masked_svg(raw, cfg, home_dir="/Users/longtestuser", username="longtestuser")
    rel2 = export_masked_svg(raw, cfg, home_dir="/Users/longtestuser", username="longtestuser")

    assert rel1 != rel2
    full1 = tmp_path / rel1
    full2 = tmp_path / rel2
    assert full1.exists() and full2.exists()
    assert stat.S_IMODE(os.stat(tmp_path / ".local" / "screenshots").st_mode) == 0o700
    assert stat.S_IMODE(os.stat(full1).st_mode) == 0o600
    content = full1.read_text(encoding="utf-8")
    assert "synthetic-proj-123456" not in content
    assert "&lt;your-project-id&gt;" in content

    # Fail-closed before writing if sensitive literal appears in unmasked output region (e.g. pg version)
    leaked_raw = RawSnapshot(
        fetched_at_utc=raw.fetched_at_utc,
        cluster=PanelResult(ok=True, data={"state": "READY", "databaseVersion": "synthetic-proj-123456"}),
        instance=raw.instance,
        vcpus=raw.vcpus,
        storage=raw.storage,
        activity=raw.activity,
    )
    existing_before = set((tmp_path / ".local" / "screenshots").iterdir())
    with pytest.raises(SecretLeakDetectedError):
        export_masked_svg(leaked_raw, cfg, home_dir="/Users/longtestuser", username="longtestuser")
    assert set((tmp_path / ".local" / "screenshots").iterdir()) == existing_before


def test_render_and_svg_escape_rich_markup_brackets(tmp_path: Path) -> None:
    cfg = _cfg(tmp_path)
    now_utc = datetime(2026, 12, 10, 12, 0, tzinfo=UTC)
    raw = RawSnapshot(
        fetched_at_utc=now_utc,
        cluster=PanelResult(ok=True, data={"state": "READY", "databaseVersion": "POSTGRES_18[bad]"}),
        instance=PanelResult(
            ok=True,
            data={
                "state": "READY",
                "cpuCount": 1,
                "requireConnectors": True,
                "sslMode": "[bold]CUSTOM[/]",
            },
        ),
        vcpus=PanelResult(ok=True, data=[(now_utc, 0.0)], scrubbed_hint="[red]hint_tag[/]"),
        storage=PanelResult(ok=True, data=[(now_utc, 73_400_320.0)]),
        activity=PanelResult(
            ok=True,
            data={
                "exists": True,
                "mtd_embedding_chars": 100,
                "actor_counts": {"web": 0, "mcp-agent": 0, "sandbox-test": 1},
                "cold_wake_latencies": [],
                "warm_latencies": [150],
                "latest_ok_ts": None,
                "latest_sandbox_summary": None,
                "recent_events": [
                    {
                        "ts": "2026-12-10T11:58:00Z",
                        "actor": "sandbox-test",
                        "op": "create_idea",
                        "ok": False,
                        "error_code": "[red]ERR[/]",
                        "latency_ms": 150,
                        "embedding_chars": 100,
                        "top_similarity": None,
                    }
                ],
                "skipped_lines": 0,
            },
        ),
    )

    rel_svg = export_masked_svg(raw, cfg, home_dir="/Users/longtestuser", username="longtestuser")
    svg_text = (tmp_path / rel_svg).read_text(encoding="utf-8")
    assert "[red]ERR[/]" in svg_text
    assert "POSTGRES_18[bad]" in svg_text
    assert "[red]hint_tag[/]" in svg_text
    assert "[bold]CUSTOM[/]" in svg_text


def test_billing_account_id_redaction_case_insensitive_and_config_loading(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lower_billing = "01a2b3" + "-" + "45c6d7" + "-" + "89e0f1"
    with pytest.raises(SecretLeakDetectedError, match="GCP billing account ID"):
        assert_no_leaks(f"<svg><text>{lower_billing}</text></svg>", ())

    for env_key in (
        "DB_PASSWORD",
        "GCP_PROJECT_ID",
        "GCP_EXPECTED_PROJECT_ID",
        "GCP_EXPECTED_PROJECT_NUMBER",
        "GCP_EXPECTED_ACCOUNT",
        "CLOUDSDK_AUTH_ACCOUNT",
        "GOOGLE_CLOUD_PROJECT",
        "CLOUDSDK_CORE_PROJECT",
        "GOOGLE_PROJECT",
        "GCLOUD_PROJECT",
    ):
        monkeypatch.delenv(env_key, raising=False)

    env_file = tmp_path / ".env"
    env_file.write_text(
        "\n".join(
            [
                "GCP_PROJECT_ID=synthetic-proj-123456",
                "GCP_EXPECTED_PROJECT_ID=synthetic-proj-123456",
                "GCP_EXPECTED_PROJECT_NUMBER=999999999999",
                "GCP_REGION=us-west1",
                "ALLOYDB_CLUSTER_ID=synthetic-cluster",
                "ALLOYDB_INSTANCE_ID=synthetic-primary",
                f"BILLING_ACCOUNT_ID={lower_billing}",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    os.chmod(env_file, 0o600)

    cfg = load_config(tmp_path)
    assert lower_billing in cfg.sensitive_literals
    assert not hasattr(cfg, "billing_account_id")

    env_file.write_text(
        env_file.read_text(encoding="utf-8").replace(
            f"BILLING_ACCOUNT_ID={lower_billing}",
            "BILLING_ACCOUNT_ID=replace-with-billing-account-id",
        ),
        encoding="utf-8",
    )
    placeholder_cfg = load_config(tmp_path)
    assert "replace-with-billing-account-id" not in placeholder_cfg.sensitive_literals


def test_vertex_card_renders_roundtable_llm_spend_and_redacted_svg(tmp_path: Path) -> None:
    cfg = _cfg(tmp_path)
    raw = _sample_raw()
    assert raw.activity.data is not None
    raw.activity.data["mtd_llm_calls"] = 3
    raw.activity.data["mtd_llm_est_usd"] = 0.0102

    masked_vm = mask_snapshot(raw, masked=True, config=cfg, home_dir="/Users/alice", username="alice")
    assert masked_vm.mtd_llm_calls == 3
    assert masked_vm.mtd_vertex_spend_usd > 0.0102
    assert masked_vm.vertex_spend_display == "$0.0102"

    rel_svg = export_masked_svg(raw, cfg, home_dir="/Users/longtestuser", username="longtestuser")
    svg_text = (tmp_path / rel_svg).read_text(encoding="utf-8")
    assert "Embed&#160;+&#160;3&#160;LLM&#160;calls" in svg_text
    assert "LOCAL&#160;·&#160;EMBED&#160;+&#160;EST&#160;LLM" in svg_text
    assert "synthetic-proj-123456" not in svg_text
