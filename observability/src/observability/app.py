"""Interactive Textual container application wrapping shared Rich renderables."""

from __future__ import annotations

import time
from datetime import UTC, datetime
from typing import ClassVar

from textual import events, work
from textual.app import App, ComposeResult
from textual.binding import Binding
from textual.containers import Container, VerticalScroll
from textual.screen import ModalScreen
from textual.widgets import Footer, Static

from observability.activity import read_activity_log
from observability.config import REFRESH_COOLDOWN_S
from observability.gcp import GcpTelemetryClient
from observability.models import AppConfig, RawSnapshot
from observability.render import (
    SecretLeakDetectedError,
    build_dashboard_renderable,
    export_masked_svg,
    mask_snapshot,
)

GLOSSARY_MARKUP = (
    "[bold cyan]AlloyDB Express Observability Glossary[/]\n\n"
    "• [bold]CU-hr (Compute Unit hour)[/]: 1 CU equals 1 vCPU + 4 GB RAM. Monthly Free Tier includes "
    "50 CU-hr and 2 GB storage per GCP billing account (`$0.115/CU-hr` and `$0.30/GB-mo` overage).\n"
    "• [bold]15m Scale-to-Zero[/]: Express automatically pauses compute (`0 vCPU · $0.00/hr`) after 15 minutes "
    "without PostgreSQL connections. This dashboard uses REST-only APIs and never opens port 5432.\n"
    "• [bold]1–3m Monitoring Lag[/]: Cloud Monitoring `vcpus` datapoints lag live DB activity by 1–3 minutes; "
    "recent `.local/activity.jsonl` queries bridge that window cleanly.\n"
    "• [bold]PostgreSQL 18 + WAL Baseline[/]: Empty clusters carry baseline PostgreSQL catalog + WAL storage "
    "overhead inside the 2 GB monthly free quota.\n"
    "• [bold]Cold-Wake Heuristic (`> 3000ms`)[/]: `db.js` marks operations exceeding 3 seconds as cold wakes; "
    "transient Vertex AI latency spikes can also trigger this threshold.\n\n"
    "[dim]Press Esc, ?, or q to close.[/]"
)


class GlossaryModalScreen(ModalScreen[None]):
    """Inline glossary explaining AlloyDB Express metrics and scale-to-zero behavior."""

    BINDINGS: ClassVar[list[Binding]] = [
        Binding("escape", "dismiss", "Close", priority=True),
        Binding("q", "dismiss", "Close", priority=True),
        Binding("question_mark", "dismiss", "Close", priority=True),
    ]

    def compose(self) -> ComposeResult:
        yield Container(Static(GLOSSARY_MARKUP, id="glossary-body"), id="glossary-dialog")


class ObservabilityApp(App[None]):
    """Zero-wake AlloyDB Express terminal observability TUI."""

    CSS_PATH = "dashboard.tcss"
    TITLE = "IdeaVault — AlloyDB Express Observability"

    BINDINGS: ClassVar[list[Binding]] = [
        Binding("m", "toggle_mask", "Mask", priority=True),
        Binding("r", "refresh_now", "Refresh", priority=True),
        Binding("s", "export_svg", "Export SVG", priority=True),
        Binding("question_mark", "toggle_help", "Help/Legend", priority=True),
        Binding("q", "quit", "Quit", priority=True),
        Binding("ctrl+c", "quit", "Quit", show=False, priority=True),
    ]

    def __init__(
        self,
        config: AppConfig,
        client: GcpTelemetryClient,
        initial_masked: bool = True,
        auto_refresh: bool = True,
        initial_snapshot: RawSnapshot | None = None,
    ) -> None:
        super().__init__()
        self._config = config
        self._client = client
        self._masked = initial_masked
        self._auto_refresh = auto_refresh
        self._raw_snapshot = initial_snapshot
        self._last_refresh_monotonic = 0.0
        self._compact = False

    def compose(self) -> ComposeResult:
        yield Static(
            "Terminal too small (requires at least 72x20). Use `./scripts/dashboard.sh --once`.",
            id="undersized-notice",
        )
        with VerticalScroll(id="dashboard-scroll"):
            yield Static("Loading AlloyDB Express telemetry...", id="dashboard-canvas")
        yield Footer()

    def on_mount(self) -> None:
        self._apply_size_classes(self.size.width, self.size.height)
        if self._raw_snapshot is not None:
            self._render_snapshot()
        if self._auto_refresh:
            self._last_refresh_monotonic = time.monotonic()
            self._run_refresh_worker()

    def on_resize(self, event: events.Resize) -> None:
        self._apply_size_classes(event.size.width, event.size.height)
        if self._raw_snapshot is not None:
            self._render_snapshot()

    def _apply_size_classes(self, width: int, height: int) -> None:
        undersized = width < 72 or height < 20
        compact = width < 100
        self._compact = compact
        notice = self.query_one("#undersized-notice", Static)
        scroller = self.query_one("#dashboard-scroll", VerticalScroll)
        notice.display = undersized
        scroller.display = not undersized
        if compact:
            self.add_class("compact")
        else:
            self.remove_class("compact")

    def _render_snapshot(self) -> None:
        if self._raw_snapshot is None:
            return
        vm = mask_snapshot(self._raw_snapshot, masked=self._masked, config=self._config)
        canvas = self.query_one("#dashboard-canvas", Static)
        canvas.update(build_dashboard_renderable(vm, compact=self._compact))

    def action_toggle_mask(self) -> None:
        self._masked = not self._masked
        self._render_snapshot()

    def action_toggle_help(self) -> None:
        if isinstance(self.screen, GlossaryModalScreen):
            return
        self.push_screen(GlossaryModalScreen())

    def action_refresh_now(self) -> None:
        now_m = time.monotonic()
        elapsed = now_m - self._last_refresh_monotonic
        if self._last_refresh_monotonic > 0.0 and elapsed < REFRESH_COOLDOWN_S:
            remaining = max(1, int(REFRESH_COOLDOWN_S - elapsed + 0.999))
            self.notify(f"Refresh cooldown active ({remaining}s remaining).")
            return
        self._last_refresh_monotonic = now_m
        self._run_refresh_worker()

    @work(exclusive=True, thread=True, group="refresh")
    def _run_refresh_worker(self) -> None:
        snap = self._client.fetch_snapshot(
            read_activity_log,
            now_utc=datetime.now(UTC),
            prior=self._raw_snapshot,
        )
        self.call_from_thread(self._apply_new_snapshot, snap)

    def _apply_new_snapshot(self, snap: RawSnapshot) -> None:
        self._raw_snapshot = snap
        self._render_snapshot()

    def action_export_svg(self) -> None:
        if self._raw_snapshot is None:
            self.notify("Snapshot still loading; wait briefly before exporting.", severity="warning")
            return
        self._run_export_worker(self._raw_snapshot)

    @work(exclusive=True, thread=True, group="export")
    def _run_export_worker(self, snapshot: RawSnapshot) -> None:
        try:
            rel_path = export_masked_svg(snapshot, self._config)
        except SecretLeakDetectedError as exc:
            self.call_from_thread(self.notify, str(exc), severity="error")
            return
        except (OSError, ValueError, RuntimeError) as exc:
            self.call_from_thread(
                self.notify, f"SVG export failed ({type(exc).__name__}).", severity="error"
            )
            return
        self.call_from_thread(self.notify, f"Saved masked SVG: {rel_path}")


__all__ = ["GLOSSARY_MARKUP", "GlossaryModalScreen", "ObservabilityApp"]
