output "primary_bucket" {
  value       = aws_s3_bucket.primary.bucket
  description = "Set ATLAS_S3_BUCKET to this bucket."
}

output "primary_region" {
  value = var.primary_region
}

output "dr_bucket" {
  value       = aws_s3_bucket.dr.bucket
  description = "Cross-region replicated bucket for recovery."
}

output "dr_region" {
  value = var.dr_region
}

output "backup_bucket" {
  value       = aws_s3_bucket.dr.bucket
  description = "Use this DR bucket as ATLAS_BACKUP_S3_BUCKET."
}

output "backup_writer_policy_arn" {
  value       = aws_iam_policy.backup_writer.arn
  description = "Attach this policy to the host/workload role used by scripts/backup-production.sh."
}

output "backup_prefix" {
  value = var.backup_prefix
}

output "application_storage_policy_arn" {
  value       = aws_iam_policy.application_storage.arn
  description = "Attach this policy to the Atlas API and analytics worker task role."
}
