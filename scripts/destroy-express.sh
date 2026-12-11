#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=guard.sh
source "$SCRIPT_DIR/guard.sh"

CONFIRMED="false"
if [[ "${1:-}" == "--yes" ]]; then
  CONFIRMED="true"
else
  read -r -p "Destroy AlloyDB Express cluster '$ALLOYDB_CLUSTER_ID' and instance '$ALLOYDB_INSTANCE_ID' in project '$GCP_EXPECTED_PROJECT_ID' ($GCP_REGION)? [y/N] " REPLY
  if [[ "$REPLY" =~ ^[Yy]$ ]]; then
    CONFIRMED="true"
  fi
fi

if [[ "$CONFIRMED" != "true" ]]; then
  echo "Aborted."
  exit 0
fi

if gcloud beta alloydb instances describe "$ALLOYDB_INSTANCE_ID" \
  --cluster="$ALLOYDB_CLUSTER_ID" \
  --region="$GCP_REGION" \
  --project="$GCP_EXPECTED_PROJECT_ID" >/dev/null 2>&1; then
  echo "Deleting instance '$ALLOYDB_INSTANCE_ID'..."
  gcloud beta alloydb instances delete "$ALLOYDB_INSTANCE_ID" \
    --cluster="$ALLOYDB_CLUSTER_ID" \
    --region="$GCP_REGION" \
    --project="$GCP_EXPECTED_PROJECT_ID" \
    --quiet
else
  echo "Instance '$ALLOYDB_INSTANCE_ID' not found; skipping."
fi

if gcloud beta alloydb clusters describe "$ALLOYDB_CLUSTER_ID" \
  --region="$GCP_REGION" \
  --project="$GCP_EXPECTED_PROJECT_ID" >/dev/null 2>&1; then
  echo "Deleting cluster '$ALLOYDB_CLUSTER_ID'..."
  gcloud beta alloydb clusters delete "$ALLOYDB_CLUSTER_ID" \
    --region="$GCP_REGION" \
    --project="$GCP_EXPECTED_PROJECT_ID" \
    --quiet
else
  echo "Cluster '$ALLOYDB_CLUSTER_ID' not found; skipping."
fi

echo "Cleanup complete."
