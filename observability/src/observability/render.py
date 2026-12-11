"""Decomposed Rich dashboard layout builders, `--once` printer, and `120x38` SVG exporter."""

from __future__ import annotations

import getpass
import io
import os
import stat
from datetime import UTC, datetime
from pathlib import Path

from rich import box
from rich.console import Console, Group, RenderableType
from rich.markup import escape
from rich.panel import Panel
from rich.table import Table
from rich.text import Text

from observability.config import FREE_CU_HOURS_LIMIT, FREE_STORAGE_GB_LIMIT
from observability.models import AppConfig, ComputeStatus, DashboardViewModel, RawSnapshot
from observability.privacy import (
    SecretLeakDetectedError,
    assert_no_leaks,
    mask_snapshot,
)

_SPARK_CHARS = " ▁▂▃▄▅▆▇█"
_SHORT_ACTORS = {"sandbox-test": "sandbox", "mcp-agent": "mcp", "web": "web"}
_SHORT_OPS = {
    "sandbox_summary": "summary",
    "search_related_by_id": "search_id",
    "search_related": "search",
    "create_idea": "create",
    "list_ideas": "list",
    "update_status": "status",
    "swarm_run": "swarm",
    "ping": "ping",
}


def format_fixed_sparkline(buckets: tuple[float, ...], cpu_count: int = 1) -> str:
    """Maps values linearly onto `[0.0, max(1.0, float(cpu_count))]` using Unicode bars."""
    ceiling = max(1.0, float(cpu_count))
    chars: list[str] = []
    max_idx = len(_SPARK_CHARS) - 1
    for val in buckets:
        clamped = min(max(val, 0.0) / ceiling, 1.0)
        if val <= 0.0:
            chars.append(_SPARK_CHARS[0])
        else:
            idx = max(1, min(max_idx, round(clamped * max_idx)))
            chars.append(_SPARK_CHARS[idx])
    return "".join(chars)


def _progress_bar(ratio: float, width: int = 10, suffix: str = "") -> Text:
    clamped = min(max(ratio, 0.0), 1.0)
    filled = round(clamped * width)
    empty = width - filled
    color = "green" if ratio < 0.8 else ("yellow" if ratio < 1.0 else "red")
    bar = Text()
    bar.append("█" * filled, style=color)
    bar.append("░" * empty, style="dim")
    bar.append(f" {ratio * 100:.1f}%", style=color)
    if suffix:
        bar.append(" · ", style="dim")
        bar.append(suffix, style="green" if ratio < 1.0 else "bold yellow")
    return bar


def _status_style(status: ComputeStatus) -> str:
    if status == ComputeStatus.PAUSED:
        return "bold green"
    if status in (ComputeStatus.ACTIVE, ComputeStatus.ACTIVE_LAGGING):
        return "bold cyan"
    if status in (ComputeStatus.STALE, ComputeStatus.PENDING, ComputeStatus.UNKNOWN):
        return "bold yellow"
    return "dim"


def _build_header_panel(vm: DashboardViewModel, compact: bool = False) -> Panel:
    mask_badge = (
        "[bold green]Screenshot Mask: ON[/]"
        if vm.masked
        else "[bold yellow]UNMASKED · LOCAL ONLY[/]"
    )
    stale_panels = [escape(k) for k, info in vm.panel_badges.items() if info.get("stale")]
    stale_tag = f"  [bold yellow]STALE({','.join(stale_panels)})[/]" if stale_panels else ""

    title_markup = "[bold cyan]IdeaVault · AlloyDB Express Observability[/]"
    status_markup = f"[bold green]0 DB Connections (REST-only)[/]  {mask_badge}{stale_tag}"
    target_markup = (
        f"[dim]Target:[/] {escape(vm.project_display)} · {escape(vm.region_display)} "
        f"· {escape(vm.cluster_display)}/{escape(vm.instance_display)}"
    )
    refreshed_markup = f"[dim]Refreshed:[/] {vm.fetched_at_utc.strftime('%H:%M:%SZ')}"

    if compact:
        body: RenderableType = Group(
            Text.from_markup(title_markup),
            Text.from_markup(status_markup),
            Text.from_markup(target_markup),
            Text.from_markup(refreshed_markup),
        )
        return Panel(body, box=box.ROUNDED, border_style="cyan", padding=(0, 1))

    row1 = Table.grid(expand=True)
    row1.add_column(ratio=1)
    row1.add_column(justify="right", no_wrap=True)
    row1.add_row(Text.from_markup(title_markup), Text.from_markup(status_markup))

    row2 = Table.grid(expand=True)
    row2.add_column(ratio=1)
    row2.add_column(justify="right", no_wrap=True)
    row2.add_row(Text.from_markup(target_markup), Text.from_markup(refreshed_markup))

    return Panel(Group(row1, row2), box=box.ROUNDED, border_style="cyan", padding=(0, 1))


