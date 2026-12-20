#!/usr/bin/env bash
# Encrypted logical PostgreSQL backup for Switchboard production Docker Compose.
# Usage:
#   BACKUP_DIR=/var/backups/switchboard BACKUP_PASSPHRASE='...' ./deploy/backup.sh
set -euo pipefail

COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"
ENV_FILE="${ENV_FILE:-.env.prod}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
DAILY_KEEP="${DAILY_KEEP:-7}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
PG_USER="${POSTGRES_USER:-switchboard}"
PG_DB="${POSTGRES_DB:-switchboard}"

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

TMP_DUMP="$(mktemp "${BACKUP_DIR}/switchboard-${STAMP}.XXXXXX.dump")"
trap 'rm -f "$TMP_DUMP"' EXIT

docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" exec -T postgres \
  pg_dump -U "$PG_USER" -d "$PG_DB" --format=custom --no-owner --no-acl > "$TMP_DUMP"

if [[ -n "${BACKUP_PASSPHRASE:-}" ]]; then
  OUT_FILE="${BACKUP_DIR}/switchboard-${STAMP}.dump.enc"
  openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt \
    -in "$TMP_DUMP" -out "$OUT_FILE" -pass env:BACKUP_PASSPHRASE
else
  OUT_FILE="${BACKUP_DIR}/switchboard-${STAMP}.dump"
  mv "$TMP_DUMP" "$OUT_FILE"
fi

chmod 600 "$OUT_FILE"
sha256sum "$OUT_FILE" > "${OUT_FILE}.sha256"
chmod 600 "${OUT_FILE}.sha256"

# Retain newest N daily backups (copy weekly snapshots off-host via rsync/rclone/object storage).
ls -1t "${BACKUP_DIR}"/switchboard-*.dump* 2>/dev/null | grep -v '\.sha256$' | tail -n +$((DAILY_KEEP + 1)) | while read -r old; do
  rm -f "$old" "${old}.sha256"
done

echo "Backup created: ${OUT_FILE}"
echo "Remember to copy ${OUT_FILE} and ${OUT_FILE}.sha256 to independent off-host storage."
