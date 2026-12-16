# AWS S3 with cross-region replication

This module provisions two private S3 buckets, enables versioning and AES-256 server-side encryption on both, and configures bidirectional cross-region replication plus S3 Replication Time Control (15-minute objective).

## Apply

1. Create a remote, encrypted Terraform state backend before production use.
2. Copy `terraform.tfvars.example` to `terraform.tfvars` and choose distinct AWS regions and globally unique bucket names.
3. Run `terraform init`, `terraform fmt -recursive`, `terraform validate`, `terraform plan`, and review the plan before `terraform apply`.
4. Set `ATLAS_S3_BUCKET` / `ATLAS_S3_REGION` and `ATLAS_S3_DR_BUCKET` / `ATLAS_S3_DR_REGION` from Terraform outputs.
5. Set `ATLAS_BACKUP_S3_BUCKET` to the DR bucket and `ATLAS_BACKUP_S3_PREFIX` to the output backup prefix.
6. Attach `application_storage_policy_arn` to API and analytics worker task roles. Attach `backup_writer_policy_arn` to a separate backup role. Do not use AWS account administrator credentials.

## Important replication semantics

- Versioning is required on both buckets.
- Replication applies in both directions to new object versions after the rules are enabled. For existing objects, run S3 Batch Replication before expecting the erase worker to confirm they are replicated.
- Replication is asynchronous. S3 RTC reports the 15-minute replication objective; it does not create a synchronous write quorum or zero-RPO guarantee.
- A regional outage requires switching the app's active bucket/region and DR bucket/region settings, secrets and IAM role to the DR outputs. Bidirectional CRR lets writes made in DR flow back to primary when it recovers. Practise the runbook and reconcile any objects that existed before the reverse rule was enabled.
- This module does not configure PostgreSQL replication/PITR, DNS, WAF, secrets, backup encryption keys, or application failover automation.

## Monitoring, cost and deletion considerations

S3 RTC/CRR incur additional charges for replicated storage, requests, CloudWatch replication metrics and inter-region transfer. Terraform creates regional CloudWatch alarms for replication latency and failed operations; optional `alert_emails` recipients receive SNS notifications after confirming each regional subscription. Versioning retains non-current versions until explicitly purged or lifecycle-expired; estimate cost and set retention with data owners before applying. The outbox waits until all primary object versions report `ReplicationStatus=COMPLETED`, then removes versions and delete markers from both buckets. Pending/failed replication keeps the deletion pending and eventually visible as failed; it does not claim erasure is complete.

The application policy grants list/read/write/delete and version-purge permissions on the primary and DR buckets. The backup writer policy is limited to the backup prefix on the DR bucket. Review the Terraform plan and IAM policy output before attaching either role.

Use an empty `ATLAS_S3_ENDPOINT` for native AWS S3. For another S3-compatible provider, set its HTTPS endpoint and region according to its documentation. SeaweedFS remains a local-only profile in Compose.
