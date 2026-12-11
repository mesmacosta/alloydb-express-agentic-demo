#!/usr/bin/env bash
set -euo pipefail

# Sourced by operational scripts to ensure EVERY GCP/OpenTofu action runs
# strictly against the expected project configured in gitignored `.env`.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="$REPO_ROOT/.env"

# Capture any caller-supplied shell overrides BEFORE loading `.env`
CALLER_GCP_PROJECT_ID="${GCP_PROJECT_ID:-}"
CALLER_GCP_EXPECTED_PROJECT_ID="${GCP_EXPECTED_PROJECT_ID:-}"
CALLER_GCP_EXPECTED_PROJECT_NUMBER="${GCP_EXPECTED_PROJECT_NUMBER:-}"
CALLER_CLOUDSDK_CORE_PROJECT="${CLOUDSDK_CORE_PROJECT:-}"
CALLER_GOOGLE_CLOUD_PROJECT="${GOOGLE_CLOUD_PROJECT:-}"
CALLER_GOOGLE_PROJECT="${GOOGLE_PROJECT:-}"
CALLER_GCLOUD_PROJECT="${GCLOUD_PROJECT:-}"
CALLER_TF_VAR_PROJECT_ID="${TF_VAR_project_id:-}"
CALLER_TF_VAR_LOCKED_PROJECT_ID="${TF_VAR_locked_project_id:-}"
CALLER_TF_VAR_LOCKED_PROJECT_NUMBER="${TF_VAR_locked_project_number:-}"
CALLER_CLOUDSDK_AUTH_ACCOUNT="${CLOUDSDK_AUTH_ACCOUNT:-}"
CALLER_CLOUDSDK_ACTIVE_CONFIG_NAME="${CLOUDSDK_ACTIVE_CONFIG_NAME:-}"
CALLER_GOOGLE_IMPERSONATE_SA="${GOOGLE_IMPERSONATE_SERVICE_ACCOUNT:-}"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "HARD GUARDRAIL: Missing $ENV_FILE. Copy .env.example to .env (chmod 600 .env) and fill in your values." >&2
  exit 1
fi

if [[ -L "$ENV_FILE" ]]; then
  echo "HARD GUARDRAIL: $ENV_FILE must be a regular file, not a symlink." >&2
  exit 1
fi

if [[ "$(uname -s)" == "Darwin" ]]; then
  ENV_MODE="$(stat -f '%Lp' "$ENV_FILE")"
else
  ENV_MODE="$(stat -c '%a' "$ENV_FILE")"
fi

if [[ ! "$ENV_MODE" =~ ^[46]00$ ]]; then
  echo "HARD GUARDRAIL: $ENV_FILE permissions are '$ENV_MODE' (must be owner-only: 600 or 400)." >&2
  echo "Fix with: chmod 600 .env" >&2
  exit 1
fi

