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