def _build_compute_card(vm: DashboardViewModel) -> Panel:
    c_style = _status_style(vm.compute_status)
    vcpus_ok = bool(vm.panel_badges["vcpus"]["ok"])
    cluster_404 = vm.panel_badges["cluster"]["error_code"] == 404
    source_label = "GCP · LIVE + LOCAL FUSION" if (vcpus_ok or cluster_404) else "GCP · DEGRADED"
    source_style = "dim cyan" if vcpus_ok else "yellow"

    body = Text.assemble(
        (vm.compute_headline, c_style),
        "\n",
        (vm.compute_subline, "dim"),
        "\n",
        (source_label, source_style),
    )
    return Panel(
        body,
        title="1. Compute State",
        box=box.ROUNDED,
        border_style="green" if vm.compute_status == ComputeStatus.PAUSED else "cyan",
        padding=(0, 1),
        height=5,
    )


def _build_compute_quota_card(vm: DashboardViewModel) -> Panel:
    if vm.mtd_cu_hours is not None:
        cu_ratio = vm.mtd_cu_hours / FREE_CU_HOURS_LIMIT
        quota_tag = "Over" if vm.compute_overage else "Free"
        body: RenderableType = Group(
            Text.from_markup(f"[bold]{vm.mtd_cu_hours:.2f}[/] / 50.0 CU-hr"),
            _progress_bar(cu_ratio, width=10, suffix=quota_tag),
            Text("GCP · MODELED (INSTANCE)", style="dim cyan"),
        )
    else:
        body = Text.from_markup("[yellow]Unavailable (degraded)[/]\n\n[dim]GCP · DEGRADED[/]")

    return Panel(
        body,
        title="2. Free-Tier Compute",
        box=box.ROUNDED,
        border_style="yellow" if vm.compute_overage else "cyan",
        padding=(0, 1),
        height=5,
    )


def _build_storage_quota_card(vm: DashboardViewModel) -> Panel:
    if vm.mtd_storage_gb_months is not None:
        st_ratio = vm.mtd_storage_gb_months / FREE_STORAGE_GB_LIMIT
        mib_str = f"{vm.latest_storage_mib:.1f} MiB" if vm.latest_storage_mib is not None else "0.0 MiB"
        st_tag = "Over" if vm.storage_overage else "Free"
        body: RenderableType = Group(
            Text.from_markup(f"[bold]{escape(mib_str)}[/] · {vm.mtd_storage_gb_months:.3f}/2 GB"),
            _progress_bar(st_ratio, width=10, suffix=st_tag),
            Text("GCP · MODELED (GB-MO/MIB)", style="dim cyan"),
        )
    else:
        body = Text.from_markup("[yellow]Unavailable (degraded)[/]\n\n[dim]GCP · DEGRADED[/]")

    return Panel(
        body,
        title="3. Free-Tier Storage",
        box=box.ROUNDED,
        border_style="yellow" if vm.storage_overage else "cyan",
        padding=(0, 1),
        height=5,
    )


def _build_vertex_card(vm: DashboardViewModel) -> Panel:
    body = Text.from_markup(
        f"[bold]{escape(vm.vertex_spend_display)}[/] ([dim]{vm.mtd_embedding_chars:,} chr[/])\n"
        f"[dim]Embed + {vm.mtd_llm_calls} LLM calls[/]\n"
        f"[dim cyan]LOCAL · EMBED + EST LLM[/]"
    )
    return Panel(
        body,
        title="4. Vertex AI Spend",
        box=box.ROUNDED,
        border_style="cyan",
        padding=(0, 1),
        height=5,
    )


