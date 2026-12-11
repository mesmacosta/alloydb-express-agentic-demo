"""Stateless ADC bearer token acquisition and concurrent read-only GCP REST client."""

from __future__ import annotations

import gzip
import json
import subprocess
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from observability.config import HTTP_TIMEOUT_S, MAX_RESPONSE_BYTES
from observability.models import AppConfig, PanelResult, RawSnapshot, parse_iso_utc

_OAUTH_TOKEN_RE_TEXT = "ya29."


class AdcAuthError(RuntimeError):
    """Raised when operator Application Default Credentials cannot be obtained."""


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Blocks HTTP redirects so Bearer tokens never leave googleapis.com origins."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        raise urllib.error.HTTPError(
            req.full_url,
            code,
            "HTTP redirects are disabled for telemetry requests.",
            headers,
            None,
        )


def _scrub_hint(text: str, token: str | None = None) -> str:
    cleaned = str(text or "")
    if token and token in cleaned:
        cleaned = cleaned.replace(token, "<redacted-token>")
    if _OAUTH_TOKEN_RE_TEXT in cleaned:
        cleaned = "GCP request failed (auth detail redacted)."
    return " ".join(cleaned.splitlines()).strip()[:220]


def get_adc_token() -> str:
    """Obtains a user ADC bearer token once per refresh cycle; never persisted to disk."""
    try:
        proc = subprocess.run(
            ["gcloud", "auth", "application-default", "print-access-token"],
            timeout=HTTP_TIMEOUT_S,
            capture_output=True,
            text=True,
            check=False,
        )
    except FileNotFoundError as exc:
        raise AdcAuthError(
            "gcloud CLI not found; install Google Cloud SDK and run `gcloud auth application-default login`."
        ) from exc
    except subprocess.TimeoutExpired as exc:
        raise AdcAuthError(
            "Timed out waiting for gcloud ADC token; verify local auth state."
        ) from exc

    token = (proc.stdout or "").strip()
    if proc.returncode != 0 or not token:
        raise AdcAuthError(
            "ADC unavailable; run `gcloud auth application-default login`."
        )
    return token


def _extract_monitoring_series(payload: dict[str, Any]) -> list[tuple[datetime, float]]:
    """Flattens Monitoring `timeSeries` points, sorts ascending, and deduplicates by minute."""
    by_minute: dict[tuple[int, int, int, int, int], tuple[datetime, float]] = {}
    for series in payload.get("timeSeries") or []:
        for point in series.get("points") or []:
            interval = point.get("interval") or {}
            end_raw = interval.get("endTime")
            value_obj = point.get("value") or {}
            if not end_raw:
                continue
            if "doubleValue" in value_obj:
                val = float(value_obj["doubleValue"])
            elif "int64Value" in value_obj:
                val = float(value_obj["int64Value"])
            else:
                continue

            ts = parse_iso_utc(str(end_raw))
            minute_key = (ts.year, ts.month, ts.day, ts.hour, ts.minute)
            prev = by_minute.get(minute_key)
            if prev is None or ts >= prev[0]:
                by_minute[minute_key] = (ts, val)

    return sorted(by_minute.values(), key=lambda item: item[0])


def _http_error_to_panel(panel: str, exc: Exception, token: str | None = None) -> PanelResult[Any]:
    if isinstance(exc, urllib.error.HTTPError):
        code = exc.code
        if code == 401:
            return PanelResult(
                ok=False,
                error_code=401,
                scrubbed_hint="HTTP 401: ADC token rejected; run `gcloud auth application-default login`.",
            )
        if code == 403:
            return PanelResult(
                ok=False,
                error_code=403,
                scrubbed_hint=(
                    "HTTP 403: Grant roles/alloydb.viewer, roles/monitoring.viewer, "
                    "and roles/serviceusage.serviceUsageConsumer."
                ),
            )
        if code == 404:
            hint = (
                "Cluster Not Found (Destroyed) — run `./scripts/provision-express.sh` to recreate."
                if panel in ("cluster", "instance")
                else "HTTP 404: No Cloud Monitoring series found for target filter."
            )
            return PanelResult(ok=False, error_code=404, scrubbed_hint=hint)
        if code == 429:
            return PanelResult(
                ok=False,
                error_code=429,
                scrubbed_hint="HTTP 429: Cloud API quota limit hit; wait before refreshing.",
            )
        if code in (301, 302, 303, 307, 308):
            return PanelResult(
                ok=False,
                error_code="REDIRECT_BLOCKED",
                scrubbed_hint="HTTP redirect blocked for bearer token safety.",
            )
        return PanelResult(
            ok=False,
            error_code=code,
            scrubbed_hint=f"HTTP {code}: GCP API request failed.",
        )

    if isinstance(exc, TimeoutError):
        return PanelResult(
            ok=False,
            error_code="TIMEOUT",
            scrubbed_hint="Request timed out after 10s; network or GCP API unreachable.",
        )
    if isinstance(exc, urllib.error.URLError):
        return PanelResult(
            ok=False,
            error_code="OFFLINE",
            scrubbed_hint="Network unavailable reaching googleapis.com.",
        )
    return PanelResult(
        ok=False,
        error_code="CLIENT_ERROR",
        scrubbed_hint=_scrub_hint(str(exc), token),
    )


