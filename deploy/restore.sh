#!/usr/bin/env bash
# Restore a Switchboard PostgreSQL backup and invalidate active sessions/tickets per Section 6.2.
# Usage:
#   BACKUP_PASSPHRASE='...' ./deploy/restore.sh /path/to/switchboard-YYYYMMDDTHHMMSSZ.dump.enc
set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "Usage: $0 <backup-file.dump|backup-file.dump.enc>" >&2
  exit 1
fi

BACKUP_FILE="$1"
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"
ENV_FILE="${ENV_FILE:-.env.prod}"
PG_USER="${POSTGRES_USER:-switchboard}"
PG_DB="${POSTGRES_DB:-switchboard}"

if [[ ! -f "$BACKUP_FILE" ]]; then
  echo "Backup file not found: $BACKUP_FILE" >&2
  exit 1
fi

if [[ -f "${BACKUP_FILE}.sha256" ]]; then
  sha256sum -c "${BACKUP_FILE}.sha256"
fi

TMP_DUMP="$(mktemp)"
trap 'rm -f "$TMP_DUMP"' EXIT

if [[ "$BACKUP_FILE" == *.enc ]]; then
  if [[ -z "${BACKUP_PASSPHRASE:-}" ]]; then
    echo "BACKUP_PASSPHRASE is required to decrypt ${BACKUP_FILE}" >&2
    exit 1
  fi
  openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 \
    -in "$BACKUP_FILE" -out "$TMP_DUMP" -pass env:BACKUP_PASSPHRASE
else
  cp "$BACKUP_FILE" "$TMP_DUMP"
fi

echo "Stopping app writes before restore..."
docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" stop app || true

echo "Restoring database ${PG_DB}..."
docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" exec -T postgres \
  pg_restore -U "$PG_USER" -d "$PG_DB" --clean --if-exists --no-owner --no-acl < "$TMP_DUMP"

echo "Applying post-restore security invalidation (sessions, tickets, active credentials & leases)..."
docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" exec -T postgres \
  psql -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=1 <<'SQL'
BEGIN;
UPDATE web_sessions SET revoked_at = now() WHERE revoked_at IS NULL;
UPDATE account_tickets SET revoked_at = now() WHERE consumed_at IS NULL AND revoked_at IS NULL;
UPDATE agent_credentials SET revoked_at = now(), revoke_reason = 'post_restore_invalidation' WHERE revoked_at IS NULL;
UPDATE work_claims SET released_at = now(), release_reason = 'post_restore_invalidation' WHERE released_at IS NULL;
UPDATE session_runtimes SET state = 'stopped', version = version + 1, expires_at = now() WHERE state IN ('waiting', 'running');
COMMIT;
SQL

echo "Restore complete. Audit recent membership revocations before starting the app container:"
echo "  docker compose -f ${COMPOSE_FILE} --env-file ${ENV_FILE} up -d app"