def _build_kpi_band(vm: DashboardViewModel, compact: bool) -> RenderableType:
    card1 = _build_compute_card(vm)
    card2 = _build_compute_quota_card(vm)
    card3 = _build_storage_quota_card(vm)
    card4 = _build_vertex_card(vm)

    if compact:
        row1 = Table.grid(expand=True)
        row1.add_column(ratio=1)
        row1.add_column(ratio=1)
        row1.add_row(card1, card2)
        row2 = Table.grid(expand=True)
        row2.add_column(ratio=1)
        row2.add_column(ratio=1)
        row2.add_row(card3, card4)
        return Group(row1, row2)

    kpi_grid = Table.grid(expand=True)
    for _ in range(4):
        kpi_grid.add_column(ratio=1)
    kpi_grid.add_row(card1, card2, card3, card4)
    return kpi_grid


def _build_gcp_telemetry_panel(vm: DashboardViewModel) -> Panel:
    spark_str = format_fixed_sparkline(vm.sparkline_buckets, cpu_count=vm.cpu_count)
    sample_str = (
        f"{vm.latest_sample_utc.strftime('%H:%M:%SZ')} ({vm.latest_sample_age_s}s ago)"
        if vm.latest_sample_utc and vm.latest_sample_age_s is not None
        else "None"
    )
    conn_flag = (
        "[green]PASS · Proxy/Connector Enforced[/]"
        if vm.require_connectors is True
        else (
            "[yellow]WARN · Direct Allowed[/]"
            if vm.require_connectors is False
            else "[dim]Unknown[/]"
        )
    )
    tls_flag = (
        "[green]PASS · ENCRYPTED_ONLY[/]"
        if vm.ssl_mode == "ENCRYPTED_ONLY"
        else (
            f"[yellow]WARN · {escape(vm.ssl_mode)}[/]"
            if vm.ssl_mode
            else "[dim]Unknown[/]"
        )
    )
    y_bounds = escape(f"[0,{max(1, vm.cpu_count)}]")

    gcp_lines = [
        f"[bold]vcpus 24h[/] (30m/col, Y:{y_bounds}):",
        f"[cyan]{escape(spark_str)}[/]",
        f"[dim]Latest sample:[/] {escape(sample_str)}",
        (
            f"[dim]Control Plane:[/] {escape(vm.control_plane_state or 'N/A')} · "
            f"[dim]Engine:[/] {escape(vm.database_version or 'N/A')}"
        ),
        (
            f"[dim]Account:[/] {escape(vm.account_display)} · "
            f"[dim]Proj#:[/] {escape(vm.project_number_display)}"
        ),
        f"[dim]Connectors:[/] {conn_flag}",
        f"[dim]TLS Mode:[/] {tls_flag}",
        "",
        "[bold]Free-Tier Policy & Safety[/]",
        "[dim]Compute:[/] 50 CU-hr/mo free ([dim]$0.115/CU-hr over[/])",
        "[dim]Storage:[/] 2 GB/mo free ([dim]$0.30/GB-mo over[/])",
        "[dim]Auto-Pause:[/] 15m idle -> 0 vCPU · 0 DB sockets",
        "[dim]Lag Bridge:[/] 1-3m metric delay bridged locally",
        "[dim]Zero-Wake:[/] REST-only APIs (0 port 5432 sockets)",
    ]
    for name in ("cluster", "instance", "vcpus", "storage"):
        badge = vm.panel_badges[name]
        if badge["hint"]:
            gcp_lines.append(f"[yellow]{escape(name)}: {escape(str(badge['hint']))}[/]")
        if badge["truncated"]:
            gcp_lines.append(
                f"[yellow]{escape(name)}: truncated past 100k points (nextPageToken present)[/]"
            )

    return Panel(
        Text.from_markup("\n".join(gcp_lines)),
        title="GCP REST Telemetry (Zero-Wake)",
        box=box.ROUNDED,
        border_style="cyan",
        padding=(0, 1),
    )


