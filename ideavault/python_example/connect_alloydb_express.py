"""
Python Companion Example: Connecting to AlloyDB Express with Zero-Trust mTLS

Unlike Node.js (which pairs `pg` with the AlloyDB Auth Proxy CLI), Python gets
Google's native in-code `google-cloud-alloydb-connector`—giving you IAM + mTLS 1.3
over AlloyDB Express's Public endpoint without running a separate proxy binary.

Install:
    pip install -r requirements.txt
"""

import os
from pathlib import Path

import sqlalchemy
from dotenv import load_dotenv
from google.cloud.alloydb.connector import Connector, IPTypes

REPO_ROOT = Path(__file__).resolve().parents[2]
ROOT_ENV = REPO_ROOT / ".env"
if ROOT_ENV.exists():
    load_dotenv(ROOT_ENV)
else:
    load_dotenv()


def assert_guardrails() -> tuple[str, str]:
    project_id = os.environ.get("GCP_PROJECT_ID", "")
    expected_project = os.environ.get("GCP_EXPECTED_PROJECT_ID", "")
    if not project_id or not expected_project:
        raise RuntimeError(
            "HARD GUARDRAIL: GCP_PROJECT_ID and GCP_EXPECTED_PROJECT_ID must be set in .env."
        )
    if "your-gcp" in project_id or "your-gcp" in expected_project:
        raise RuntimeError("HARD GUARDRAIL: Replace placeholder project IDs in .env.")
    if project_id != expected_project:
        raise RuntimeError(
            f"HARD GUARDRAIL: GCP_PROJECT_ID ('{project_id}') != GCP_EXPECTED_PROJECT_ID ('{expected_project}')."
        )

    region = os.environ.get("GCP_REGION", "us-west1")
    cluster_id = os.environ.get("ALLOYDB_CLUSTER_ID", "")
    instance_id = os.environ.get("ALLOYDB_INSTANCE_ID", "")

    instance_uri = os.environ.get("ALLOYDB_INSTANCE_URI") or (
        f"projects/{expected_project}/locations/{region}/clusters/{cluster_id}/instances/{instance_id}"
    )
    if not instance_uri.startswith(f"projects/{expected_project}/"):
        raise RuntimeError(
            f"HARD GUARDRAIL: ALLOYDB_INSTANCE_URI must belong to '{expected_project}'."
        )

    db_password = os.environ.get("DB_PASSWORD", "")
    if not db_password or "replace-with" in db_password:
        raise RuntimeError("HARD GUARDRAIL: Set a non-placeholder DB_PASSWORD in .env.")

    return instance_uri, db_password


def search_ideas_from_python(query_text: str) -> None:
    cleaned_query = query_text.strip()
    if not cleaned_query or len(cleaned_query) > 500:
        raise ValueError("Query must be between 1 and 500 characters.")

    instance_uri, db_password = assert_guardrails()
    db_user = os.getenv("DB_USER", "postgres")
    db_name = os.getenv("DB_NAME", "postgres")
    connect_timeout = int(os.getenv("DB_CONNECT_TIMEOUT_MS", "30000")) // 1000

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
                           ROUND((1 - (idea_embedding <=> (SELECT vec FROM query_vec)))::numeric, 3) AS similarity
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
