#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=guard.sh
source "$SCRIPT_DIR/guard.sh"

if [[ -z "${DB_PASSWORD:-}" || "$DB_PASSWORD" == *replace-with* || ${#DB_PASSWORD} -lt 16 ]] || \
   [[ ! "$DB_PASSWORD" =~ [A-Z] || ! "$DB_PASSWORD" =~ [a-z] || ! "$DB_PASSWORD" =~ [0-9] || ! "$DB_PASSWORD" =~ [^A-Za-z0-9] ]]; then
  echo "HARD GUARDRAIL: DB_PASSWORD in .env must be >= 16 chars and include uppercase, lowercase, digit, and symbol (AlloyDB complexity policy)." >&2
  exit 1
fi

if gcloud beta alloydb clusters describe "$ALLOYDB_CLUSTER_ID" \
  --region="$GCP_REGION" \
  --project="$GCP_EXPECTED_PROJECT_ID" >/dev/null 2>&1; then
  echo "Cluster '$ALLOYDB_CLUSTER_ID' already exists in region '$GCP_REGION'."
else
  FLAGS_FILE="$(mktemp)"
  chmod 0600 "$FLAGS_FILE"
  cleanup_flags() {
    rm -f "${FLAGS_FILE:-}"
  }
  trap cleanup_flags EXIT

  # Pass --password via a 0600 flags-file so secrets never appear in `ps aux` process args.
  node -e '
    const fs = require("fs");
    fs.writeFileSync(
      process.argv[1],
      JSON.stringify({ "--password": process.env.DB_PASSWORD }),
      { mode: 0o600 }
    );
  ' "$FLAGS_FILE"

  echo "Creating AlloyDB Express cluster '$ALLOYDB_CLUSTER_ID' in '$GCP_REGION'..."
  gcloud beta alloydb clusters create "$ALLOYDB_CLUSTER_ID" \
    --project="$GCP_EXPECTED_PROJECT_ID" \
    --region="$GCP_REGION" \
    --database-version=POSTGRES_18 \
    --flags-file="$FLAGS_FILE" \
    --enable-express

  rm -f "$FLAGS_FILE"
  FLAGS_FILE=""
fi

if gcloud beta alloydb instances describe "$ALLOYDB_INSTANCE_ID" \
  --cluster="$ALLOYDB_CLUSTER_ID" \
  --region="$GCP_REGION" \
  --project="$GCP_EXPECTED_PROJECT_ID" >/dev/null 2>&1; then
  echo "Primary instance '$ALLOYDB_INSTANCE_ID' already exists."
else
  echo "Creating AlloyDB Express 1-vCPU primary instance '$ALLOYDB_INSTANCE_ID' (require-connectors + ENCRYPTED_ONLY)..."
  gcloud beta alloydb instances create "$ALLOYDB_INSTANCE_ID" \
    --project="$GCP_EXPECTED_PROJECT_ID" \
    --cluster="$ALLOYDB_CLUSTER_ID" \
    --region="$GCP_REGION" \
    --instance-type=PRIMARY \
    --cpu-count=1 \
    --enable-public-dns \
    --require-connectors \
    --ssl-mode=ENCRYPTED_ONLY \
    --database-flags="google_ml_integration.enable_model_support=on,google_ml_integration.enable_ai_query_engine=on,alloydb.iam_authentication=on"
fi

STATE="$(gcloud beta alloydb instances describe "$ALLOYDB_INSTANCE_ID" \
  --cluster="$ALLOYDB_CLUSTER_ID" \
  --region="$GCP_REGION" \
  --project="$GCP_EXPECTED_PROJECT_ID" \
  --format="value(state)")"

echo "AlloyDB Express readiness: cluster='$ALLOYDB_CLUSTER_ID' instance='$ALLOYDB_INSTANCE_ID' region='$GCP_REGION' state='$STATE'"
