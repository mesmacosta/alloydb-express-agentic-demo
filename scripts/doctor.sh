#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

echo "=== IdeaVault & AlloyDB Express Preflight Doctor ==="

check_cmd() {
  local cmd="$1"
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "FAIL: Missing required CLI '$cmd'." >&2
    exit 1
  fi
}

check_cmd node
check_cmd npm
check_cmd tofu
check_cmd gcloud
check_cmd curl

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if (( NODE_MAJOR < 20 )); then
  echo "FAIL: Node.js >= 20 required (found $(node -v))." >&2
  exit 1
fi
echo "OK: node $(node -v)"
echo "OK: $(tofu version | head -n 1)"
echo "OK: $(gcloud version | head -n 1)"

# Enforce .env, permissions, active gcloud, ADC quota project & token identity, and live project number
# shellcheck source=guard.sh
source "$SCRIPT_DIR/guard.sh"
echo "OK: Project guardrails, .env (0600), ADC email, and live GCP project number verified."

"$SCRIPT_DIR/check-no-secrets.sh"

if [[ -x "$REPO_ROOT/bin/alloydb-auth-proxy" ]] || command -v alloydb-auth-proxy >/dev/null 2>&1; then
  echo "OK: alloydb-auth-proxy binary found."
else
  echo "INFO: alloydb-auth-proxy not installed yet -> run ./scripts/install-auth-proxy.sh"
fi

if [[ -d "$REPO_ROOT/ideavault/node_modules" ]]; then
  echo "OK: ideavault/node_modules installed."
else
  echo "INFO: Node dependencies not installed yet -> cd ideavault && npm install"
fi

if command -v uv >/dev/null 2>&1; then
  echo "OK: $(uv --version)"
else
  echo "INFO: uv not installed yet -> optional for ./scripts/dashboard.sh (install: curl -LsSf https://astral.sh/uv/install.sh | sh)"
fi

if [[ -d "$REPO_ROOT/observability/.venv" ]]; then
  echo "OK: observability/.venv installed."
else
  echo "INFO: observability/.venv not synced yet -> run ./scripts/dashboard.sh when ready to use the TUI"
fi

file_mode() {
  local target="$1"
  if [[ "$(uname -s)" == "Darwin" ]]; then
    stat -f '%Lp' "$target" 2>/dev/null || true
  else
    stat -c '%a' "$target" 2>/dev/null || true
  fi
}

LOCAL_DIR="$REPO_ROOT/.local"
if [[ -L "$LOCAL_DIR" ]]; then
  echo "WARN: .local directory is a symlink (remove and recreate regular 0700 directory)."
elif [[ -d "$LOCAL_DIR" ]]; then
  LOCAL_MODE="$(file_mode "$LOCAL_DIR")"
  if [[ "$LOCAL_MODE" == "700" ]]; then
    echo "OK: .local directory found (permissions: $LOCAL_MODE)."
  else
    echo "WARN: .local directory permissions are '$LOCAL_MODE' (recommended: chmod 700 .local)."
  fi
else
  echo "INFO: .local directory not created yet -> created automatically with mode 0700 on first run."
fi

ACTIVITY_LOG="$LOCAL_DIR/activity.jsonl"
if [[ -L "$ACTIVITY_LOG" ]]; then
  echo "WARN: .local/activity.jsonl is a symlink (remove and recreate regular 0600 file)."
elif [[ -f "$ACTIVITY_LOG" ]]; then
  ACT_MODE="$(file_mode "$ACTIVITY_LOG")"
  if [[ "$ACT_MODE" == "600" || "$ACT_MODE" == "400" ]]; then
    echo "OK: .local/activity.jsonl found (permissions: $ACT_MODE)."
  else
    echo "WARN: .local/activity.jsonl permissions are '$ACT_MODE' (recommended: chmod 600 .local/activity.jsonl)."
  fi
else
  echo "INFO: .local/activity.jsonl not created yet -> run npm --prefix ideavault run test:sandbox"
fi

MISSION_CACHE="$LOCAL_DIR/mission-cache.json"
if [[ -L "$MISSION_CACHE" ]]; then
  echo "WARN: .local/mission-cache.json is a symlink (remove and recreate regular 0600 file)."
elif [[ -f "$MISSION_CACHE" ]]; then
  CACHE_MODE="$(file_mode "$MISSION_CACHE")"
  if [[ "$CACHE_MODE" == "600" || "$CACHE_MODE" == "400" ]]; then
    echo "OK: .local/mission-cache.json found (permissions: $CACHE_MODE)."
  else
    echo "WARN: .local/mission-cache.json permissions are '$CACHE_MODE' (recommended: chmod 600 .local/mission-cache.json)."
  fi
else
  echo "INFO: .local/mission-cache.json not created yet -> created automatically when running npm --prefix ideavault start"
fi

echo "=== Preflight Complete ==="
