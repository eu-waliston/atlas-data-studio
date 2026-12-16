variable "primary_region" {
  type        = string
  description = "Primary AWS region."
}

variable "dr_region" {
  type        = string
  description = "Disaster-recovery AWS region. Must differ from primary_region."
}

variable "primary_bucket_name" {
  type        = string
  description = "Globally unique primary S3 bucket name."
}

variable "dr_bucket_name" {
  type        = string
  description = "Globally unique disaster-recovery S3 bucket name."
}

variable "tags" {
  type        = map(string)
  default     = {}
  description = "Resource tags."
}

variable "backup_prefix" {
  type        = string
  default     = "atlas-backups"
  description = "Prefix where encrypted database/staging backups are written in the DR bucket."
}

variable "alert_emails" {
  type        = set(string)
  default     = []
  description = "Optional email recipients for cross-region replication CloudWatch alarms. Each recipient must confirm the SNS subscription."
}