def _build_recent_events_table(vm: DashboardViewModel) -> Table:
    events_table = Table(
        box=box.SIMPLE_HEAD,
        expand=False,
        show_edge=False,
        pad_edge=False,
        padding=(0, 1),
    )
    events_table.add_column("Time", style="dim", no_wrap=True)
    events_table.add_column("Actor", no_wrap=True)
    events_table.add_column("Op", no_wrap=True)
    events_table.add_column("ms", justify="right", no_wrap=True)
    events_table.add_column("Ch", justify="right", no_wrap=True)
    events_table.add_column("Sim", justify="right", no_wrap=True)

    for ev in vm.recent_events[:6]:
        ts_short = str(ev.get("ts", ""))[11:19]
        ok = bool(ev.get("ok"))
        actor_raw = str(ev.get("actor", ""))
        op_raw = str(ev.get("op", ""))
        op_short = _SHORT_OPS.get(op_raw, op_raw)
        sim_val = ev.get("top_similarity")

        if ok:
            op_cell = Text.assemble(op_short + " ", ("✓", "green"))
        else:
            err_code = str(ev.get("error_code") or "ERR")
            op_cell = Text.assemble(op_short + " ", (f"✗({err_code})", "red"))

        events_table.add_row(
            Text(ts_short, style="dim"),
            Text(_SHORT_ACTORS.get(actor_raw, actor_raw)),
            op_cell,
            Text(str(ev.get("latency_ms", 0))),
            Text(str(ev.get("embedding_chars", 0))),
            Text(f"{sim_val:.3f}" if sim_val is not None else "—"),
        )

    return events_table


def _build_local_activity_panel(vm: DashboardViewModel) -> Panel:
    idle_str = (
        f"~{vm.idle_countdown_s // 60:02d}:{vm.idle_countdown_s % 60:02d} until 15m pause"
        if vm.idle_countdown_s is not None
        else "Idle >= 15m or no recent local op"
    )
    cold_str = (
        f"p50={vm.cold_wake_median_ms}ms · last={vm.cold_wake_latest_ms}ms ({vm.cold_wake_count})"
        if vm.cold_wake_count
        else "none yet"
    )
    warm_str = (
        f"p50={vm.warm_median_ms}ms · last={vm.warm_latest_ms}ms ({vm.warm_count})"
        if vm.warm_count
        else "none yet"
    )
    web_cnt = vm.actor_counts.get("Web UI", 0)
    mcp_cnt = vm.actor_counts.get("IDE Agent (MCP)", 0)
    sbx_cnt = vm.actor_counts.get("Sandbox Test (ephemeral)", 0)
    actor_summary = f"Web: {web_cnt} · MCP: {mcp_cnt} · Sandbox: {sbx_cnt}"

    if vm.sandbox_summary:
        top_s = vm.sandbox_summary.get("top_similarity")
        ctrl_s = vm.sandbox_summary.get("control_similarity")
        delta = (top_s - ctrl_s) if (top_s is not None and ctrl_s is not None) else None
        delta_s = f" (Δ=+{delta:.3f})" if delta is not None else ""
        conn_ms = escape(str(vm.sandbox_summary.get("connect_ms")))
        embed_ms = escape(str(vm.sandbox_summary.get("insert_embed_ms")))
        search_ms = escape(str(vm.sandbox_summary.get("vector_search_ms")))
        sandbox_block = (
            f"[dim]Sandbox Vector Sim:[/] top={escape(str(top_s))} vs ctrl={escape(str(ctrl_s))}"
            f"{escape(delta_s)}\n"
            f"[dim]Timings:[/] conn={conn_ms}ms · embed={embed_ms}ms · search={search_ms}ms"
        )
    else:
        sandbox_block = (
            "[dim]Sandbox Vector Sim:[/] no summary recorded\n"
            "[dim]Timings:[/] run `npm --prefix ideavault run test:sandbox`"
        )

    right_parts: list[RenderableType] = [
        Text.from_markup(
            f"[dim]Local 15m Idle Est.:[/] {escape(idle_str)}\n"
            f"[dim]Cold Wake (>3s):[/] {escape(cold_str)}\n"
            f"[dim]Warm Queries:[/] {escape(warm_str)}\n"
            f"[dim]Actors:[/] {escape(actor_summary)}\n"
            f"{sandbox_block}"
        )
    ]
    if vm.recent_events:
        right_parts.append(_build_recent_events_table(vm))
    else:
        right_parts.append(
            Text.from_markup(
                "\n[dim]No .local/activity.jsonl entries yet. "
                "Run `npm --prefix ideavault run test:sandbox`.[/]"
            )
        )

    if vm.panel_badges["activity"]["truncated"]:
        right_parts.append(
            Text("Note: .local/activity.jsonl > 5 MB; showing trailing 5 MB slice.", style="yellow")
        )
    if vm.skipped_lines:
        right_parts.append(
            Text(f"Skipped {vm.skipped_lines} corrupt/unknown-version line(s).", style="yellow")
        )
    if vm.panel_badges["activity"]["hint"]:
        right_parts.append(Text(str(vm.panel_badges["activity"]["hint"]), style="yellow"))

    return Panel(
        Group(*right_parts),
        title="Local Activity (.local/activity.jsonl)",
        box=box.ROUNDED,
        border_style="cyan",
        padding=(0, 1),
    )