# Strictly parse KEY=VALUE lines without executing `.env` via `source`
LINE_NO=0
while IFS= read -r raw_line || [[ -n "$raw_line" ]]; do
  LINE_NO=$((LINE_NO + 1))
  line="${raw_line%$'\r'}"
  line="${line#"${line%%[![:space:]]*}"}"
  line="${line%"${line##*[![:space:]]}"}"

  [[ -z "$line" || "$line" == \#* ]] && continue

  if [[ ! "$line" =~ ^([A-Z][A-Z0-9_]*)=(.*)$ ]]; then
    echo "HARD GUARDRAIL: Invalid syntax in $ENV_FILE line $LINE_NO (expected KEY=VALUE)." >&2
    exit 1
  fi

  key="${BASH_REMATCH[1]}"
  val="${BASH_REMATCH[2]}"

  if [[ ! "$val" =~ ^\".*\"$ && ! "$val" =~ ^\'.*\'$ && "$val" == *'#'* ]]; then
    echo "HARD GUARDRAIL: Unquoted '#' in $ENV_FILE line $LINE_NO (key $key). Wrap values containing '#' in double quotes or move comments to their own line." >&2
    exit 1
  fi

  # Strip matching surrounding single or double quotes
  if [[ "$val" =~ ^\"(.*)\"$ ]]; then
    val="${BASH_REMATCH[1]}"
  elif [[ "$val" =~ ^\'(.*)\'$ ]]; then
    val="${BASH_REMATCH[1]}"
  fi

  if [[ "$val" == *'$('* || "$val" == *'`'* ]]; then
    echo "HARD GUARDRAIL: Shell command substitution syntax is forbidden in $ENV_FILE (line $LINE_NO, key $key)." >&2
    exit 1
  fi

  printf -v "$key" '%s' "$val"
  export "${key?}"
done < "$ENV_FILE"

for required_var in \
  GCP_PROJECT_ID \
  GCP_EXPECTED_PROJECT_ID \
  GCP_EXPECTED_PROJECT_NUMBER \
  GCP_REGION \
  ALLOYDB_CLUSTER_ID \
  ALLOYDB_INSTANCE_ID; do
  if [[ -z "${!required_var:-}" ]]; then
    echo "HARD GUARDRAIL: Required variable '$required_var' is empty or unset in .env." >&2
    exit 1
  fi
done

if [[ "$GCP_PROJECT_ID" != "$GCP_EXPECTED_PROJECT_ID" ]]; then
  echo "HARD GUARDRAIL: GCP_PROJECT_ID ('$GCP_PROJECT_ID') != GCP_EXPECTED_PROJECT_ID ('$GCP_EXPECTED_PROJECT_ID')." >&2
  exit 1
fi

if [[ ! "$GCP_EXPECTED_PROJECT_ID" =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]] || [[ "$GCP_EXPECTED_PROJECT_ID" == *your-gcp* ]]; then
  echo "HARD GUARDRAIL: Invalid or placeholder GCP_EXPECTED_PROJECT_ID ('$GCP_EXPECTED_PROJECT_ID')." >&2
  exit 1
fi

if [[ ! "$GCP_EXPECTED_PROJECT_NUMBER" =~ ^[0-9]+$ ]] || [[ "$GCP_EXPECTED_PROJECT_NUMBER" =~ ^0+$ ]]; then
  echo "HARD GUARDRAIL: Invalid or placeholder GCP_EXPECTED_PROJECT_NUMBER ('$GCP_EXPECTED_PROJECT_NUMBER')." >&2
  exit 1
fi

if [[ ! "$GCP_REGION" =~ ^(us-west1|europe-west2|asia-east1|asia-east2|asia-northeast1|asia-southeast1|australia-southeast1)$ ]]; then
  echo "HARD GUARDRAIL: GCP_REGION ('$GCP_REGION') is not a supported AlloyDB Express preview region." >&2
  exit 1
fi

if [[ ! "$ALLOYDB_CLUSTER_ID" =~ ^[a-z]([-a-z0-9]*[a-z0-9])?$ ]]; then
  echo "HARD GUARDRAIL: Invalid ALLOYDB_CLUSTER_ID ('$ALLOYDB_CLUSTER_ID')." >&2
  exit 1
fi

if [[ ! "$ALLOYDB_INSTANCE_ID" =~ ^[a-z]([-a-z0-9]*[a-z0-9])?$ ]]; then
  echo "HARD GUARDRAIL: Invalid ALLOYDB_INSTANCE_ID ('$ALLOYDB_INSTANCE_ID')." >&2
  exit 1
fi

APP_SA_ID="${ALLOYDB_APP_SA_ID:-ideavault-app}"
if [[ ! "$APP_SA_ID" =~ ^[a-z][-a-z0-9]{4,28}[a-z0-9]$ ]]; then
  echo "HARD GUARDRAIL: Invalid ALLOYDB_APP_SA_ID ('$APP_SA_ID')." >&2
  exit 1
fi

check_caller_project_override() {
  local name="$1"
  local value="$2"
  if [[ -n "$value" && "$value" != "$GCP_EXPECTED_PROJECT_ID" ]]; then
    echo "HARD GUARDRAIL: Caller env '$name=$value' conflicts with expected project '$GCP_EXPECTED_PROJECT_ID'." >&2
    exit 1
  fi
}

check_caller_project_override "GCP_PROJECT_ID" "$CALLER_GCP_PROJECT_ID"
check_caller_project_override "GCP_EXPECTED_PROJECT_ID" "$CALLER_GCP_EXPECTED_PROJECT_ID"
check_caller_project_override "CLOUDSDK_CORE_PROJECT" "$CALLER_CLOUDSDK_CORE_PROJECT"
check_caller_project_override "GOOGLE_CLOUD_PROJECT" "$CALLER_GOOGLE_CLOUD_PROJECT"
check_caller_project_override "GOOGLE_PROJECT" "$CALLER_GOOGLE_PROJECT"
check_caller_project_override "GCLOUD_PROJECT" "$CALLER_GCLOUD_PROJECT"
check_caller_project_override "TF_VAR_project_id" "$CALLER_TF_VAR_PROJECT_ID"
check_caller_project_override "TF_VAR_locked_project_id" "$CALLER_TF_VAR_LOCKED_PROJECT_ID"

if [[ -n "$CALLER_GCP_EXPECTED_PROJECT_NUMBER" && "$CALLER_GCP_EXPECTED_PROJECT_NUMBER" != "$GCP_EXPECTED_PROJECT_NUMBER" ]]; then
  echo "HARD GUARDRAIL: Caller env 'GCP_EXPECTED_PROJECT_NUMBER' conflicts with .env." >&2
  exit 1
fi
if [[ -n "$CALLER_TF_VAR_LOCKED_PROJECT_NUMBER" && "$CALLER_TF_VAR_LOCKED_PROJECT_NUMBER" != "$GCP_EXPECTED_PROJECT_NUMBER" ]]; then
  echo "HARD GUARDRAIL: Caller env 'TF_VAR_locked_project_number' conflicts with .env." >&2
  exit 1
fi

if [[ -n "$CALLER_CLOUDSDK_ACTIVE_CONFIG_NAME" ]]; then
  echo "HARD GUARDRAIL: Unset CLOUDSDK_ACTIVE_CONFIG_NAME before running guarded scripts to prevent implicit profile switching." >&2
  exit 1
fi

if [[ -n "${GCP_EXPECTED_ACCOUNT:-}" && -n "$CALLER_CLOUDSDK_AUTH_ACCOUNT" && "$CALLER_CLOUDSDK_AUTH_ACCOUNT" != "$GCP_EXPECTED_ACCOUNT" ]]; then
  echo "HARD GUARDRAIL: Caller env CLOUDSDK_AUTH_ACCOUNT conflicts with GCP_EXPECTED_ACCOUNT." >&2
  exit 1
fi

EXPECTED_APP_SA_EMAIL="${APP_SA_ID}@${GCP_EXPECTED_PROJECT_ID}.iam.gserviceaccount.com"
if [[ -n "$CALLER_GOOGLE_IMPERSONATE_SA" && "$CALLER_GOOGLE_IMPERSONATE_SA" != "$EXPECTED_APP_SA_EMAIL" ]]; then
  echo "HARD GUARDRAIL: Caller GOOGLE_IMPERSONATE_SERVICE_ACCOUNT must equal '$EXPECTED_APP_SA_EMAIL'." >&2
  exit 1
fi

ACTIVE_GCLOUD_PROJECT="$(gcloud config get-value project 2>/dev/null || true)"
if [[ "$ACTIVE_GCLOUD_PROJECT" != "$GCP_EXPECTED_PROJECT_ID" ]]; then
  echo "HARD GUARDRAIL: Active gcloud project ('$ACTIVE_GCLOUD_PROJECT') must equal '$GCP_EXPECTED_PROJECT_ID'." >&2
  echo "Fix with: gcloud config set project <your-project-id>" >&2
  exit 1
fi

if [[ -n "${GCP_EXPECTED_ACCOUNT:-}" ]]; then
  ACTIVE_GCLOUD_ACCOUNT="$(gcloud config get-value account 2>/dev/null || true)"
  if [[ "$ACTIVE_GCLOUD_ACCOUNT" != "$GCP_EXPECTED_ACCOUNT" ]]; then
    echo "HARD GUARDRAIL: Active gcloud account ('$ACTIVE_GCLOUD_ACCOUNT') does not match GCP_EXPECTED_ACCOUNT." >&2
    exit 1
  fi
fi

ADC_PATH="${GOOGLE_APPLICATION_CREDENTIALS:-$HOME/.config/gcloud/application_default_credentials.json}"
if [[ ! -f "$ADC_PATH" ]]; then
  echo "HARD GUARDRAIL: ADC file not found at $ADC_PATH. Run 'gcloud auth application-default login'." >&2
  exit 1
fi

read -r ADC_TYPE ADC_PROJECT < <(node -e '
const fs = require("fs");
const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const proj = d.quota_project_id || d.project_id || "";
console.log(`${d.type || "unknown"} ${proj}`);
' "$ADC_PATH")

if [[ "$ADC_PROJECT" != "$GCP_EXPECTED_PROJECT_ID" ]]; then
  echo "HARD GUARDRAIL: ADC project/quota_project_id ('$ADC_PROJECT') must equal '$GCP_EXPECTED_PROJECT_ID'." >&2
  echo "Fix with: gcloud auth application-default set-quota-project <your-project-id>" >&2
  exit 1
fi

if [[ -n "${GCP_EXPECTED_ACCOUNT:-}" && "$ADC_TYPE" == "authorized_user" ]]; then
  ADC_EMAIL="$(node -e '
const { execFileSync } = require("child_process");
(async () => {
  const token = execFileSync("gcloud", ["auth", "application-default", "print-access-token"], { encoding: "utf8" }).trim();
  const res = await fetch("https://oauth2.googleapis.com/tokeninfo", {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!res.ok) process.exit(2);
  const data = await res.json();
  process.stdout.write(data.email || "");
})().catch(() => process.exit(2));
' 2>/dev/null || true)"

  if [[ -z "$ADC_EMAIL" ]]; then
    if [[ "${GUARD_ALLOW_OFFLINE_ADC_CHECK:-false}" == "true" ]]; then
      echo "WARN: Skipping online ADC email verification (GUARD_ALLOW_OFFLINE_ADC_CHECK=true)." >&2
    else
      echo "HARD GUARDRAIL: Could not verify ADC signed-in email via oauth2.googleapis.com/tokeninfo." >&2
      echo "Run 'gcloud auth application-default login' (or set GUARD_ALLOW_OFFLINE_ADC_CHECK=true only when offline)." >&2
      exit 1
    fi
  elif [[ "$ADC_EMAIL" != "$GCP_EXPECTED_ACCOUNT" ]]; then
    echo "HARD GUARDRAIL: ADC signed-in identity ('$ADC_EMAIL') does not match GCP_EXPECTED_ACCOUNT." >&2
    echo "Fix with: gcloud auth application-default login" >&2
    exit 1
  fi
fi

LIVE_PROJECT_NUMBER="$(gcloud projects describe "$GCP_EXPECTED_PROJECT_ID" --format="value(projectNumber)" 2>/dev/null || true)"
if [[ "$LIVE_PROJECT_NUMBER" != "$GCP_EXPECTED_PROJECT_NUMBER" ]]; then
  echo "HARD GUARDRAIL: Live GCP project number ('$LIVE_PROJECT_NUMBER') does not match GCP_EXPECTED_PROJECT_NUMBER." >&2
  exit 1
fi

export CLOUDSDK_CORE_PROJECT="$GCP_EXPECTED_PROJECT_ID"
export GOOGLE_CLOUD_PROJECT="$GCP_EXPECTED_PROJECT_ID"
export TF_VAR_project_id="$GCP_EXPECTED_PROJECT_ID"
export TF_VAR_locked_project_id="$GCP_EXPECTED_PROJECT_ID"
export TF_VAR_locked_project_number="$GCP_EXPECTED_PROJECT_NUMBER"
export TF_VAR_region="$GCP_REGION"
export TF_VAR_cluster_id="$ALLOYDB_CLUSTER_ID"
export TF_VAR_instance_id="$ALLOYDB_INSTANCE_ID"
export TF_VAR_app_service_account_id="$APP_SA_ID"
