"""Tests for stateless ADC acquisition, concurrent REST fetches, gzip, and error mapping."""

from __future__ import annotations

import gzip
import io
import json
import urllib.error
import urllib.parse
from datetime import UTC, datetime
from pathlib import Path

from observability.activity import read_activity_log
from observability.gcp import AdcAuthError, GcpTelemetryClient
from observability.models import AppConfig, PanelResult, RawSnapshot


def _make_config(tmp_path: Path) -> AppConfig:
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


class _FakeResponse:
    def __init__(self, body: bytes, headers: dict[str, str] | None = None) -> None:
        self._buf = io.BytesIO(body)
        self.headers = headers or {}

    def read(self, n: int = -1) -> bytes:
        return self._buf.read(n)

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        return None


class _FakeOpener:
    def __init__(self, handler) -> None:
        self._handler = handler
        self.requests: list = []

    def open(self, req, timeout: int = 10):
        self.requests.append(req)
        return self._handler(req)


def test_gcp_client_parses_v1beta_and_gzipped_v3_and_strips_network_fields(tmp_path: Path) -> None:
    cfg = _make_config(tmp_path)
    now_utc = datetime(2026, 12, 1, 0, 10, tzinfo=UTC)
    synthetic_token = "ya29." + "synthetic_test_token_value"
    synthetic_dns = "12345678-1234-1234-1234-1234567890ab.us-west1." + "alloydb.s.cloud.goog"

    def handler(req):
        url = req.full_url
        assert req.headers.get("Authorization") == f"Bearer {synthetic_token}"
        assert req.headers.get("X-goog-user-project") == "synthetic-proj-123456"

        if url.endswith("/clusters/synthetic-cluster"):
            payload = {
                "name": "projects/p/locations/r/clusters/c",
                "state": "READY",
                "databaseVersion": "POSTGRES_18",
            }
            return _FakeResponse(json.dumps(payload).encode())

        if url.endswith("/instances/synthetic-primary"):
            payload = {
                "state": "READY",
                "machineConfig": {"cpuCount": 1},
                "clientConnectionConfig": {
                    "requireConnectors": True,
                    "sslConfig": {"sslMode": "ENCRYPTED_ONLY"},
                },
                "publicIpAddress": "35.200.1.2",
                "outboundPublicIpAddresses": ["34.1.2.3"],
                "networkConfig": {"dnsName": synthetic_dns},
            }
            return _FakeResponse(json.dumps(payload).encode())

        if "monitoring.googleapis.com" in url:
            qs = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
            filt = qs["filter"][0]
            assert 'resource.labels.location="us-west1"' in filt
            if "instance/cpu/vcpus" in filt:
                # Day 1 startTime should expand backward 24h to Nov 30
                assert qs["interval.startTime"][0].startswith("2026-11-30")
                assert qs["pageSize"][0] == "100000"
                assert qs["aggregation.crossSeriesReducer"][0] == "REDUCE_SUM"
                raw = json.dumps(
                    {
                        "timeSeries": [
                            {
                                "points": [
                                    {
                                        "interval": {"endTime": "2026-12-01T00:02:00Z"},
                                        "value": {"int64Value": "1"},
                                    },
                                    {
                                        "interval": {"endTime": "2026-12-01T00:01:00Z"},
                                        "value": {"doubleValue": 0.0},
                                    },
                                ]
                            }
                        ],
                        "nextPageToken": "overflow-token",
                    }
                ).encode()
                return _FakeResponse(gzip.compress(raw), {"Content-Encoding": "gzip"})

            if "cluster/storage/usage" in filt:
                raw = json.dumps(
                    {
                        "timeSeries": [
                            {
                                "points": [
                                    {
                                        "interval": {"endTime": "2026-12-01T00:05:00Z"},
                                        "value": {"int64Value": "73400320"},
                                    }
                                ]
                            }
                        ]
                    }
                ).encode()
                return _FakeResponse(raw)

        raise AssertionError(f"Unexpected URL: {url}")

    opener = _FakeOpener(handler)
    client = GcpTelemetryClient(cfg, token_fn=lambda: synthetic_token, opener=opener)
    snap = client.fetch_snapshot(read_activity_log, now_utc=now_utc)

    assert snap.cluster.ok is True
    assert snap.cluster.data == {"state": "READY", "databaseVersion": "POSTGRES_18"}
    assert snap.instance.ok is True
    assert snap.instance.data == {
        "state": "READY",
        "cpuCount": 1,
        "requireConnectors": True,
        "sslMode": "ENCRYPTED_ONLY",
    }
    assert "publicIpAddress" not in snap.instance.data
    assert snap.vcpus.ok is True
    assert snap.vcpus.truncated is True
    assert [v for _, v in (snap.vcpus.data or [])] == [0.0, 1.0]
    assert snap.storage.ok is True
    assert snap.storage.data is not None and snap.storage.data[0][1] == 73400320.0


def test_gcp_client_degrades_on_404_403_and_adc_error_with_stale_fallback(tmp_path: Path) -> None:
    cfg = _make_config(tmp_path)
    now_utc = datetime(2026, 12, 10, 12, 0, tzinfo=UTC)

    prior = RawSnapshot(
        fetched_at_utc=now_utc,
        cluster=PanelResult(ok=True, data={"state": "READY", "databaseVersion": "POSTGRES_18"}),
        instance=PanelResult(ok=True, data={"state": "READY", "cpuCount": 1}),
        vcpus=PanelResult(ok=True, data=[(now_utc, 0.0)]),
        storage=PanelResult(ok=True, data=[(now_utc, 70_000_000.0)]),
        activity=PanelResult(ok=True, data={"exists": False}),
    )

    def raise_errors(req):
        url = req.full_url
        if "/clusters/synthetic-cluster" in url and "/instances/" not in url:
            raise urllib.error.HTTPError(url, 404, "Not Found", {}, None)
        if "/instances/" in url:
            raise urllib.error.HTTPError(url, 403, "Forbidden", {}, None)
        raise TimeoutError("timed out")

    client = GcpTelemetryClient(cfg, token_fn=lambda: "tok", opener=_FakeOpener(raise_errors))
    snap = client.fetch_snapshot(read_activity_log, now_utc=now_utc, prior=prior)

    # 404 clears prior cluster state rather than reporting stale READY
    assert snap.cluster.ok is False
    assert snap.cluster.error_code == 404
    assert snap.cluster.data is None
    assert snap.cluster.stale is False

    # 403 and Timeout retain prior data marked stale=True
    assert snap.instance.ok is False and snap.instance.stale is True and snap.instance.data is not None
    assert snap.vcpus.ok is False and snap.vcpus.stale is True and snap.vcpus.error_code == "TIMEOUT"

    # AdcAuthError degrades all 4 GCP panels without breaking local activity
    def fail_auth() -> str:
        raise AdcAuthError("ADC unavailable")

    offline_client = GcpTelemetryClient(cfg, token_fn=fail_auth, opener=_FakeOpener(raise_errors))
    offline_snap = offline_client.fetch_snapshot(read_activity_log, now_utc=now_utc)
    assert offline_snap.cluster.error_code == "AUTH_UNAVAILABLE"
    assert offline_snap.activity.ok is True
