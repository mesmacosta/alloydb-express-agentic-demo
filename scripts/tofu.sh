#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

# shellcheck source=guard.sh
source "$SCRIPT_DIR/guard.sh"

for arg in "$@"; do
  case "$arg" in
    -var|-var=*|-var-file|-var-file=*|-chdir|-chdir=*)
      echo "HARD GUARDRAIL: Flag '$arg' is blocked by scripts/tofu.sh to preserve .env/OpenTofu project locks." >&2
      exit 1
      ;;
  esac
done

exec tofu -chdir="$REPO_ROOT/terraform" "$@"
