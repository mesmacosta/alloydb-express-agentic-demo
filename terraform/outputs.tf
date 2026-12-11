output "alloydb_service_agent" {
  description = "AlloyDB Google-managed service agent granted roles/aiplatform.user for in-SQL embeddings."
  value       = google_project_service_identity.alloydb.email
  sensitive   = true
}

output "ideavault_service_account_email" {
  description = "Least-privilege Service Account email for IdeaVault / agent workloads."
  value       = google_service_account.ideavault_app.email
  sensitive   = true
}

output "alloydb_instance_uri" {
  description = "Expected AlloyDB Express instance connection URI for AlloyDB Auth Proxy and Language Connectors."
  value       = "projects/${local.locked_project_id}/locations/${var.region}/clusters/${var.cluster_id}/instances/${var.instance_id}"
  sensitive   = true
}

output "region" {
  description = "Configured AlloyDB Express preview region."
  value       = var.region
}

output "enabled_services" {
  description = "GCP APIs enabled by this OpenTofu root."
  value       = sort(keys(google_project_service.enabled))
}
