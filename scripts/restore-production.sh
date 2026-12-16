#!/usr/bin/env sh
set -eu

BACKUP_DIR=${1:?Usage: scripts/restore-production.sh <backup-directory>}
COMPOSE_FILE=${COMPOSE_FILE:-docker-compose.prod.yml}
PROJECT=${COMPOSE_PROJECT_NAME:-atlas-data-studio}
[ -f "$BACKUP_DIR/database.dump" ] && [ -f "$BACKUP_DIR/object-storage.tar.gz" ] && [ -f "$BACKUP_DIR/staging-files.tar.gz" ] || {
  echo "Backup must contain database.dump, object-storage.tar.gz and staging-files.tar.gz" >&2
  exit 1
}
(cd "$BACKUP_DIR" && sha256sum -c SHA256SUMS)

echo "This operation OVERWRITES production database and object-storage contents."
docker compose -f "$COMPOSE_FILE" stop api worker engine web object-storage
docker compose -f "$COMPOSE_FILE" exec -T db sh -c 'pg_restore --clean --if-exists -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < "$BACKUP_DIR/database.dump"

volume="$(docker volume ls -q --filter "label=com.docker.compose.volume=atlas_object_data" --filter "label=com.docker.compose.project=$PROJECT" | head -n 1)"
[ -n "$volume" ] || { echo "SeaweedFS data volume not found for project $PROJECT" >&2; exit 1; }
docker run --rm -v "$volume:/data" -v "$BACKUP_DIR:/backup:ro" alpine:3.20 \
  sh -c 'find /data -mindepth 1 -maxdepth 1 -exec rm -rf {} + && tar -xzf /backup/object-storage.tar.gz -C /data'

staging_volume="$(docker volume ls -q --filter "label=com.docker.compose.volume=atlas_ingestion_files" --filter "label=com.docker.compose.project=$PROJECT" | head -n 1)"
[ -n "$staging_volume" ] || { echo "Ingestion staging volume not found for project $PROJECT" >&2; exit 1; }
docker run --rm -v "$staging_volume:/data" -v "$BACKUP_DIR:/backup:ro" alpine:3.20 \
  sh -c 'find /data -mindepth 1 -maxdepth 1 -exec rm -rf {} + && tar -xzf /backup/staging-files.tar.gz -C /data'
docker compose -f "$COMPOSE_FILE" start object-storage engine api worker web
echo "Restore completed. Verify readiness before reopening traffic."
