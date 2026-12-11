"""CLI entrypoint for interactive TUI, `--once` summary, and `--export-svg` capture."""

from __future__ import annotations

import argparse
import sys
from collections.abc import Sequence
from datetime import UTC, datetime

from rich.console import Console

from observability.activity import read_activity_log
from observability.app import ObservabilityApp
from observability.config import ConfigGuardrailError, load_config
from observability.gcp import GcpTelemetryClient
from observability.models import RawSnapshot
from observability.render import (
    SecretLeakDetectedError,
    export_masked_svg,
    mask_snapshot,
    render_once,
)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="observability",
        description="Read-only zero-wake AlloyDB Express observability dashboard.",
    )
    parser.add_argument(
        "--once",
        action="store_true",
        help="Print a single masked Rich summary to stdout and exit.",
    )
    parser.add_argument(
        "--unmasked",
        action="store_true",
        help="Reveal real project/cluster/instance names in local TUI or --once views.",
    )
    parser.add_argument(
        "--export-svg",
        action="store_true",
        help="Export a leak-checked 120x38 masked SVG to .local/screenshots/ and exit.",
    )
    return parser


def exit_code_for_snapshot(raw: RawSnapshot) -> int:
    """Returns 2 if any GCP panel failed or degraded; 0 when all GCP panels succeeded."""
    if not (raw.cluster.ok and raw.instance.ok and raw.vcpus.ok and raw.storage.ok):
        return 2
    return 0


def main(
    argv: Sequence[str] | None = None,
    *,
    config=None,
    client: GcpTelemetryClient | None = None,
    stdout_console: Console | None = None,
) -> int:
    parser = build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)

    if args.export_svg and args.unmasked:
        print("Error: --unmasked cannot be combined with --export-svg.", file=sys.stderr)
        return 1
    if args.export_svg and args.once:
        print("Error: --once cannot be combined with --export-svg.", file=sys.stderr)
        return 1

    try:
        cfg = config if config is not None else load_config()
    except ConfigGuardrailError as exc:
        print(str(exc), file=sys.stderr)
        return 1

    telemetry_client = client if client is not None else GcpTelemetryClient(cfg)

    if args.once:
        snap = telemetry_client.fetch_snapshot(read_activity_log, now_utc=datetime.now(UTC))
        vm = mask_snapshot(snap, masked=not args.unmasked, config=cfg)
        console = stdout_console or Console()
        render_once(vm, console)
        return exit_code_for_snapshot(snap)

    if args.export_svg:
        snap = telemetry_client.fetch_snapshot(read_activity_log, now_utc=datetime.now(UTC))
        try:
            rel_path = export_masked_svg(snap, cfg)
        except SecretLeakDetectedError as exc:
            print(str(exc), file=sys.stderr)
            return 1
        except OSError as exc:
            print(f"SVG export failed ({type(exc).__name__}).", file=sys.stderr)
            return 1
        print(str(rel_path))
        return exit_code_for_snapshot(snap)

    app = ObservabilityApp(cfg, telemetry_client, initial_masked=not args.unmasked)
    app.run()
    return 0