class GcpTelemetryClient:
    """Concurrent stdlib REST collector for AlloyDB v1beta and Cloud Monitoring v3."""

    def __init__(
        self,
        config: AppConfig,
        token_fn: Callable[[], str] = get_adc_token,
        opener: urllib.request.OpenerDirector | None = None,
    ) -> None:
        self._config = config
        self._token_fn = token_fn
        self._opener = opener or urllib.request.build_opener(_NoRedirectHandler())

    def _get_json(self, url: str, token: str) -> dict[str, Any]:
        req = urllib.request.Request(
            url,
            method="GET",
            headers={
                "Authorization": f"Bearer {token}",
                "X-Goog-User-Project": self._config.project_id,
                "Accept-Encoding": "gzip",
            },
        )
        with self._opener.open(req, timeout=HTTP_TIMEOUT_S) as resp:
            raw = resp.read(MAX_RESPONSE_BYTES + 1)
            if len(raw) > MAX_RESPONSE_BYTES:
                raise ValueError("GCP API response exceeded 32 MB safety cap.")
            enc = (resp.headers.get("Content-Encoding") or "").lower()
            if "gzip" in enc:
                raw = gzip.decompress(raw)
            decoded = json.loads(raw.decode("utf-8"))
            if not isinstance(decoded, dict):
                raise TypeError("Expected JSON object from GCP API.")
            return decoded

    def fetch_cluster(self, token: str) -> PanelResult[dict[str, Any]]:
        cfg = self._config
        url = (
            f"https://alloydb.googleapis.com/v1beta/projects/{urllib.parse.quote(cfg.project_id)}"
            f"/locations/{urllib.parse.quote(cfg.region)}"
            f"/clusters/{urllib.parse.quote(cfg.cluster_id)}"
        )
        try:
            payload = self._get_json(url, token)
            return PanelResult(
                ok=True,
                data={
                    "state": payload.get("state"),
                    "databaseVersion": payload.get("databaseVersion"),
                },
            )
        except (urllib.error.URLError, TimeoutError, OSError, ValueError, TypeError) as exc:
            return _http_error_to_panel("cluster", exc, token)

    def fetch_instance(self, token: str) -> PanelResult[dict[str, Any]]:
        cfg = self._config
        url = (
            f"https://alloydb.googleapis.com/v1beta/projects/{urllib.parse.quote(cfg.project_id)}"
            f"/locations/{urllib.parse.quote(cfg.region)}"
            f"/clusters/{urllib.parse.quote(cfg.cluster_id)}"
            f"/instances/{urllib.parse.quote(cfg.instance_id)}"
        )
        try:
            payload = self._get_json(url, token)
            machine_cfg = payload.get("machineConfig") or {}
            conn_cfg = payload.get("clientConnectionConfig") or {}
            ssl_cfg = conn_cfg.get("sslConfig") or {}
            # Discard IP addresses and *.alloydb.s.cloud.goog DNS fields during parse.
            return PanelResult(
                ok=True,
                data={
                    "state": payload.get("state"),
                    "cpuCount": int(machine_cfg.get("cpuCount") or 1),
                    "requireConnectors": conn_cfg.get("requireConnectors"),
                    "sslMode": ssl_cfg.get("sslMode"),
                },
            )
        except (urllib.error.URLError, TimeoutError, OSError, ValueError, TypeError) as exc:
            return _http_error_to_panel("instance", exc, token)

    def fetch_vcpus(self, now_utc: datetime, token: str) -> PanelResult[list[tuple[datetime, float]]]:
        cfg = self._config
        month_start = now_utc.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
        start_time = min(month_start, now_utc - timedelta(hours=24))
        metric_filter = (
            'metric.type="alloydb.googleapis.com/instance/cpu/vcpus"'
            ' AND resource.type="alloydb.googleapis.com/Instance"'
            f' AND resource.labels.location="{cfg.region}"'
            f' AND resource.labels.cluster_id="{cfg.cluster_id}"'
            f' AND resource.labels.instance_id="{cfg.instance_id}"'
        )
        params = urllib.parse.urlencode(
            [
                ("filter", metric_filter),
                ("interval.startTime", start_time.strftime("%Y-%m-%dT%H:%M:%SZ")),
                ("interval.endTime", now_utc.strftime("%Y-%m-%dT%H:%M:%SZ")),
                ("aggregation.alignmentPeriod", "60s"),
                ("aggregation.perSeriesAligner", "ALIGN_MEAN"),
                ("aggregation.crossSeriesReducer", "REDUCE_SUM"),
                ("pageSize", "100000"),
            ]
        )
        url = (
            f"https://monitoring.googleapis.com/v3/projects/{urllib.parse.quote(cfg.project_id)}"
            f"/timeSeries?{params}"
        )
        try:
            payload = self._get_json(url, token)
            points = _extract_monitoring_series(payload)
            return PanelResult(
                ok=True,
                data=points,
                truncated=bool(payload.get("nextPageToken")),
            )
        except (urllib.error.URLError, TimeoutError, OSError, ValueError, TypeError) as exc:
            return _http_error_to_panel("vcpus", exc, token)

    def fetch_storage(
        self, now_utc: datetime, token: str
    ) -> PanelResult[list[tuple[datetime, float]]]:
        cfg = self._config
        month_start = now_utc.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
        metric_filter = (
            'metric.type="alloydb.googleapis.com/cluster/storage/usage"'
            ' AND resource.type="alloydb.googleapis.com/Cluster"'
            f' AND resource.labels.location="{cfg.region}"'
            f' AND resource.labels.cluster_id="{cfg.cluster_id}"'
        )
        params = urllib.parse.urlencode(
            [
                ("filter", metric_filter),
                ("interval.startTime", month_start.strftime("%Y-%m-%dT%H:%M:%SZ")),
                ("interval.endTime", now_utc.strftime("%Y-%m-%dT%H:%M:%SZ")),
                ("aggregation.alignmentPeriod", "3600s"),
                ("aggregation.perSeriesAligner", "ALIGN_MEAN"),
                ("aggregation.crossSeriesReducer", "REDUCE_SUM"),
                ("pageSize", "1000"),
            ]
        )
        url = (
            f"https://monitoring.googleapis.com/v3/projects/{urllib.parse.quote(cfg.project_id)}"
            f"/timeSeries?{params}"
        )
        try:
            payload = self._get_json(url, token)
            points = _extract_monitoring_series(payload)
            return PanelResult(
                ok=True,
                data=points,
                truncated=bool(payload.get("nextPageToken")),
            )
        except (urllib.error.URLError, TimeoutError, OSError, ValueError, TypeError) as exc:
            return _http_error_to_panel("storage", exc, token)

    @staticmethod
    def _with_stale_fallback(
        current: PanelResult[Any],
        previous: PanelResult[Any] | None,
    ) -> PanelResult[Any]:
        if current.ok or current.error_code == 404 or previous is None or not previous.ok:
            return current
        return PanelResult(
            ok=False,
            data=previous.data,
            stale=True,
            error_code=current.error_code,
            scrubbed_hint=current.scrubbed_hint,
            truncated=previous.truncated,
        )

    def fetch_snapshot(
        self,
        read_activity_fn: Callable[[Path, datetime], PanelResult[dict[str, Any]]],
        now_utc: datetime | None = None,
        prior: RawSnapshot | None = None,
    ) -> RawSnapshot:
        """Fetches local activity alongside GCP telemetry concurrently using one ADC token."""
        ts_now = (now_utc or datetime.now(UTC)).astimezone(UTC)
        activity_res = read_activity_fn(self._config.activity_log_path, ts_now)

        try:
            token = self._token_fn()
        except AdcAuthError as exc:
            hint = str(exc)
            degraded = PanelResult(ok=False, error_code="AUTH_UNAVAILABLE", scrubbed_hint=hint)
            return RawSnapshot(
                fetched_at_utc=ts_now,
                cluster=self._with_stale_fallback(degraded, prior.cluster if prior else None),
                instance=self._with_stale_fallback(degraded, prior.instance if prior else None),
                vcpus=self._with_stale_fallback(degraded, prior.vcpus if prior else None),
                storage=self._with_stale_fallback(degraded, prior.storage if prior else None),
                activity=activity_res,
            )

        with ThreadPoolExecutor(max_workers=4) as pool:
            f_cluster = pool.submit(self.fetch_cluster, token)
            f_instance = pool.submit(self.fetch_instance, token)
            f_vcpus = pool.submit(self.fetch_vcpus, ts_now, token)
            f_storage = pool.submit(self.fetch_storage, ts_now, token)

            cluster_res = self._with_stale_fallback(
                f_cluster.result(), prior.cluster if prior else None
            )
            instance_res = self._with_stale_fallback(
                f_instance.result(), prior.instance if prior else None
            )
            vcpus_res = self._with_stale_fallback(
                f_vcpus.result(), prior.vcpus if prior else None
            )
            storage_res = self._with_stale_fallback(
                f_storage.result(), prior.storage if prior else None
            )

        return RawSnapshot(
            fetched_at_utc=ts_now,
            cluster=cluster_res,
            instance=instance_res,
            vcpus=vcpus_res,
            storage=storage_res,
            activity=activity_res,
        )


__all__ = ["AdcAuthError", "GcpTelemetryClient", "get_adc_token"]
