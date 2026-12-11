variable "project_id" {
  description = "Target GCP project ID supplied via TF_VAR_project_id (never hardcoded in public repo)."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.project_id))
    error_message = "TF_VAR_project_id must be a valid GCP project ID (6-30 lowercase letters, digits, or hyphens)."
  }
}

variable "locked_project_id" {
  description = "Expected GCP project ID guardrail supplied via TF_VAR_locked_project_id (from gitignored .env)."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.locked_project_id))
    error_message = "TF_VAR_locked_project_id must be a valid GCP project ID."
  }
}

variable "locked_project_number" {
  description = "Expected numeric GCP project number guardrail supplied via TF_VAR_locked_project_number."
  type        = string

  validation {
    condition     = can(regex("^[0-9]+$", var.locked_project_number))
    error_message = "TF_VAR_locked_project_number must contain digits only."
  }
}

variable "region" {
  description = "AlloyDB Express supported preview region supplied via TF_VAR_region."
  type        = string
  default     = "us-west1"

  validation {
    condition = contains([
      "us-west1",
      "europe-west2",
      "asia-east1",
      "asia-east2",
      "asia-northeast1",
      "asia-southeast1",
      "australia-southeast1",
    ], var.region)
    error_message = "TF_VAR_region must be a supported AlloyDB Express preview region."
  }
}

variable "cluster_id" {
  description = "AlloyDB Express cluster ID supplied via TF_VAR_cluster_id."
  type        = string

  validation {
    condition     = can(regex("^[a-z]([-a-z0-9]*[a-z0-9])?$", var.cluster_id))
    error_message = "TF_VAR_cluster_id must start with a lowercase letter and contain only lowercase letters, digits, and hyphens."
  }
}

variable "instance_id" {
  description = "AlloyDB Express primary instance ID supplied via TF_VAR_instance_id."
  type        = string

  validation {
    condition     = can(regex("^[a-z]([-a-z0-9]*[a-z0-9])?$", var.instance_id))
    error_message = "TF_VAR_instance_id must start with a lowercase letter and contain only lowercase letters, digits, and hyphens."
  }
}

variable "app_service_account_id" {
  description = "Account ID for the dedicated least-privilege IdeaVault application Service Account."
  type        = string
  default     = "ideavault-app"

  validation {
    condition     = can(regex("^[a-z][-a-z0-9]{4,28}[a-z0-9]$", var.app_service_account_id))
    error_message = "TF_VAR_app_service_account_id must be a valid GCP service account ID (6-30 lowercase letters, digits, or hyphens)."
  }
}
