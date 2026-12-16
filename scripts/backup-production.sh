#!/usr/bin/env sh
set -eu

COMPOSE_FILE=${COMPOSE_FILE:-docker-compose.prod.yml}
BACKUP_DIR=${BACKUP_DIR:-./backups/$(date -u +%Y%m%dT%H%M%SZ)}
PROJECT=${COMPOSE_PROJECT_NAME:-atlas-data-studio}
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

restart_services() {
  docker compose -f "$COMPOSE_FILE" start api worker engine web >/dev/null 2>&1 || true
}
trap restart_services EXIT INT TERM

# Stop all writers so the database dump and SeaweedFS volume snapshot are aligned.
docker compose -f "$COMPOSE_FILE" stop api worker engine web
docker compose -f "$COMPOSE_FILE" exec -T db sh -c 'pg_dump -Fc -U "$POSTGRES_USER" "$POSTGRES_DB"' > "$BACKUP_DIR/database.dump"

volume="$(docker volume ls -q --filter "label=com.docker.compose.volume=atlas_object_data" --filter "label=com.docker.compose.project=$PROJECT" | head -n 1)"
[ -n "$volume" ] || { echo "SeaweedFS data volume not found for project $PROJECT" >&2; exit 1; }
docker run --rm -v "$volume:/data:ro" -v "$BACKUP_DIR:/backup" alpine:3.20 \
  sh -c 'tar -czf /backup/object-storage.tar.gz -C /data .'

staging_volume="$(docker volume ls -q --filter "label=com.docker.compose.volume=atlas_ingestion_files" --filter "label=com.docker.compose.project=$PROJECT" | head -n 1)"
[ -n "$staging_volume" ] || { echo "Ingestion staging volume not found for project $PROJECT" >&2; exit 1; }
docker run --rm -v "$staging_volume:/data:ro" -v "$BACKUP_DIR:/backup" alpine:3.20 \
  sh -c 'tar -czf /backup/staging-files.tar.gz -C /data .'
(
  cd "$BACKUP_DIR"
  sha256sum database.dump object-storage.tar.gz staging-files.tar.gz > SHA256SUMS
)
echo "Backup completed: $BACKUP_DIR"
