resource "aws_s3_bucket" "primary" {
  bucket        = var.primary_bucket_name
  force_destroy = false
  tags          = var.tags
}

resource "aws_s3_bucket" "dr" {
  provider      = aws.dr
  bucket        = var.dr_bucket_name
  force_destroy = false
  tags          = var.tags
}

resource "aws_s3_bucket_public_access_block" "primary" {
  bucket                  = aws_s3_bucket.primary.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_public_access_block" "dr" {
  provider                = aws.dr
  bucket                  = aws_s3_bucket.dr.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "primary" {
  bucket = aws_s3_bucket.primary.id
  rule { object_ownership = "BucketOwnerEnforced" }
}

resource "aws_s3_bucket_ownership_controls" "dr" {
  provider = aws.dr
  bucket   = aws_s3_bucket.dr.id
  rule { object_ownership = "BucketOwnerEnforced" }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "primary" {
  bucket = aws_s3_bucket.primary.id
  rule {
    apply_server_side_encryption_by_default { sse_algorithm = "AES256" }
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "dr" {
  provider = aws.dr
  bucket   = aws_s3_bucket.dr.id
  rule {
    apply_server_side_encryption_by_default { sse_algorithm = "AES256" }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_versioning" "primary" {
  bucket = aws_s3_bucket.primary.id
  versioning_configuration { status = "Enabled" }
}

resource "aws_s3_bucket_versioning" "dr" {
  provider = aws.dr
  bucket   = aws_s3_bucket.dr.id
  versioning_configuration { status = "Enabled" }
}

resource "aws_s3_bucket_lifecycle_configuration" "primary" {
  bucket = aws_s3_bucket.primary.id
  rule {
    id     = "abort-incomplete-multipart"
    status = "Enabled"
    filter {}
    abort_incomplete_multipart_upload { days_after_initiation = 7 }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "dr" {
  provider = aws.dr
  bucket   = aws_s3_bucket.dr.id
  rule {
    id     = "abort-incomplete-multipart"
    status = "Enabled"
    filter {}
    abort_incomplete_multipart_upload { days_after_initiation = 7 }
  }
}

data "aws_iam_policy_document" "replication_assume_role" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["s3.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "replication" {
  name               = "atlas-s3-cross-region-replication"
  assume_role_policy = data.aws_iam_policy_document.replication_assume_role.json
  tags               = var.tags
}

data "aws_iam_policy_document" "replication" {
  statement {
    actions = ["s3:GetReplicationConfiguration", "s3:ListBucket"]
    resources = [aws_s3_bucket.primary.arn]
  }
  statement {
    actions = [
      "s3:GetObjectVersionForReplication",
      "s3:GetObjectVersionAcl",
      "s3:GetObjectVersionTagging"
    ]
    resources = ["${aws_s3_bucket.primary.arn}/*"]
  }
  statement {
    actions = [
      "s3:ReplicateObject",
      "s3:ReplicateDelete",
      "s3:ReplicateTags",
      "s3:ObjectOwnerOverrideToBucketOwner"
    ]
    resources = ["${aws_s3_bucket.dr.arn}/*"]
  }
}

resource "aws_iam_role_policy" "replication" {
  role   = aws_iam_role.replication.id
  policy = data.aws_iam_policy_document.replication.json
}

data "aws_iam_policy_document" "application_storage" {
  statement {
    sid       = "BucketReadAndList"
    actions   = ["s3:GetBucketLocation", "s3:ListBucket", "s3:ListBucketMultipartUploads", "s3:ListBucketVersions"]
    resources = [aws_s3_bucket.primary.arn]
  }
  statement {
    sid = "DatasetObjectLifecycle"
    actions = [
      "s3:GetObject",
      "s3:PutObject",
      "s3:DeleteObject",
      "s3:AbortMultipartUpload",
      "s3:ListMultipartUploadParts",
      "s3:GetObjectVersion",
      "s3:DeleteObjectVersion"
    ]
    resources = ["${aws_s3_bucket.primary.arn}/*"]
  }
  statement {
    sid       = "DrBucketReadWriteAndList"
    actions   = ["s3:GetBucketLocation", "s3:ListBucket", "s3:ListBucketMultipartUploads", "s3:ListBucketVersions"]
    resources = [aws_s3_bucket.dr.arn]
  }
  statement {
    sid = "DrDatasetObjectLifecycle"
    actions = [
      "s3:GetObject",
      "s3:PutObject",
      "s3:DeleteObject",
      "s3:AbortMultipartUpload",
      "s3:ListMultipartUploadParts",
      "s3:GetObjectVersion",
      "s3:DeleteObjectVersion"
    ]
    resources = ["${aws_s3_bucket.dr.arn}/*"]
  }
  statement {
    sid       = "ReadAndPurgeReplicatedVersions"
    actions   = ["s3:ListBucketVersions"]
    resources = [aws_s3_bucket.dr.arn]
  }
  statement {
    sid       = "PurgeReplicatedObjectVersions"
    actions   = ["s3:GetObjectVersion", "s3:DeleteObjectVersion"]
    resources = ["${aws_s3_bucket.dr.arn}/*"]
  }
}

resource "aws_iam_policy" "application_storage" {
  name        = "atlas-application-object-storage"
  description = "Read/write/delete permissions for application objects in the primary Atlas bucket."
  policy      = data.aws_iam_policy_document.application_storage.json
  tags        = var.tags
}

data "aws_iam_policy_document" "backup_reader" {
  statement {
    sid       = "ListBackupPrefixForRestore"
    actions   = ["s3:ListBucket", "s3:ListBucketMultipartUploads"]
    resources = [aws_s3_bucket.dr.arn]
    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["${var.backup_prefix}/*"]
    }
  }
  statement {
    sid       = "ReadEncryptedBackupObjects"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.dr.arn}/${var.backup_prefix}/*"]
  }
}

resource "aws_iam_policy" "backup_reader" {
  name        = "atlas-backup-reader"
  description = "Read-only restore access to encrypted Atlas backups in the DR bucket."
  policy      = data.aws_iam_policy_document.backup_reader.json
  tags        = var.tags
}

data "aws_iam_policy_document" "backup_writer" {
  statement {
    sid       = "ListBackupPrefix"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.dr.arn]
    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["${var.backup_prefix}/*"]
    }
  }
  statement {
    sid = "WriteEncryptedBackupObjects"
    actions = [
      "s3:PutObject",
      "s3:AbortMultipartUpload",
      "s3:ListMultipartUploadParts",
      "s3:PutObjectTagging"
    ]
    resources = ["${aws_s3_bucket.dr.arn}/${var.backup_prefix}/*"]
  }
}

resource "aws_iam_policy" "backup_writer" {
  name        = "atlas-backup-writer"
  description = "Least-privilege upload policy for encrypted Atlas backups in the DR bucket."
  policy      = data.aws_iam_policy_document.backup_writer.json
  tags        = var.tags
}

resource "aws_s3_bucket_replication_configuration" "primary" {
  depends_on = [
    aws_s3_bucket_versioning.primary,
    aws_s3_bucket_versioning.dr,
    aws_iam_role_policy.replication
  ]
  bucket = aws_s3_bucket.primary.id
  role   = aws_iam_role.replication.arn

  rule {
    id       = "replicate-all-versions-to-dr"
    priority = 1
    status   = "Enabled"
    filter {}
    delete_marker_replication { status = "Disabled" }
    destination {
      bucket        = aws_s3_bucket.dr.arn
      storage_class = "STANDARD"
      replication_time {
        status = "Enabled"
        time { minutes = 15 }
      }
      metrics {
        status = "Enabled"
        event_threshold { minutes = 15 }
      }
    }
  }
}


data "aws_iam_policy_document" "replication_dr" {
  statement {
    actions = ["s3:GetReplicationConfiguration", "s3:ListBucket"]
    resources = [aws_s3_bucket.dr.arn]
  }
  statement {
    actions = [
      "s3:GetObjectVersionForReplication",
      "s3:GetObjectVersionAcl",
      "s3:GetObjectVersionTagging"
    ]
    resources = ["${aws_s3_bucket.dr.arn}/*"]
  }
  statement {
    actions = [
      "s3:ReplicateObject",
      "s3:ReplicateDelete",
      "s3:ReplicateTags",
      "s3:ObjectOwnerOverrideToBucketOwner"
    ]
    resources = ["${aws_s3_bucket.primary.arn}/*"]
  }
}

resource "aws_iam_role" "replication_dr" {
  provider           = aws.dr
  name               = "atlas-s3-dr-cross-region-replication"
  assume_role_policy = data.aws_iam_policy_document.replication_assume_role.json
  tags               = var.tags
}

resource "aws_iam_role_policy" "replication_dr" {
  provider = aws.dr
  role     = aws_iam_role.replication_dr.id
  policy   = data.aws_iam_policy_document.replication_dr.json
}

resource "aws_s3_bucket_replication_configuration" "dr" {
  provider = aws.dr
  depends_on = [
    aws_s3_bucket_versioning.primary,
    aws_s3_bucket_versioning.dr,
    aws_iam_role_policy.replication_dr
  ]
  bucket = aws_s3_bucket.dr.id
  role   = aws_iam_role.replication_dr.arn

  rule {
    id       = "replicate-dr-writes-back-to-primary"
    priority = 1
    status   = "Enabled"
    filter {}
    delete_marker_replication { status = "Disabled" }
    destination {
      bucket        = aws_s3_bucket.primary.arn
      storage_class = "STANDARD"
      replication_time {
        status = "Enabled"
        time { minutes = 15 }
      }
      metrics {
        status = "Enabled"
        event_threshold { minutes = 15 }
      }
    }
  }
}

resource "aws_sns_topic" "replication_alerts_primary" {
  name = "atlas-s3-replication-alerts-primary"
  tags = var.tags
}

resource "aws_sns_topic" "replication_alerts_dr" {
  provider = aws.dr
  name     = "atlas-s3-replication-alerts-dr"
  tags     = var.tags
}

resource "aws_sns_topic_subscription" "replication_primary_email" {
  for_each  = var.alert_emails
  topic_arn = aws_sns_topic.replication_alerts_primary.arn
  protocol  = "email"
  endpoint  = each.value
}

resource "aws_sns_topic_subscription" "replication_dr_email" {
  provider  = aws.dr
  for_each  = var.alert_emails
  topic_arn = aws_sns_topic.replication_alerts_dr.arn
  protocol  = "email"
  endpoint  = each.value
}

resource "aws_sns_topic_policy" "replication_primary" {
  arn = aws_sns_topic.replication_alerts_primary.arn
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "AllowCloudWatchAlarms"
      Effect    = "Allow"
      Principal = { Service = "cloudwatch.amazonaws.com" }
      Action    = "SNS:Publish"
      Resource  = aws_sns_topic.replication_alerts_primary.arn
      Condition = {
        StringEquals = { "AWS:SourceAccount" = data.aws_caller_identity.current.account_id }
      }
    }]
  })
}

resource "aws_sns_topic_policy" "replication_dr" {
  provider = aws.dr
  arn      = aws_sns_topic.replication_alerts_dr.arn
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "AllowCloudWatchAlarms"
      Effect    = "Allow"
      Principal = { Service = "cloudwatch.amazonaws.com" }
      Action    = "SNS:Publish"
      Resource  = aws_sns_topic.replication_alerts_dr.arn
      Condition = {
        StringEquals = { "AWS:SourceAccount" = data.aws_caller_identity.current.account_id }
      }
    }]
  })
}

resource "aws_cloudwatch_metric_alarm" "replication_latency_primary_to_dr" {
  provider            = aws.dr
  alarm_name          = "atlas-s3-primary-to-dr-replication-latency"
  alarm_description   = "Cross-region replication latency exceeded the 15-minute RTC threshold."
  namespace           = "AWS/S3"
  metric_name         = "ReplicationLatency"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  threshold           = 900
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "ignore"
  dimensions = {
    SourceBucket      = aws_s3_bucket.primary.bucket
    DestinationBucket = aws_s3_bucket.dr.bucket
    RuleId            = "replicate-all-versions-to-dr"
  }
  alarm_actions = [aws_sns_topic.replication_alerts_dr.arn]
  depends_on    = [aws_s3_bucket_replication_configuration.primary]
}

resource "aws_cloudwatch_metric_alarm" "replication_failures_primary_to_dr" {
  alarm_name          = "atlas-s3-primary-to-dr-replication-failures"
  alarm_description   = "S3 reports failed primary-to-DR replication operations."
  namespace           = "AWS/S3"
  metric_name         = "OperationsFailedReplication"
  statistic           = "Sum"
  period              = 60
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "ignore"
  dimensions = {
    SourceBucket      = aws_s3_bucket.primary.bucket
    DestinationBucket = aws_s3_bucket.dr.bucket
    RuleId            = "replicate-all-versions-to-dr"
  }
  alarm_actions = [aws_sns_topic.replication_alerts_primary.arn]
  depends_on    = [aws_s3_bucket_replication_configuration.primary]
}

resource "aws_cloudwatch_metric_alarm" "replication_latency_dr_to_primary" {
  provider            = aws
  alarm_name          = "atlas-s3-dr-to-primary-replication-latency"
  alarm_description   = "Cross-region replication latency exceeded the 15-minute RTC threshold during DR failover."
  namespace           = "AWS/S3"
  metric_name         = "ReplicationLatency"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  threshold           = 900
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "ignore"
  dimensions = {
    SourceBucket      = aws_s3_bucket.dr.bucket
    DestinationBucket = aws_s3_bucket.primary.bucket
    RuleId            = "replicate-dr-writes-back-to-primary"
  }
  alarm_actions = [aws_sns_topic.replication_alerts_primary.arn]
  depends_on    = [aws_s3_bucket_replication_configuration.dr]
}

resource "aws_cloudwatch_metric_alarm" "replication_failures_dr_to_primary" {
  provider            = aws.dr
  alarm_name          = "atlas-s3-dr-to-primary-replication-failures"
  alarm_description   = "S3 reports failed DR-to-primary replication operations."
  namespace           = "AWS/S3"
  metric_name         = "OperationsFailedReplication"
  statistic           = "Sum"
  period              = 60
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "ignore"
  dimensions = {
    SourceBucket      = aws_s3_bucket.dr.bucket
    DestinationBucket = aws_s3_bucket.primary.bucket
    RuleId            = "replicate-dr-writes-back-to-primary"
  }
  alarm_actions = [aws_sns_topic.replication_alerts_dr.arn]
  depends_on    = [aws_s3_bucket_replication_configuration.dr]
}

data "aws_caller_identity" "current" {}