def build_dashboard_renderable(vm: DashboardViewModel, compact: bool = False) -> RenderableType:
    """Builds the shared Rich layout rendered by Textual containers, `--once`, and SVG export."""
    header_panel = _build_header_panel(vm, compact=compact)
    kpi_section = _build_kpi_band(vm, compact=compact)
    left_panel = _build_gcp_telemetry_panel(vm)
    right_panel = _build_local_activity_panel(vm)

    if compact:
        body_section: RenderableType = Group(left_panel, right_panel)
    else:
        detail_grid = Table.grid(expand=True)
        detail_grid.add_column(ratio=1)
        detail_grid.add_column(ratio=1)
        detail_grid.add_row(left_panel, right_panel)
        body_section = detail_grid

    return Group(header_panel, kpi_section, body_section)


def render_once(vm: DashboardViewModel, console: Console) -> None:
    """Prints the Rich dashboard layout synchronously for `--once` CLI output."""
    console.print(build_dashboard_renderable(vm, compact=console.width < 100))


def _ensure_secure_dir(path: Path) -> None:
    if path.exists():
        st = os.lstat(path)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            raise OSError(f"Refusing symlink or non-directory path: {path}")
        if (stat.S_IMODE(st.st_mode) & 0o077) != 0:
            os.chmod(path, 0o700)
        return
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    st = os.lstat(path)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        raise OSError(f"Refusing symlink or non-directory path: {path}")
    os.chmod(path, 0o700)


def export_masked_svg(
    raw: RawSnapshot,
    config: AppConfig,
    home_dir: Path | str | None = None,
    username: str | None = None,
) -> Path:
    """Renders masked `120x38` SVG, validates zero secret leaks, and writes `0600`."""
    resolved_home = Path.home() if home_dir is None else home_dir
    resolved_user = getpass.getuser() if username is None else username

    masked_vm = mask_snapshot(
        raw, masked=True, config=config, home_dir=resolved_home, username=resolved_user
    )

    svg_console = Console(
        file=io.StringIO(),
        record=True,
        width=120,
        height=38,
        force_terminal=True,
        color_system="truecolor",
        legacy_windows=False,
    )
    svg_console.print(build_dashboard_renderable(masked_vm, compact=False))
    svg_xml = svg_console.export_svg(title="IdeaVault — AlloyDB Express Observability")

    assert_no_leaks(
        svg_xml,
        config.sensitive_literals,
        home_dir=resolved_home,
        username=resolved_user,
    )

    _ensure_secure_dir(config.repo_root / ".local")
    _ensure_secure_dir(config.screenshots_dir)

    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    payload = svg_xml.encode("utf-8")

    for seq in range(100):
        name = f"dashboard-{stamp}.svg" if seq == 0 else f"dashboard-{stamp}-{seq}.svg"
        target = config.screenshots_dir / name
        try:
            fd = os.open(target, flags, 0o600)
        except FileExistsError:
            continue
        with os.fdopen(fd, "wb") as handle:
            if hasattr(os, "fchmod"):
                os.fchmod(handle.fileno(), 0o600)
            handle.write(payload)
        return target.relative_to(config.repo_root)

    raise FileExistsError("Unable to allocate unique screenshot filename after 100 attempts.")


__all__ = [
    "SecretLeakDetectedError",
    "assert_no_leaks",
    "build_dashboard_renderable",
    "export_masked_svg",
    "format_fixed_sparkline",
    "mask_snapshot",
    "render_once",
]
