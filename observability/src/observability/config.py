"""Guarded `.env` configuration loader and quota/pricing constants."""

from __future__ import annotations

import os
import re
import stat
from pathlib import Path

from observability.models import AppConfig

FREE_CU_HOURS_LIMIT = 50.0
FREE_STORAGE_GB_LIMIT = 2.0
VERTEX_EMBED_RATE_PER_1K_CHARS = 0.000025
REFRESH_COOLDOWN_S = 5
HTTP_TIMEOUT_S = 10
MAX_RESPONSE_BYTES = 33_554_432
MAX_ACTIVITY_READ_BYTES = 5_242_880
MAX_ACTIVITY_TABLE_ROWS = 50
LAG_FUSION_WINDOW_S = 180

ALLOWED_EXPRESS_REGIONS = frozenset(
    {
        "us-west1",
        "europe-west2",
        "asia-east1",
        "asia-east2",
        "asia-northeast1",
        "asia-southeast1",
        "australia-southeast1",
    }
)

_REQUIRED_ENV_KEYS = (
    "GCP_PROJECT_ID",
    "GCP_EXPECTED_PROJECT_ID",
    "GCP_EXPECTED_PROJECT_NUMBER",
    "GCP_REGION",
    "ALLOYDB_CLUSTER_ID",
    "ALLOYDB_INSTANCE_ID",
)
_OPTIONAL_ENV_KEYS = ("GCP_EXPECTED_ACCOUNT", "BILLING_ACCOUNT_ID")
_ALLOWLISTED_ENV_KEYS = frozenset(_REQUIRED_ENV_KEYS + _OPTIONAL_ENV_KEYS)

_PROJECT_ID_RE = re.compile(r"^[a-z][a-z0-9-]{4,28}[a-z0-9]$")
_PROJECT_NUM_RE = re.compile(r"^[0-9]+$")
_RESOURCE_ID_RE = re.compile(r"^[a-z]([-a-z0-9]*[a-z0-9])?$")
_ENV_LINE_RE = re.compile(r"^([A-Z][A-Z0-9_]*)=(.*)$")

_CALLER_PROJECT_OVERRIDES = (
    "GCP_PROJECT_ID",
    "GCP_EXPECTED_PROJECT_ID",
    "GOOGLE_CLOUD_PROJECT",
    "CLOUDSDK_CORE_PROJECT",
    "GOOGLE_PROJECT",
    "GCLOUD_PROJECT",
)

_DEFAULT_EXAMPLE_IDS = frozenset({"my-express-cluster", "my-express-primary"})


class ConfigGuardrailError(RuntimeError):
    """Raised when `.env`, caller overrides, or DB credential isolation checks fail."""


def _parse_allowlisted_env(env_path: Path) -> dict[str, str]:
    """Safely parses `.env` without shell eval, storing only non-DB allowlisted keys."""
    try:
        st = os.lstat(env_path)
    except FileNotFoundError as exc:
        raise ConfigGuardrailError(
            "HARD GUARDRAIL: Missing repo-root .env file. Run `cp .env.example .env && chmod 600 .env`."
        ) from exc

    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        raise ConfigGuardrailError("HARD GUARDRAIL: .env must be a regular non-symlink file.")

    mode = stat.S_IMODE(st.st_mode)
    if mode not in (0o600, 0o400):
        raise ConfigGuardrailError(
            f"HARD GUARDRAIL: .env permissions are {oct(mode)} (must be owner-only 0o600 or 0o400)."
        )

    parsed: dict[str, str] = {}
    with env_path.open("r", encoding="utf-8") as handle:
        for line_no, raw_line in enumerate(handle, start=1):
            line = raw_line.rstrip("\r\n").strip()
            if not line or line.startswith("#"):
                continue

            match = _ENV_LINE_RE.match(line)
            if not match:
                raise ConfigGuardrailError(
                    f"HARD GUARDRAIL: Invalid syntax in .env line {line_no} (expected KEY=VALUE)."
                )

            key, val = match.groups()
            is_quoted = len(val) >= 2 and (
                (val[0] == val[-1] == '"') or (val[0] == val[-1] == "'")
            )
            if not is_quoted and "#" in val:
                raise ConfigGuardrailError(
                    f"HARD GUARDRAIL: Unquoted '#' in .env line {line_no} (key {key}). "
                    "Wrap values containing '#' in double quotes or move comments to their own line."
                )
            if is_quoted:
                val = val[1:-1]

            if "$(" in val or "`" in val:
                raise ConfigGuardrailError(
                    f"HARD GUARDRAIL: Shell command substitution forbidden in .env line {line_no}."
                )

            if key in _ALLOWLISTED_ENV_KEYS and val:
                parsed[key] = val

    return parsed


