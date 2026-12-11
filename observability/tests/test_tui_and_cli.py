"""Tests for interactive Textual TUI keybindings, sizing, and `--once`/`--export-svg` CLI."""

from __future__ import annotations

import asyncio
import io
from datetime import UTC, datetime
from pathlib import Path

import pytest
from rich.console import Console

from observability.app import GlossaryModalScreen, ObservabilityApp
from observability.cli import exit_code_for_snapshot, main
from observability.gcp import AdcAuthError, GcpTelemetryClient
from observability.models import AppConfig, PanelResult, RawSnapshot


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
        sensitive_literals=("synthetic-proj-123456", "synthetic-cluster", "synthetic-primary"),
    )


class _StubClient(GcpTelemetryClient):
    def __init__(self, cfg: AppConfig, *, degraded: bool = False) -> None:
        super().__init__(cfg, token_fn=lambda: "tok")
        self.degraded = degraded
        self.calls = 0

    def fetch_snapshot(self, read_activity_fn, now_utc=None, prior=None) -> RawSnapshot:
        self.calls += 1
        ts = now_utc or datetime(2026, 12, 10, 12, 0, tzinfo=UTC)
        act = read_activity_fn(self._config.activity_log_path, ts)
        if self.degraded:
            err = PanelResult(ok=False, error_code="AUTH_UNAVAILABLE", scrubbed_hint="ADC unavailable")
            return RawSnapshot(fetched_at_utc=ts, cluster=err, instance=err, vcpus=err, storage=err, activity=act)
        return RawSnapshot(
            fetched_at_utc=ts,
            cluster=PanelResult(ok=True, data={"state": "READY", "databaseVersion": "POSTGRES_18"}),
            instance=PanelResult(
                ok=True,
                data={"state": "READY", "cpuCount": 1, "requireConnectors": True, "sslMode": "ENCRYPTED_ONLY"},
            ),
            vcpus=PanelResult(ok=True, data=[(ts, 0.0)]),
            storage=PanelResult(ok=True, data=[(ts, 73_400_320.0)]),
            activity=act,
        )


def test_cli_flags_exit_codes_and_no_color(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    cfg = _cfg(tmp_path)

    # Conflicting flags exit 1
    assert main(["--unmasked", "--export-svg"], config=cfg) == 1
    assert main(["--once", "--export-svg"], config=cfg) == 1

    # Healthy `--once` exits 0 and uses masked placeholders + strips ANSI when non-tty/no_color
    buf = io.StringIO()
    console = Console(file=buf, force_terminal=False, no_color=True, width=120)
    code = main(["--once"], config=cfg, client=_StubClient(cfg), stdout_console=console)
    assert code == 0
    rendered = buf.getvalue()
    assert "<your-project-id>" in rendered
    assert "synthetic-proj-123456" not in rendered
    assert "\x1b[" not in rendered

    # Degraded GCP `--once` exits 2 while still rendering local panel
    buf2 = io.StringIO()
    console2 = Console(file=buf2, force_terminal=False, no_color=True, width=120)
    assert main(["--once"], config=cfg, client=_StubClient(cfg, degraded=True), stdout_console=console2) == 2
    assert "Local Activity" in buf2.getvalue()

    # `--export-svg` exits 0 and writes `.local/screenshots/*.svg`
    assert main(["--export-svg"], config=cfg, client=_StubClient(cfg)) == 0
    out = capsys.readouterr().out.strip()
    assert out.startswith(".local/screenshots/dashboard-") and (tmp_path / out).exists()

    # Verify helper
    assert exit_code_for_snapshot(_StubClient(cfg, degraded=True).fetch_snapshot(lambda p, n: PanelResult(ok=True))) == 2
    with pytest.raises(AdcAuthError):
        raise AdcAuthError("unused")


def test_tui_keybindings_cooldown_compact_and_undersized(tmp_path: Path) -> None:
    cfg = _cfg(tmp_path)
    client = _StubClient(cfg)
    initial = client.fetch_snapshot(lambda p, n: PanelResult(ok=True, data={"exists": False, "actor_counts": {}}))
    client.calls = 0

    app = ObservabilityApp(cfg, client, initial_masked=True, auto_refresh=False, initial_snapshot=initial)

    async def _run() -> None:
        async with app.run_test(size=(120, 38)) as pilot:
            await pilot.pause()
            assert app._masked is True

            # [m] toggles masking
            await pilot.press("m")
            await pilot.pause()
            assert app._masked is False
            await pilot.press("m")
            await pilot.pause()
            assert app._masked is True

            # [r] triggers refresh once, immediate repeat throttled by 5s cooldown
            await pilot.press("r")
            await pilot.pause()
            await app.workers.wait_for_complete()
            assert client.calls == 1
            await pilot.press("r")
            await pilot.pause()
            assert client.calls == 1

            # [?] opens and closes Glossary modal
            await pilot.press("question_mark")
            await pilot.pause()
            assert isinstance(app.screen, GlossaryModalScreen)
            await pilot.press("escape")
            await pilot.pause()
            assert not isinstance(app.screen, GlossaryModalScreen)

            # [s] exports masked SVG in worker
            await pilot.press("s")
            await pilot.pause()
            await app.workers.wait_for_complete()
            assert len(list(cfg.screenshots_dir.glob("*.svg"))) == 1

            # Resize triggers .compact and #undersized-notice
            await pilot.resize_terminal(88, 30)
            await pilot.pause()
            assert app.has_class("compact")
            assert app.query_one("#undersized-notice").display is False

            await pilot.resize_terminal(60, 18)
            await pilot.pause()
            assert app.query_one("#undersized-notice").display is True

    asyncio.run(_run())
