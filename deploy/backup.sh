#!/bin/sh
# Daily backup of the biramail stack: a PostgreSQL dump plus the blob store.
#
#   sh backup.sh            (as root on the devserver, normally from cron)
#
# Layout under $BACKUP_DIR (default /server/backups/biramail):
#   snapshots/<UTC timestamp>/db.dump    pg_dump custom format
#   snapshots/<UTC timestamp>/blobs.txt  blob ids the snapshot needs
#   blobs/<aa>/<bb>/<sha256>             shared mirror of the blob store
#
# Blobs are content-addressed and never change, so they are copied once into the
# mirror instead of into every snapshot. The database is dumped first and the
# blobs copied afterwards: every blob a dumped row points to already exists.
# Snapshots older than KEEP_DAYS are deleted; blobs are never deleted from the
# mirror. Any failure is pushed to ntfy (NTFY_* from app.env) and exits non-zero.
# Afterwards offsite.sh copies new files to Cloudflare R2 when offsite.env exists.
set -eu

DIR=${BIRAMAIL_DIR:-/server/services/biramail}
BACKUP_DIR=${BACKUP_DIR:-/server/backups/biramail}
KEEP_DAYS=${KEEP_DAYS:-14}
PROJECT=biramail
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
. "$SCRIPT_DIR/ntfy.sh"

STAMP=$(date -u +%Y%m%dT%H%M%SZ)
SNAP="$BACKUP_DIR/snapshots/$STAMP"

fail() {
  trap - EXIT
  notify "biramail backup failed" "$1 (snapshot $STAMP)" high warning
  echo "backup failed: $1" >&2
  rm -rf "$SNAP.partial"
  exit 1
}
trap 'fail "unexpected error on line ${LINENO:-?}"' EXIT

umask 077
install -d -m 700 "$BACKUP_DIR/snapshots" "$BACKUP_DIR/blobs"
mkdir "$SNAP.partial"

compose() { docker compose -p "$PROJECT" --project-directory "$DIR" "$@"; }

# 1. Database (consistent snapshot inside one transaction).
compose exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' \
  > "$SNAP.partial/db.dump" || fail "pg_dump failed"
[ -s "$SNAP.partial/db.dump" ] || fail "empty database dump"

# 2. Blob ids the dumped rows reference, read from the live database right after the dump.
compose exec -T db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -c "
  select blob_id from messages union select blob_id from outbound_messages
  union select blob_id from jmap_uploads"' > "$SNAP.partial/blobs.txt" \
  || fail "could not list blob ids"

# 3. New blobs into the mirror (never overwrites, never deletes).
SRC=$(docker volume inspect -f '{{.Mountpoint}}' "${DATA_VOLUME:-biramail-data}")/blobs
if [ -d "$SRC" ]; then
  (cd "$SRC" && find . -type f ! -name '*.tmp') | while read -r f; do
    [ -e "$BACKUP_DIR/blobs/$f" ] && continue
    mkdir -p "$BACKUP_DIR/blobs/$(dirname "$f")"
    cp -p "$SRC/$f" "$BACKUP_DIR/blobs/$f.part" && mv "$BACKUP_DIR/blobs/$f.part" "$BACKUP_DIR/blobs/$f"
  done || fail "copying blobs failed"
fi

# 4. Every referenced blob must be in the mirror.
missing=0
while read -r id; do
  [ -n "$id" ] || continue
  p=$(printf '%s' "$id" | cut -c1-2)/$(printf '%s' "$id" | cut -c3-4)/$id
  [ -f "$BACKUP_DIR/blobs/$p" ] || missing=$((missing + 1))
done < "$SNAP.partial/blobs.txt"
[ "$missing" -eq 0 ] || fail "$missing referenced blobs are missing from the mirror"

mv "$SNAP.partial" "$SNAP"

# 5. Retention.
find "$BACKUP_DIR/snapshots" -mindepth 1 -maxdepth 1 -type d -mtime +"$KEEP_DAYS" \
  -exec rm -rf {} +

trap - EXIT
size=$(du -sh "$SNAP/db.dump" | cut -f1)
blobs=$(wc -l < "$SNAP/blobs.txt" | tr -d ' ')
echo "backup ok: $SNAP (db $size, $blobs blobs)"

# 6. Off-site copy (Cloudflare R2) when configured. It alerts on its own; a
# failed upload does not make the local backup a failure.
if [ -r "${OFFSITE_ENV:-$DIR/offsite.env}" ]; then
  sh "$SCRIPT_DIR/offsite.sh" || true
fi
