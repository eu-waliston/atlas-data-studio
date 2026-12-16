#!/usr/bin/env sh
set -eu

BACKUP_ID=${1:?Usage: scripts/restore-production.sh <backup-id>}
COMPOSE_FILE=${COMPOSE_FILE:-docker-compose.prod.yml}
PROJECT=${COMPOSE_PROJECT_NAME:-atlas-data-studio}
BACKUP_S3_BUCKET=${ATLAS_BACKUP_S3_BUCKET:?Set ATLAS_BACKUP_S3_BUCKET}
BACKUP_S3_PREFIX=${ATLAS_BACKUP_S3_PREFIX:-atlas}
AGE_IDENTITY=${ATLAS_BACKUP_AGE_IDENTITY_FILE:?Set ATLAS_BACKUP_AGE_IDENTITY_FILE}
REGION=${ATLAS_BACKUP_REGION:-${ATLAS_S3_REGION:-sa-east-1}}
RESTORE_DIR=${RESTORE_DIR:-./restore/$BACKUP_ID}
S3_URI="s3://$BACKUP_S3_BUCKET/$BACKUP_S3_PREFIX/$BACKUP_ID"

command -v docker >/dev/null 2>&1 || { echo "docker is required" >&2; exit 1; }
command -v age >/dev/null 2>&1 || { echo "age is required" >&2; exit 1; }
command -v aws >/dev/null 2>&1 || { echo "AWS CLI v2 is required" >&2; exit 1; }
[ -f "$AGE_IDENTITY" ] || { echo "age identity file not found" >&2; exit 1; }

mkdir -p "$RESTORE_DIR"
chmod 700 "$RESTORE_DIR"
AWS_ARGS="--region $REGION"
if [ -n "${ATLAS_BACKUP_S3_ENDPOINT:-}" ]; then
  AWS_ARGS="$AWS_ARGS --endpoint-url $ATLAS_BACKUP_S3_ENDPOINT"
fi

aws s3 cp "$S3_URI/database.dump.age" "$RESTORE_DIR/database.dump.age" --only-show-errors $AWS_ARGS
aws s3 cp "$S3_URI/staging-files.tar.gz.age" "$RESTORE_DIR/staging-files.tar.gz.age" --only-show-errors $AWS_ARGS
aws s3 cp "$S3_URI/manifest.txt" "$RESTORE_DIR/manifest.txt" --only-show-errors $AWS_ARGS
aws s3 cp "$S3_URI/SHA256SUMS" "$RESTORE_DIR/SHA256SUMS" --only-show-errors $AWS_ARGS
(
  cd "$RESTORE_DIR"
  sha256sum -c SHA256SUMS
)
age -d -i "$AGE_IDENTITY" -o "$RESTORE_DIR/database.dump" "$RESTORE_DIR/database.dump.age"
age -d -i "$AGE_IDENTITY" -o "$RESTORE_DIR/staging-files.tar.gz" "$RESTORE_DIR/staging-files.tar.gz.age"

echo "DANGER: this replaces the current Atlas database and pending-ingestion staging volume."
echo "Verify the BACKUP_ID, account, database target and change approval before continuing."
if [ "${CONFIRM_PRODUCTION_RESTORE:-}" != "RESTORE-$BACKUP_ID" ]; then
  echo "Set CONFIRM_PRODUCTION_RESTORE=RESTORE-$BACKUP_ID after change approval." >&2
  exit 2
fi

docker compose -f "$COMPOSE_FILE" stop api worker-ingestion worker-materialize worker-transform worker-export worker-benchmark worker-maintenance engine web
docker compose --profile operations -f "$COMPOSE_FILE" run -T --rm --no-deps db-restore --clean --if-exists --no-owner --no-acl --dbname="$ATLAS_DATABASE_URL" < "$RESTORE_DIR/database.dump"

STAGING_VOLUME="$(docker volume ls -q --filter "label=com.docker.compose.volume=atlas_ingestion_files" --filter "label=com.docker.compose.project=$PROJECT" | head -n 1)"
[ -n "$STAGING_VOLUME" ] || { echo "Ingestion staging volume not found for project $PROJECT" >&2; exit 1; }
docker run --rm -v "$STAGING_VOLUME:/data" -v "$RESTORE_DIR:/backup:ro" alpine:3.20 \
  sh -c 'find /data -mindepth 1 -maxdepth 1 -exec rm -rf {} + && tar -xzf /backup/staging-files.tar.gz -C /data'

# If the primary S3 region is unavailable, set ATLAS_S3_BUCKET/REGION/ENDPOINT
# to the Terraform DR bucket before starting the application.
docker compose -f "$COMPOSE_FILE" up -d
echo "Restore applied. Run the homologation validation checklist before reopening traffic."
