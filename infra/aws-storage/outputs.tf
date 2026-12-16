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
