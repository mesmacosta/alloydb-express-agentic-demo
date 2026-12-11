#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

for arg in "$@"; do
  if [[ "$arg" == "-h" || "$arg" == "--help" ]]; then
    if [[ -d "$REPO_ROOT/observability/.venv" ]] && command -v uv >/dev/null 2>&1; then
      exec uv run --project "$REPO_ROOT/observability" --frozen --quiet python -m observability --help
    fi
    cat <<'EOF'
usage: ./scripts/dashboard.sh [--once] [--unmasked] [--export-svg] [-h|--help]

Zero-wake AlloyDB Express terminal observability dashboard (process-isolated from DB_PASSWORD).
Requires `uv`: https://docs.astral.sh/uv/getting-started/installation/
EOF
    exit 0
  fi
done

if ! command -v uv >/dev/null 2>&1; then
  echo "Missing 'uv' CLI. Install uv: curl -LsSf https://astral.sh/uv/install.sh | sh" >&2
  exit 1
fi

# Skip sourcing scripts/guard.sh so DB_PASSWORD never enters the shell environment
# and offline / missing-ADC `.local/activity.jsonl` inspection degrades per panel.
QUIET_FLAG=""
if [[ -d "$REPO_ROOT/observability/.venv" ]]; then
  QUIET_FLAG="--quiet"
fi

exec uv run --project "$REPO_ROOT/observability" --frozen ${QUIET_FLAG:+"$QUIET_FLAG"} python -m observability "$@"
