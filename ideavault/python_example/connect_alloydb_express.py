"""
Python Companion Example: Connecting to AlloyDB Express with Zero-Trust mTLS

Unlike Node.js (which pairs `pg` with the AlloyDB Auth Proxy CLI), Python gets
Google's native in-code `google-cloud-alloydb-connector`, giving you IAM + mTLS 1.3
over AlloyDB Express's Public endpoint without running a separate proxy binary.

Install:
    pip install -r requirements.txt
"""

import os
import re
import stat
from io import StringIO
from pathlib import Path

import sqlalchemy
from dotenv import dotenv_values
from google.cloud.alloydb.connector import Connector, IPTypes

REPO_ROOT = Path(__file__).resolve().parents[2]
ROOT_ENV = REPO_ROOT / ".env"

_ENV_LINE_RE = re.compile(r"^([A-Z][A-Z0-9_]*)=(.*)$")
_CALLER_PROJECT_OVERRIDES = (
    "GCP_PROJECT_ID",
    "GCP_EXPECTED_PROJECT_ID",
    "GOOGLE_CLOUD_PROJECT",
    "CLOUDSDK_CORE_PROJECT",
    "GOOGLE_PROJECT",
    "GCLOUD_PROJECT",
)


def _load_strict_root_env(env_path: Path = ROOT_ENV) -> dict[str, str]:
    """Safely loads repo-root `.env` with `0600`/`0400`, symlink, and syntax checks."""
    try:
        st = os.lstat(env_path)
    except FileNotFoundError as exc:
        raise RuntimeError(
            "HARD GUARDRAIL: Missing repo-root .env file. "
            "Run `cp .env.example .env && chmod 600 .env`."
        ) from exc

    if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
        raise RuntimeError("HARD GUARDRAIL: .env must be a regular non-symlink file.")

    mode = stat.S_IMODE(st.st_mode)
    if mode not in (0o600, 0o400):
        raise RuntimeError(
            f"HARD GUARDRAIL: .env permissions are {oct(mode)} "
            "(must be owner-only 0o600 or 0o400)."
        )

    open_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(env_path, open_flags)
    with os.fdopen(fd, "r", encoding="utf-8") as handle:
        raw_text = handle.read()

    for line_no, raw_line in enumerate(raw_text.splitlines(), start=1):
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if "$(" in line or "`" in line:
            raise RuntimeError(
                f"HARD GUARDRAIL: Shell command substitution forbidden in .env line {line_no}."
            )
        match = _ENV_LINE_RE.match(line)
        if not match:
            raise RuntimeError(
                f"HARD GUARDRAIL: Invalid syntax in .env line {line_no} (expected KEY=VALUE)."
            )
        key, val = match.groups()
        is_quoted = len(val) >= 2 and (
            (val[0] == val[-1] == '"') or (val[0] == val[-1] == "'")
        )
        if not is_quoted and "#" in val:
            raise RuntimeError(
                f"HARD GUARDRAIL: Unquoted '#' in .env line {line_no} (key {key}). "
                "Wrap values containing '#' in double quotes."
            )

    parsed = dotenv_values(stream=StringIO(raw_text))
    return {k: v for k, v in parsed.items() if v is not None}


def assert_guardrails() -> tuple[str, str, dict[str, str]]:
    """Validates project lock, project number, caller overrides, and DB credentials."""
    env = _load_strict_root_env()

    project_id = env.get("GCP_PROJECT_ID", "").strip()
    expected_project = env.get("GCP_EXPECTED_PROJECT_ID", "").strip()
    expected_number = env.get("GCP_EXPECTED_PROJECT_NUMBER", "").strip()

    if not project_id or not expected_project:
        raise RuntimeError(
            "HARD GUARDRAIL: GCP_PROJECT_ID and GCP_EXPECTED_PROJECT_ID must be set in .env."
        )
    if "your-gcp" in project_id or "your-gcp" in expected_project:
        raise RuntimeError("HARD GUARDRAIL: Replace placeholder project IDs in .env.")
    if project_id != expected_project:
        raise RuntimeError(
            f"HARD GUARDRAIL: GCP_PROJECT_ID ('{project_id}') "
            f"!= GCP_EXPECTED_PROJECT_ID ('{expected_project}')."
        )
    if not re.fullmatch(r"[0-9]+", expected_number) or re.fullmatch(r"0+", expected_number):
        raise RuntimeError(
            "HARD GUARDRAIL: Set non-zero numeric GCP_EXPECTED_PROJECT_NUMBER in .env."
        )

    for key in _CALLER_PROJECT_OVERRIDES:
        caller_val = os.environ.get(key, "").strip()
        if caller_val and caller_val != expected_project:
            raise RuntimeError(
                f"HARD GUARDRAIL: Caller env {key} ('{caller_val}') "
                f"conflicts with expected project '{expected_project}'."
            )

    region = env.get("GCP_REGION", "us-west1").strip()
    cluster_id = env.get("ALLOYDB_CLUSTER_ID", "").strip()
    instance_id = env.get("ALLOYDB_INSTANCE_ID", "").strip()

    instance_uri = os.environ.get("ALLOYDB_INSTANCE_URI") or (
        f"projects/{expected_project}/locations/{region}"
        f"/clusters/{cluster_id}/instances/{instance_id}"
    )
    if not instance_uri.startswith(f"projects/{expected_project}/"):
        raise RuntimeError(
            f"HARD GUARDRAIL: ALLOYDB_INSTANCE_URI must belong to '{expected_project}'."
        )

    db_password = env.get("DB_PASSWORD", "")
    if not db_password or "replace-with" in db_password:
        raise RuntimeError("HARD GUARDRAIL: Set a non-placeholder DB_PASSWORD in .env.")

    return instance_uri, db_password, env


def search_ideas_from_python(query_text: str) -> None:
    """Runs one semantic query against AlloyDB Express over IAM + mTLS 1.3."""
    cleaned_query = query_text.strip()
    if not cleaned_query or len(cleaned_query) > 500:
        raise ValueError("Query must be between 1 and 500 characters.")

    instance_uri, db_password, env = assert_guardrails()
    db_user = env.get("DB_USER", "postgres")
    db_name = env.get("DB_NAME", "postgres")
    connect_timeout = int(env.get("DB_CONNECT_TIMEOUT_MS", "45000")) // 1000

    with Connector() as connector:
        engine = sqlalchemy.create_engine(
            "postgresql+pg8000://",
            creator=lambda: connector.connect(
                instance_uri,
                "pg8000",
                user=db_user,
                password=db_password,
                db=db_name,
                ip_type=IPTypes.PUBLIC,  # Connects over Express Public endpoint w/ mTLS
                timeout=max(connect_timeout, 30),
            ),
        )

        with engine.connect() as conn:
            rows = conn.execute(
                sqlalchemy.text(
                    """
                    WITH query_vec AS MATERIALIZED (
                      SELECT embedding('text-embedding-005', :q)::vector(768) AS vec
                    )
                    SELECT title, status,
                           ROUND(
                             (1 - (idea_embedding <=> (SELECT vec FROM query_vec)))::numeric,
                             3
                           ) AS similarity
                      FROM ideas
                     ORDER BY idea_embedding <=> (SELECT vec FROM query_vec) ASC
                     LIMIT 3
                    """
                ),
                {"q": cleaned_query},
            ).fetchall()

            for row in rows:
                print(f"[{row.similarity}] ({row.status}) {row.title}")


if __name__ == "__main__":
    search_ideas_from_python("zero-trust remote control for coding agents")