def _build_sensitive_literals(values: tuple[str | None, ...]) -> tuple[str, ...]:
    """Filters `.env` identifiers identically to `scripts/check-no-secrets.sh`."""
    seen: set[str] = set()
    filtered: list[str] = []
    for raw in values:
        if not raw:
            continue
        if len(raw) < 6:
            continue
        if "replace-with" in raw or "your-gcp" in raw or raw in _DEFAULT_EXAMPLE_IDS:
            continue
        if raw not in seen:
            seen.add(raw)
            filtered.append(raw)
    return tuple(sorted(filtered, key=len, reverse=True))


def _resolve_activity_path(resolved_root: Path) -> Path:
    override = os.environ.get("IDEAVAULT_ACTIVITY_LOG")
    if override is not None:
        trimmed = override.strip()
        if trimmed and trimmed.lower() != "off":
            return (Path.cwd() / trimmed).resolve()
    return resolved_root / ".local" / "activity.jsonl"


def load_config(repo_root: Path | None = None) -> AppConfig:
    """Enforces DB air-gap and project/region `.env` guardrails and returns `AppConfig`."""
    if "DB_PASSWORD" in os.environ:
        raise ConfigGuardrailError(
            "HARD GUARDRAIL: DB_PASSWORD must not be present in observability process environment."
        )

    resolved_root = Path(__file__).resolve().parents[3] if repo_root is None else Path(repo_root).resolve()
    env_values = _parse_allowlisted_env(resolved_root / ".env")

    for req_key in _REQUIRED_ENV_KEYS:
        if not env_values.get(req_key):
            raise ConfigGuardrailError(
                f"HARD GUARDRAIL: Required variable '{req_key}' is empty or missing in .env."
            )

    project_id = env_values["GCP_PROJECT_ID"]
    expected_project_id = env_values["GCP_EXPECTED_PROJECT_ID"]
    expected_number = env_values["GCP_EXPECTED_PROJECT_NUMBER"]
    expected_account = env_values.get("GCP_EXPECTED_ACCOUNT") or None
    region = env_values["GCP_REGION"]
    cluster_id = env_values["ALLOYDB_CLUSTER_ID"]
    instance_id = env_values["ALLOYDB_INSTANCE_ID"]

    if project_id != expected_project_id:
        raise ConfigGuardrailError(
            "HARD GUARDRAIL: GCP_PROJECT_ID must equal GCP_EXPECTED_PROJECT_ID in .env."
        )

    if not _PROJECT_ID_RE.match(expected_project_id) or "your-gcp" in expected_project_id:
        raise ConfigGuardrailError("HARD GUARDRAIL: Invalid or placeholder GCP_EXPECTED_PROJECT_ID.")

    if not _PROJECT_NUM_RE.match(expected_number) or re.fullmatch(r"0+", expected_number):
        raise ConfigGuardrailError("HARD GUARDRAIL: Invalid or zeroed GCP_EXPECTED_PROJECT_NUMBER.")

    if region not in ALLOWED_EXPRESS_REGIONS:
        raise ConfigGuardrailError("HARD GUARDRAIL: GCP_REGION is not an AlloyDB Express preview region.")

    if not _RESOURCE_ID_RE.match(cluster_id):
        raise ConfigGuardrailError("HARD GUARDRAIL: Invalid ALLOYDB_CLUSTER_ID format.")

    if not _RESOURCE_ID_RE.match(instance_id):
        raise ConfigGuardrailError("HARD GUARDRAIL: Invalid ALLOYDB_INSTANCE_ID format.")

    for override_var in _CALLER_PROJECT_OVERRIDES:
        caller_val = os.environ.get(override_var, "").strip()
        if caller_val and caller_val != expected_project_id:
            raise ConfigGuardrailError(
                f"HARD GUARDRAIL: Caller env {override_var} conflicts with configured project."
            )

    caller_num = os.environ.get("GCP_EXPECTED_PROJECT_NUMBER", "").strip()
    if caller_num and caller_num != expected_number:
        raise ConfigGuardrailError(
            "HARD GUARDRAIL: Caller env GCP_EXPECTED_PROJECT_NUMBER conflicts with .env."
        )

    caller_acct = (
        os.environ.get("GCP_EXPECTED_ACCOUNT", "").strip()
        or os.environ.get("CLOUDSDK_AUTH_ACCOUNT", "").strip()
    )
    if expected_account and caller_acct and caller_acct != expected_account:
        raise ConfigGuardrailError(
            "HARD GUARDRAIL: Caller account env var conflicts with GCP_EXPECTED_ACCOUNT."
        )

    sensitive = _build_sensitive_literals(
        (
            project_id,
            expected_number,
            expected_account,
            cluster_id,
            instance_id,
            env_values.get("BILLING_ACCOUNT_ID"),
        )
    )

    return AppConfig(
        repo_root=resolved_root,
        project_id=expected_project_id,
        expected_project_number=expected_number,
        expected_account=expected_account,
        region=region,
        cluster_id=cluster_id,
        instance_id=instance_id,
        activity_log_path=_resolve_activity_path(resolved_root),
        screenshots_dir=resolved_root / ".local" / "screenshots",
        sensitive_literals=sensitive,
    )
