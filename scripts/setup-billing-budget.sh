#!/usr/bin/env bash
set -euo pipefail

# Opt-in helper to create a monthly Cloud Billing Budget alert scoped strictly to
# the configured GCP project number. Cloud Billing Budgets send delayed email
# notifications (50% / 90% / 100%) and do NOT stop or cap GCP spend automatically.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Capture and clear any caller-supplied BILLING_ACCOUNT_ID BEFORE sourcing guard.sh
# so `.env` remains the single source of truth after guard.sh loads.
CALLER_BILLING_ACCOUNT_ID="${BILLING_ACCOUNT_ID:-}"
unset BILLING_ACCOUNT_ID

# shellcheck source=guard.sh
source "$SCRIPT_DIR/guard.sh"

ENV_BILLING_ACCOUNT_ID="${BILLING_ACCOUNT_ID:-}"
if [[ -n "$CALLER_BILLING_ACCOUNT_ID" && "$CALLER_BILLING_ACCOUNT_ID" != "$ENV_BILLING_ACCOUNT_ID" ]]; then
  echo "HARD GUARDRAIL: Caller env 'BILLING_ACCOUNT_ID' conflicts with .env." >&2
  exit 1
fi

if [[ -z "$ENV_BILLING_ACCOUNT_ID" || "$ENV_BILLING_ACCOUNT_ID" == *replace-with* ]]; then
  cat <<EOF
INFO: BILLING_ACCOUNT_ID is not configured in .env.
Cloud Billing Budgets are optional and require Billing Account permissions.

To configure a monthly budget alert for '$GCP_EXPECTED_PROJECT_ID':
  1. Look up the linked billing account name:
       gcloud billing projects describe "$GCP_EXPECTED_PROJECT_ID" --format="value(billingAccountName)"
  2. Add to your gitignored 0600 .env file (without the 'billingAccounts/' prefix):
       BILLING_ACCOUNT_ID=<billing-account-id>
       BILLING_BUDGET_AMOUNT=5
       # BILLING_BUDGET_CURRENCY=   # optional ISO-4217 code (e.g. USD)
  3. Re-run: ./scripts/setup-billing-budget.sh
EOF
  exit 0
fi

if [[ ! "$ENV_BILLING_ACCOUNT_ID" =~ ^0[0-9A-Fa-f]{5}-[0-9A-Fa-f]{6}-[0-9A-Fa-f]{6}$ ]]; then
  echo "HARD GUARDRAIL: BILLING_ACCOUNT_ID in .env does not match expected Cloud Billing account ID format." >&2
  exit 1
fi

BILLING_ACCOUNT_ID="$(printf '%s' "$ENV_BILLING_ACCOUNT_ID" | tr '[:lower:]' '[:upper:]')"

BUDGET_AMOUNT="${BILLING_BUDGET_AMOUNT:-5}"
if [[ ! "$BUDGET_AMOUNT" =~ ^[1-9][0-9]*$ ]]; then
  echo "HARD GUARDRAIL: BILLING_BUDGET_AMOUNT ('$BUDGET_AMOUNT') must be a positive integer." >&2
  exit 1
fi

BUDGET_CURRENCY="${BILLING_BUDGET_CURRENCY:-}"
if [[ -n "$BUDGET_CURRENCY" ]]; then
  BUDGET_CURRENCY="$(printf '%s' "$BUDGET_CURRENCY" | tr '[:lower:]' '[:upper:]')"
  if [[ ! "$BUDGET_CURRENCY" =~ ^[A-Z]{3}$ ]]; then
    echo "HARD GUARDRAIL: BILLING_BUDGET_CURRENCY ('$BUDGET_CURRENCY') must be a 3-letter ISO currency code." >&2
    exit 1
  fi
fi
BUDGET_AMOUNT_ARG="${BUDGET_AMOUNT}${BUDGET_CURRENCY}"

LINKED_BILLING="$(gcloud billing projects describe "$GCP_EXPECTED_PROJECT_ID" --format="value(billingAccountName)" 2>/dev/null || true)"
if [[ "$LINKED_BILLING" != "billingAccounts/${BILLING_ACCOUNT_ID}" ]]; then
  echo "HARD GUARDRAIL: Project '$GCP_EXPECTED_PROJECT_ID' is not linked to the configured BILLING_ACCOUNT_ID (or caller lacks roles/billing.viewer)." >&2
  exit 1
fi

if ! gcloud services list --enabled \
  --project="$GCP_EXPECTED_PROJECT_ID" \
  --filter="config.name=billingbudgets.googleapis.com" \
  --format="value(config.name)" 2>/dev/null | grep -qx "billingbudgets.googleapis.com"; then
  echo "Enabling billingbudgets.googleapis.com on '$GCP_EXPECTED_PROJECT_ID'..."
  if ! gcloud services enable billingbudgets.googleapis.com --project="$GCP_EXPECTED_PROJECT_ID"; then
    echo "ERROR: Could not enable billingbudgets.googleapis.com (ensure roles/serviceusage.serviceUsageAdmin on project '$GCP_EXPECTED_PROJECT_ID')." >&2
    exit 1
  fi
fi

DISPLAY_NAME="ideavault-budget-alert-${GCP_EXPECTED_PROJECT_ID}"

if ! EXISTING_BUDGET="$(gcloud billing budgets list \
  --billing-account="$BILLING_ACCOUNT_ID" \
  --billing-project="$GCP_EXPECTED_PROJECT_ID" \
  --filter="displayName=${DISPLAY_NAME}" \
  --format="value(name)")"; then
  echo "ERROR: Could not list Cloud Billing Budgets. Ensure your account holds roles/billing.costsManager (or roles/billing.admin) on the Billing Account and roles/serviceusage.serviceUsageConsumer on project '$GCP_EXPECTED_PROJECT_ID'." >&2
  exit 1
fi

if [[ -n "$EXISTING_BUDGET" ]]; then
  echo "OK: Billing budget already exists: $EXISTING_BUDGET"
  echo "NOTE: Cloud Billing Budgets send delayed email alerts only (50% / 90% / 100%) and do NOT hard-stop GCP spend automatically."
  echo "      Synchronous local spend protection comes from ROUNDTABLE_* circuit breakers and AlloyDB Express's 15-minute scale-to-zero timer."
  exit 0
fi

echo "Creating monthly budget alert '$DISPLAY_NAME' (amount: $BUDGET_AMOUNT_ARG, project number: $GCP_EXPECTED_PROJECT_NUMBER)..."
if ! CREATED_BUDGET="$(gcloud billing budgets create \
  --billing-account="$BILLING_ACCOUNT_ID" \
  --billing-project="$GCP_EXPECTED_PROJECT_ID" \
  --display-name="$DISPLAY_NAME" \
  --budget-amount="$BUDGET_AMOUNT_ARG" \
  --filter-projects="projects/${GCP_EXPECTED_PROJECT_NUMBER}" \
  --calendar-period=month \
  --threshold-rule=percent=0.5 \
  --threshold-rule=percent=0.9 \
  --threshold-rule=percent=1.0 \
  --format="value(name)")"; then
  echo "ERROR: Could not create Cloud Billing Budget. Ensure your account holds roles/billing.costsManager (or roles/billing.admin) on the Billing Account." >&2
  exit 1
fi

echo "OK: Created billing budget: $CREATED_BUDGET"
echo "NOTE: Cloud Billing Budgets send delayed email alerts only (50% / 90% / 100%) and do NOT hard-stop GCP spend automatically."
echo "      Synchronous local spend protection comes from ROUNDTABLE_* circuit breakers and AlloyDB Express's 15-minute scale-to-zero timer."
