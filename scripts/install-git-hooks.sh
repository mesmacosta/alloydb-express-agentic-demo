#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
GIT_DIR="$REPO_ROOT/.git"

if [[ ! -d "$GIT_DIR" ]]; then
  echo "No .git directory found at $REPO_ROOT yet."
  echo "Run 'git init' first, then re-run ./scripts/install-git-hooks.sh."
  exit 0
fi

HOOK_PATH="$GIT_DIR/hooks/pre-commit"
cat > "$HOOK_PATH" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
REPO_ROOT="$(git rev-parse --show-toplevel)"
exec "$REPO_ROOT/scripts/check-no-secrets.sh" --staged
EOF

chmod +x "$HOOK_PATH"
echo "Installed pre-commit secret-scan hook at $HOOK_PATH"
