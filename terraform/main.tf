terraform {
  required_version = ">= 1.6.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 6.0"
    }
    google-beta = {
      source  = "hashicorp/google-beta"
      version = "~> 6.0"
    }
  }
}

provider "google" {
  project               = local.locked_project_id
  region                = var.region
  user_project_override = true
  billing_project       = local.locked_project_id
}

provider "google-beta" {
  project               = local.locked_project_id
  region                = var.region
  user_project_override = true
  billing_project       = local.locked_project_id
}

data "google_client_config" "current" {}

data "google_project" "current" {
  project_id = local.locked_project_id
}

check "project_guardrail" {
  assert {
    condition = (
      var.project_id == var.locked_project_id &&
      data.google_client_config.current.project == var.locked_project_id &&
      data.google_project.current.project_id == var.locked_project_id &&
      data.google_project.current.number == var.locked_project_number
    )
    error_message = "HARD GUARDRAIL: OpenTofu provider project and project number must match TF_VAR_locked_project_id / TF_VAR_locked_project_number."
  }
}

locals {
  locked_project_id = var.locked_project_id
  services = toset([
    "serviceusage.googleapis.com",
    "cloudresourcemanager.googleapis.com",
    "iam.googleapis.com",
    "alloydb.googleapis.com",
    "aiplatform.googleapis.com",
    "compute.googleapis.com",
    "servicenetworking.googleapis.com",
    "logging.googleapis.com",
    "monitoring.googleapis.com",
  ])
}

# Hard-fail execution guardrail: unlike `check` (warning-only), lifecycle preconditions
# abort `tofu plan` and `tofu apply` before any GCP resource is mutated.
resource "terraform_data" "project_guardrail" {
  input = {
    project_id     = local.locked_project_id
    project_number = var.locked_project_number
  }

  lifecycle {
    precondition {
      condition     = var.project_id == var.locked_project_id
      error_message = "HARD GUARDRAIL: TF_VAR_project_id must exactly match TF_VAR_locked_project_id."
    }
    precondition {
      condition     = data.google_client_config.current.project == var.locked_project_id
      error_message = "HARD GUARDRAIL: Active Google provider project must match TF_VAR_locked_project_id."
    }
    precondition {
      condition     = data.google_project.current.number == var.locked_project_number
      error_message = "HARD GUARDRAIL: Resolved GCP project number does not match TF_VAR_locked_project_number."
    }
  }
}

resource "google_project_service" "enabled" {
  for_each           = local.services
  project            = local.locked_project_id
  service            = each.value
  disable_on_destroy = false

  depends_on = [terraform_data.project_guardrail]
}

# Ensures the AlloyDB service agent (service-<PROJECT_NUMBER>@gcp-sa-alloydb.iam.gserviceaccount.com)
# exists before binding Vertex AI permissions required for in-SQL embedding() calls.
resource "google_project_service_identity" "alloydb" {
  provider = google-beta
  project  = local.locked_project_id
  service  = "alloydb.googleapis.com"

  depends_on = [
    terraform_data.project_guardrail,
    google_project_service.enabled,
  ]
}

resource "google_project_iam_member" "alloydb_vertex_ai_user" {
  project = local.locked_project_id
  role    = "roles/aiplatform.user"
  member  = "serviceAccount:${google_project_service_identity.alloydb.email}"

  depends_on = [
    terraform_data.project_guardrail,
    google_project_service.enabled,
  ]
}

# Dedicated least-privilege Service Account for IdeaVault / agent workloads.
resource "google_service_account" "ideavault_app" {
  project      = local.locked_project_id
  account_id   = var.app_service_account_id
  display_name = "IdeaVault AlloyDB Express App SA"

  depends_on = [
    terraform_data.project_guardrail,
    google_project_service.enabled,
  ]
}

resource "google_project_iam_member" "ideavault_app_roles" {
  for_each = toset([
    "roles/alloydb.client",
    "roles/serviceusage.serviceUsageConsumer",
  ])
  project = local.locked_project_id
  role    = each.value
  member  = "serviceAccount:${google_service_account.ideavault_app.email}"

  depends_on = [
    terraform_data.project_guardrail,
    google_project_service.enabled,
  ]
}

# Note: Native Terraform support for AlloyDB Express (`--enable-express` / `--enable-public-dns`)
# is tracked in hashicorp/terraform-provider-google#30875. Until it lands upstream, use the
# guarded `scripts/provision-express.sh` and `scripts/destroy-express.sh` helpers (or the Cloud
# Console) to manage the Express cluster and 1-vCPU primary instance.
