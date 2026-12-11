#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

# shellcheck source=guard.sh
source "$SCRIPT_DIR/guard.sh"

if [[ -x "$REPO_ROOT/bin/alloydb-auth-proxy" ]]; then
  PROXY_BIN="$REPO_ROOT/bin/alloydb-auth-proxy"
elif command -v alloydb-auth-proxy >/dev/null 2>&1; then
  PROXY_BIN="$(command -v alloydb-auth-proxy)"
else
  echo "alloydb-auth-proxy not found. Run ./scripts/install-auth-proxy.sh first." >&2
  exit 1
fi

INSTANCE_URI="projects/${GCP_EXPECTED_PROJECT_ID}/locations/${GCP_REGION}/clusters/${ALLOYDB_CLUSTER_ID}/instances/${ALLOYDB_INSTANCE_ID}"
LISTEN_HOST="${DB_HOST:-127.0.0.1}"
LISTEN_PORT="${DB_PORT:-5432}"

case "$LISTEN_HOST" in
  127.0.0.1|localhost|::1) ;;
  *)
    if [[ "${ALLOW_NON_LOOPBACK_PROXY:-false}" != "true" ]]; then
      echo "HARD GUARDRAIL: Refusing to bind Auth Proxy on non-loopback host '$LISTEN_HOST' without ALLOW_NON_LOOPBACK_PROXY=true." >&2
      exit 1
    fi
    ;;
esac

EXTRA_FLAGS=()
if [[ "${ALLOYDB_IMPERSONATE_SA:-false}" == "true" ]]; then
  APP_SA_EMAIL="${TF_VAR_app_service_account_id}@${GCP_EXPECTED_PROJECT_ID}.iam.gserviceaccount.com"
  EXTRA_FLAGS+=(--impersonate-service-account="$APP_SA_EMAIL")
fi

echo "Starting Zero-Trust AlloyDB Auth Proxy (--public-ip) on ${LISTEN_HOST}:${LISTEN_PORT}..."
exec "$PROXY_BIN" \
  --public-ip \
  --address="$LISTEN_HOST" \
  --port="$LISTEN_PORT" \
  ${EXTRA_FLAGS[@]+"${EXTRA_FLAGS[@]}"} \
  "$INSTANCE_URI"
