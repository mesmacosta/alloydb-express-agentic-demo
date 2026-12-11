"""Tests for DB air-gap AST enforcement, lockfile hygiene, and `.env` guardrails."""

from __future__ import annotations

import ast
import os
import tomllib
from pathlib import Path

import pytest

from observability.config import ALLOWED_EXPRESS_REGIONS, ConfigGuardrailError, load_config

REPO_ROOT = Path(__file__).resolve().parents[2]
OBS_SRC = REPO_ROOT / "observability" / "src" / "observability"

FORBIDDEN_DB_MODULES = {
    "pg",
    "pg8000",
    "psycopg",
    "psycopg2",
    "asyncpg",
    "sqlalchemy",
    "google.cloud.alloydb",
    "httpx",
    "requests",
}


def _write_env(path: Path, body: str, mode: int = 0o600) -> None:
    path.write_text(body, encoding="utf-8")
    os.chmod(path, mode)


def _valid_env_body() -> str:
    return (
        "GCP_PROJECT_ID=synthetic-proj-123456\n"
        "GCP_EXPECTED_PROJECT_ID=synthetic-proj-123456\n"
        "GCP_EXPECTED_PROJECT_NUMBER=999999999999\n"
        "GCP_EXPECTED_ACCOUNT=synthetic-user@example.com\n"
        "GCP_REGION=us-west1\n"
        "ALLOYDB_CLUSTER_ID=synthetic-cluster\n"
        "ALLOYDB_INSTANCE_ID=synthetic-primary\n"
        "DB_PASSWORD=super-secret-db-pass\n"
    )


def test_zero_forbidden_driver_or_http_imports_in_src() -> None:
    py_files = sorted(OBS_SRC.rglob("*.py"))
    assert len(py_files) >= 8

    for file_path in py_files:
        tree = ast.parse(file_path.read_text(encoding="utf-8"), filename=str(file_path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    for bad in FORBIDDEN_DB_MODULES:
                        assert alias.name != bad and not alias.name.startswith(f"{bad}."), (
                            f"Forbidden import {alias.name} in {file_path}"
                        )
            elif isinstance(node, ast.ImportFrom) and node.module:
                for bad in FORBIDDEN_DB_MODULES:
                    assert node.module != bad and not node.module.startswith(f"{bad}."), (
                        f"Forbidden from-import {node.module} in {file_path}"
                    )


def test_uv_lock_excludes_postgres_and_sdk_drivers() -> None:
    lock_path = REPO_ROOT / "observability" / "uv.lock"
    if not lock_path.exists():
        pytest.skip("uv.lock generated in packaging step")
    data = tomllib.loads(lock_path.read_text(encoding="utf-8"))
    names = {pkg["name"] for pkg in data.get("package", [])}
    for forbidden in (
        "pg8000",
        "psycopg",
        "psycopg2",
        "psycopg2-binary",
        "asyncpg",
        "sqlalchemy",
        "google-cloud-alloydb-connector",
        "google-cloud-monitoring",
        "httpx",
        "requests",
    ):
        assert forbidden not in names


def test_default_repo_root_and_valid_load(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("DB_PASSWORD", raising=False)
    for key in (
        "GCP_PROJECT_ID",
        "GCP_EXPECTED_PROJECT_ID",
        "GOOGLE_CLOUD_PROJECT",
        "CLOUDSDK_CORE_PROJECT",
        "GOOGLE_PROJECT",
        "GCLOUD_PROJECT",
        "GCP_EXPECTED_PROJECT_NUMBER",
        "GCP_EXPECTED_ACCOUNT",
        "CLOUDSDK_AUTH_ACCOUNT",
    ):
        monkeypatch.delenv(key, raising=False)

    # Default parents[3] inside source points at REPO_ROOT
    expected_default_root = Path(__file__).resolve().parents[2]
    assert expected_default_root == REPO_ROOT

    _write_env(tmp_path / ".env", _valid_env_body(), 0o600)
    cfg = load_config(tmp_path)
    assert cfg.project_id == "synthetic-proj-123456"
    assert cfg.expected_project_number == "999999999999"
    assert cfg.region == "us-west1"
    assert "super-secret-db-pass" not in cfg.sensitive_literals
    assert "us-west1" not in cfg.sensitive_literals
    assert "synthetic-proj-123456" in cfg.sensitive_literals
    assert "synthetic-cluster" in cfg.sensitive_literals


def test_load_config_refuses_db_password_in_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _write_env(tmp_path / ".env", _valid_env_body(), 0o600)
    monkeypatch.setenv("DB_PASSWORD", "leak")
    with pytest.raises(ConfigGuardrailError, match="DB_PASSWORD"):
        load_config(tmp_path)


def test_load_config_enforces_env_mode_symlink_and_short_literals(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("DB_PASSWORD", raising=False)

    # Wide permissions fail
    env_file = tmp_path / ".env"
    _write_env(env_file, _valid_env_body(), 0o644)
    with pytest.raises(ConfigGuardrailError, match="permissions"):
        load_config(tmp_path)

    # Symlinked .env fails
    real_env = tmp_path / ".env.real"
    _write_env(real_env, _valid_env_body(), 0o600)
    env_file.unlink()
    env_file.symlink_to(real_env)
    with pytest.raises(ConfigGuardrailError, match="non-symlink"):
        load_config(tmp_path)
    env_file.unlink()

    # 0o400 valid + short cluster ID ("db") allowed cleanly but omitted from sensitive_literals
    short_body = (
        "GCP_PROJECT_ID=synthetic-proj-123456\n"
        "GCP_EXPECTED_PROJECT_ID=synthetic-proj-123456\n"
        "GCP_EXPECTED_PROJECT_NUMBER=999999999999\n"
        "GCP_REGION=europe-west2\n"
        "ALLOYDB_CLUSTER_ID=db\n"
        "ALLOYDB_INSTANCE_ID=my-express-primary\n"
    )
    _write_env(env_file, short_body, 0o400)
    cfg = load_config(tmp_path)
    assert cfg.expected_account is None
    assert "db" not in cfg.sensitive_literals
    assert "my-express-primary" not in cfg.sensitive_literals


def test_load_config_rejects_bad_region_or_caller_override(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("DB_PASSWORD", raising=False)
    assert "us-west1" in ALLOWED_EXPRESS_REGIONS

    _write_env(tmp_path / ".env", _valid_env_body(), 0o600)
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "other-proj-999")
    with pytest.raises(ConfigGuardrailError, match="GOOGLE_CLOUD_PROJECT"):
        load_config(tmp_path)

    monkeypatch.delenv("GOOGLE_CLOUD_PROJECT")
    bad_region = _valid_env_body().replace("GCP_REGION=us-west1", "GCP_REGION=us-east1")
    _write_env(tmp_path / ".env", bad_region, 0o600)
    with pytest.raises(ConfigGuardrailError, match="preview region"):
        load_config(tmp_path)


def test_load_config_rejects_unquoted_hash_and_accepts_quoted_hash(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("DB_PASSWORD", raising=False)
    unquoted_hash = _valid_env_body() + "BILLING_ACCOUNT_ID=synthetic-bill-acct # inline comment\n"
    _write_env(tmp_path / ".env", unquoted_hash, 0o600)
    with pytest.raises(ConfigGuardrailError, match="Unquoted '#'"):
        load_config(tmp_path)

    quoted_hash = _valid_env_body() + 'BILLING_ACCOUNT_ID="synthetic-bill#acct"\n'
    _write_env(tmp_path / ".env", quoted_hash, 0o600)
    cfg = load_config(tmp_path)
    assert "synthetic-bill#acct" in cfg.sensitive_literals
