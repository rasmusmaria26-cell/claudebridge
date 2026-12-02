#!/bin/sh
# Scheduled PostgreSQL backups (custom format, restorable with pg_restore). Runs inside the
# `backup` service: one dump at start-up, then every BACKUP_INTERVAL_SECONDS (default daily).
# Dumps are written atomically (tmp file + rename) and pruned after BACKUP_RETENTION_DAYS.
set -eu

: "${PGHOST:=db}"
: "${BACKUP_INTERVAL_SECONDS:=86400}"
: "${BACKUP_RETENTION_DAYS:=14}"
mkdir -p /backups

while true; do
  ts=$(date -u +%Y%m%dT%H%M%SZ)
  out="/backups/claudebridge-${ts}.dump"
  if pg_dump -h "$PGHOST" -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc -f "${out}.tmp"; then
    mv "${out}.tmp" "$out"
    echo "backup ok: $out ($(wc -c < "$out") bytes)"
  else
    rm -f "${out}.tmp"
    echo "backup FAILED at ${ts}" >&2
  fi
  find /backups -name 'claudebridge-*.dump' -mtime +"$BACKUP_RETENTION_DAYS" -delete
  sleep "$BACKUP_INTERVAL_SECONDS"
done
