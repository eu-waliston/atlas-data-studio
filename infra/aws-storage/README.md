# AWS S3 with cross-region replication

This module provisions two private S3 buckets, enables versioning and AES-256 server-side encryption on both, and configures cross-region replication from primary to DR.

## Apply

1. Create a remote, encrypted Terraform state backend before production use.
2. Copy `terraform.tfvars.example` to `terraform.tfvars` and choose distinct AWS regions and globally unique bucket names.
3. Run `terraform init`, `terraform validate`, `terraform plan`, and review the plan before `terraform apply`.
4. Set `ATLAS_S3_BUCKET` and `ATLAS_S3_REGION` from the primary outputs.
5. Configure the runtime with narrowly scoped credentials or, preferably, an IAM role. The role needs bucket-level list/location access and object read/write/delete plus multipart permissions on the primary bucket. Do not use AWS account administrator credentials.

## Important replication semantics

- Versioning is required on both buckets.
- Replication applies to new object versions after the rule is enabled. For existing objects, run S3 Batch Replication or perform a controlled copy.
- Replication is asynchronous. It is not a synchronous write quorum; define and monitor the replication-latency objective.
- This module does not configure database replication, application failover, DNS, secrets, or backup encryption keys.
- A regional outage requires switching the app's bucket/region configuration to the DR bucket and validating reads/writes. Practise this runbook.
- Set lifecycle policies, retention, legal hold and deletion-marker handling with the data owner and privacy/legal review. Do not enable irreversible auto-deletion without that approval.

Use `ATLAS_S3_ENDPOINT=` for native AWS S3. For a compatible provider, set its HTTPS endpoint and region according to that provider's documentation. SeaweedFS remains a local-only profile in the Compose stack.

## Cost and deletion considerations

This configuration enables S3 Replication Time Control (15-minute threshold) so replication metrics/events can report missed thresholds. RTC and cross-region replication incur additional AWS charges for replicated storage, requests and data transfer. Review the AWS pricing model and expected object volume before applying the plan.

The application storage policy includes version-list and version-delete permissions because the dataset deletion outbox removes object versions and delete markers from both primary and DR buckets. The worker first checks that every primary version has CRR status COMPLETED; otherwise the deletion remains queued and retries instead of claiming erasure has completed. Objects created before replication was enabled require S3 Batch Replication before this erase flow can confirm completion.
