#!/bin/sh
# Proves the newest backup can be restored: loads its dump into a throwaway
# PostgreSQL container (no network, removed afterwards), checks that the schema
# and row counts look right, and that every blob the restored rows reference is
# in the blob mirror with a matching SHA-256. Weekly from cron; alerts via ntfy.
set -eu

BACKUP_DIR=${BACKUP_DIR:-/server/backups/biramail}
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
. "$SCRIPT_DIR/ntfy.sh"

SNAP=$(find "$BACKUP_DIR/snapshots" -mindepth 1 -maxdepth 1 -type d ! -name '*.partial' | sort | tail -1)
NAME=biramail-restore-test-$$

fail() {
  trap - EXIT
  notify "biramail restore test failed" "$1 (${SNAP:-no snapshot})" high warning
  echo "restore test failed: $1" >&2
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  exit 1
}
trap 'fail "unexpected error on line ${LINENO:-?}"' EXIT

[ -n "$SNAP" ] || fail "no snapshot found"
# A snapshot older than two days means the daily backup has stopped.
[ -z "$(find "$SNAP" -maxdepth 0 -mtime +2)" ] || fail "newest snapshot is older than 2 days"

docker run -d --name "$NAME" --network none -e POSTGRES_PASSWORD=restore \
  -v "$SNAP/db.dump:/db.dump:ro" postgres:16-alpine >/dev/null || fail "could not start postgres"
i=0
until docker exec "$NAME" pg_isready -U postgres >/dev/null 2>&1; do
  i=$((i + 1)); [ "$i" -lt 60 ] || fail "postgres did not start"; sleep 1
done
sleep 2
docker exec "$NAME" pg_restore -U postgres -d postgres --no-owner --exit-on-error /db.dump \
  || fail "pg_restore failed"

q() { docker exec "$NAME" psql -U postgres -d postgres -At -c "$1"; }
for table in apps mail_accounts mailboxes messages outbound_messages; do
  q "select 1 from $table limit 1" >/dev/null || fail "table $table missing after restore"
done
counts=$(q "select (select count(*) from apps)||' apps, '||(select count(*) from mail_accounts)
  ||' accounts, '||(select count(*) from messages)||' messages'")

bad=0
checked=0
for id in $(q "select blob_id from messages union select blob_id from outbound_messages
  union select blob_id from jmap_uploads"); do
  p="$BACKUP_DIR/blobs/$(printf '%s' "$id" | cut -c1-2)/$(printf '%s' "$id" | cut -c3-4)/$id"
  if [ ! -f "$p" ] || [ "$(sha256sum "$p" | cut -d' ' -f1)" != "$id" ]; then bad=$((bad + 1)); fi
  checked=$((checked + 1))
done
[ "$bad" -eq 0 ] || fail "$bad of $checked blobs missing or corrupt"

docker rm -f "$NAME" >/dev/null
trap - EXIT
echo "restore test ok: $SNAP ($counts, $checked blobs verified)"
notify "biramail restore test ok" "$counts, $checked blobs verified" low white_check_mark
