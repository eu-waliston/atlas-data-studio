#!/usr/bin/env sh
set -eu

COMPOSE_FILE=${COMPOSE_FILE:-docker-compose.prod.yml}
PROJECT=${COMPOSE_PROJECT_NAME:-atlas-data-studio}
BACKUP_S3_BUCKET=${ATLAS_BACKUP_S3_BUCKET:?Set ATLAS_BACKUP_S3_BUCKET}
BACKUP_S3_PREFIX=${ATLAS_BACKUP_S3_PREFIX:-atlas}
AGE_RECIPIENT=${ATLAS_BACKUP_AGE_RECIPIENT:?Set ATLAS_BACKUP_AGE_RECIPIENT}
REGION=${ATLAS_BACKUP_REGION:-${ATLAS_S3_REGION:-sa-east-1}}
BACKUP_ID=${BACKUP_ID:-$(date -u +%Y%m%dT%H%M%SZ)}
BACKUP_DIR=${BACKUP_DIR:-./backups/$BACKUP_ID}
S3_URI="s3://$BACKUP_S3_BUCKET/$BACKUP_S3_PREFIX/$BACKUP_ID"

command -v docker >/dev/null 2>&1 || { echo "docker is required" >&2; exit 1; }
command -v age >/dev/null 2>&1 || { echo "age is required; install age before running backup" >&2; exit 1; }
command -v aws >/dev/null 2>&1 || { echo "AWS CLI v2 is required" >&2; exit 1; }

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

restart_services() {
  docker compose -f "$COMPOSE_FILE" start api worker-ingestion worker-materialize worker-transform worker-export worker-benchmark worker-maintenance engine web >/dev/null 2>&1 || true
}
trap restart_services EXIT INT TERM

# Quiesce all writers so the DB snapshot and pending-upload staging archive align.
docker compose -f "$COMPOSE_FILE" stop api worker-ingestion worker-materialize worker-transform worker-export worker-maintenance engine web
docker compose --profile operations -f "$COMPOSE_FILE" run --rm --no-deps db-dump --no-owner --no-acl --format=custom "$ATLAS_DATABASE_URL" > "$BACKUP_DIR/database.dump"

STAGING_VOLUME="$(docker volume ls -q --filter "label=com.docker.compose.volume=atlas_ingestion_files" --filter "label=com.docker.compose.project=$PROJECT" | head -n 1)"
[ -n "$STAGING_VOLUME" ] || { echo "Ingestion staging volume not found for project $PROJECT" >&2; exit 1; }
docker run --rm -v "$STAGING_VOLUME:/data:ro" -v "$BACKUP_DIR:/backup" alpine:3.20 \
  sh -c 'tar -czf /backup/staging-files.tar.gz -C /data .'

age -r "$AGE_RECIPIENT" -o "$BACKUP_DIR/database.dump.age" "$BACKUP_DIR/database.dump"
age -r "$AGE_RECIPIENT" -o "$BACKUP_DIR/staging-files.tar.gz.age" "$BACKUP_DIR/staging-files.tar.gz"
rm -f "$BACKUP_DIR/database.dump" "$BACKUP_DIR/staging-files.tar.gz"

cat > "$BACKUP_DIR/manifest.txt" <<EOF
backup_id=$BACKUP_ID
created_at_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)
database=postgresql-custom-dump
staging=tar-gzip
encryption=age
primary_object_bucket=${ATLAS_S3_BUCKET:?Set ATLAS_S3_BUCKET}
primary_object_region=${ATLAS_S3_REGION:-$REGION}
replication_target_bucket=${ATLAS_S3_DR_BUCKET:-not-configured}
replication_target_region=${ATLAS_S3_DR_REGION:-not-configured}
EOF
(
  cd "$BACKUP_DIR"
  sha256sum database.dump.age staging-files.tar.gz.age manifest.txt > SHA256SUMS
)

AWS_ARGS="--region $REGION"
if [ -n "${ATLAS_BACKUP_S3_ENDPOINT:-}" ]; then
  AWS_ARGS="$AWS_ARGS --endpoint-url $ATLAS_BACKUP_S3_ENDPOINT"
fi
# S3 credentials must be a dedicated backup identity with PutObject only on this prefix.
aws s3 cp "$BACKUP_DIR/database.dump.age" "$S3_URI/database.dump.age" --sse AES256 --only-show-errors $AWS_ARGS
aws s3 cp "$BACKUP_DIR/staging-files.tar.gz.age" "$S3_URI/staging-files.tar.gz.age" --sse AES256 --only-show-errors $AWS_ARGS
aws s3 cp "$BACKUP_DIR/manifest.txt" "$S3_URI/manifest.txt" --sse AES256 --only-show-errors $AWS_ARGS
aws s3 cp "$BACKUP_DIR/SHA256SUMS" "$S3_URI/SHA256SUMS" --sse AES256 --only-show-errors $AWS_ARGS

echo "Encrypted backup uploaded: $S3_URI"
echo "Store age identity outside the Atlas host. Keep this local directory until backup verification is complete: $BACKUP_DIR"
