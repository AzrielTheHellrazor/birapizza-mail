#!/bin/sh
# Copies the local backups (see backup.sh) to an S3-compatible bucket, normally
# Cloudflare R2. Runs at the end of backup.sh when $DIR/offsite.env exists, and
# can be run by hand:   sh offsite.sh
#
# Bucket layout (same as the local one):
#   snapshots/<UTC timestamp>/db.dump[.enc]  and  blobs.txt
#   blobs/<aa>/<bb>/<sha256>[.enc]
#
# Only PUT requests are made: no listing, no reads, no deletes. What has been
# uploaded is remembered in $BACKUP_DIR/offsite/ so every object is sent once.
# A PUT carries "If-None-Match: *", so an object that is already there is never
# overwritten (412 counts as done). Retention in the bucket is done by the
# bucket's own lifecycle and lock rules, not by this script.
#
# Cost guards (R2 free tier: 10 GB-month storage, 1M Class A ops per month):
#   OFFSITE_MAX_BYTES   refuse to upload when the estimated bucket size would
#                       exceed this (default 8 GiB) and alert instead
#   OFFSITE_MAX_PUTS    PUT requests per run at most (default 20000, so at most
#                       ~620k per month); the rest goes on the next run
#   OFFSITE_KEEP_DAYS   the bucket's lifecycle age for snapshots/ (default 35),
#                       used for the size estimate and to skip older snapshots
#
# offsite.env (root only, 600):
#   OFFSITE_ENDPOINT=https://<account id>.r2.cloudflarestorage.com
#   OFFSITE_BUCKET=bira-mail-backups
#   OFFSITE_ACCESS_KEY_ID=...
#   OFFSITE_SECRET_ACCESS_KEY=...
#   OFFSITE_REGION=auto                       (optional)
#   OFFSITE_ENCRYPTION_KEY_FILE=/path/to/key  (optional: AES-256 via openssl
#                                              before upload, adds .enc)
set -eu

DIR=${BIRAMAIL_DIR:-/server/services/biramail}
BACKUP_DIR=${BACKUP_DIR:-/server/backups/biramail}
OFFSITE_ENV=${OFFSITE_ENV:-$DIR/offsite.env}
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
. "$SCRIPT_DIR/ntfy.sh"

fail() {
  trap - EXIT
  notify "biramail off-site backup failed" "$1" high warning
  echo "offsite failed: $1" >&2
  exit 1
}
trap 'fail "unexpected error on line ${LINENO:-?}"' EXIT

[ -r "$OFFSITE_ENV" ] || fail "$OFFSITE_ENV missing"
# shellcheck disable=SC1090
. "$OFFSITE_ENV"
: "${OFFSITE_ENDPOINT:?}" "${OFFSITE_BUCKET:?}" "${OFFSITE_ACCESS_KEY_ID:?}" "${OFFSITE_SECRET_ACCESS_KEY:?}"
REGION=${OFFSITE_REGION:-auto}
KEY_FILE=${OFFSITE_ENCRYPTION_KEY_FILE:-}
MAX_BYTES=${OFFSITE_MAX_BYTES:-8589934592}
MAX_PUTS=${OFFSITE_MAX_PUTS:-20000}
KEEP_DAYS=${OFFSITE_KEEP_DAYS:-35}
[ -z "$KEY_FILE" ] || [ -r "$KEY_FILE" ] || fail "encryption key $KEY_FILE not readable"

STATE="$BACKUP_DIR/offsite"
umask 077
install -d -m 700 "$STATE"
touch "$STATE/blobs.done" "$STATE/snapshots.done"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"; fail "unexpected error on line ${LINENO:-?}"' EXIT

# Size estimate of the bucket after this run: every blob (the bucket keeps them
# like the local mirror does) plus KEEP_DAYS daily dumps of the newest size.
blob_bytes=$(du -sb "$BACKUP_DIR/blobs" | cut -f1)
newest=$(find "$BACKUP_DIR/snapshots" -mindepth 1 -maxdepth 1 -type d ! -name '*.partial' | sort | tail -1)
dump_bytes=0
[ -z "$newest" ] || dump_bytes=$(stat -c %s "$newest/db.dump")
estimate=$((blob_bytes + dump_bytes * KEEP_DAYS))
[ "$estimate" -le "$MAX_BYTES" ] || fail "estimated bucket size $estimate bytes is over OFFSITE_MAX_BYTES ($MAX_BYTES); nothing uploaded"

puts=0
# put <local file> <object key>: 0 = stored or already there.
put() {
  [ "$puts" -lt "$MAX_PUTS" ] || return 2
  src=$1 key=$2
  if [ -n "$KEY_FILE" ]; then
    openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass "file:$KEY_FILE" \
      -in "$src" -out "$TMP/body" || return 1
    src=$TMP/body key=$key.enc
  fi
  puts=$((puts + 1))
  code=$(curl -sS -o "$TMP/resp" -w '%{http_code}' -m 600 --retry 3 --retry-delay 5 \
    --aws-sigv4 "aws:amz:$REGION:s3" --user "$OFFSITE_ACCESS_KEY_ID:$OFFSITE_SECRET_ACCESS_KEY" \
    -H "x-amz-content-sha256: UNSIGNED-PAYLOAD" -H "If-None-Match: *" \
    -H "Content-Type: application/octet-stream" \
    -T "$src" "${OFFSITE_ENDPOINT%/}/$OFFSITE_BUCKET/$key") || return 1
  case $code in
    200|412) return 0 ;;
    *) echo "PUT $key -> HTTP $code: $(head -c 300 "$TMP/resp")" >&2; return 1 ;;
  esac
}

# 1. Blobs first, so a snapshot in the bucket never points at a missing blob.
new_blobs=0
(cd "$BACKUP_DIR/blobs" && find . -type f ! -name '*.part' | sed 's|^\./||' | sort) > "$TMP/blobs.all"
sort "$STATE/blobs.done" > "$TMP/blobs.done"
comm -23 "$TMP/blobs.all" "$TMP/blobs.done" > "$TMP/blobs.todo"
while read -r f; do
  if put "$BACKUP_DIR/blobs/$f" "blobs/$f"; then
    echo "$f" >> "$STATE/blobs.done"; new_blobs=$((new_blobs + 1))
  else
    rc=$?; [ "$rc" -eq 2 ] && break; fail "upload of blob $f failed"
  fi
done < "$TMP/blobs.todo"
left=$(($(wc -l < "$TMP/blobs.todo") - new_blobs))

# 2. Snapshots younger than KEEP_DAYS that are not in the bucket yet, oldest first.
new_snaps=0
if [ "$left" -eq 0 ]; then
  for snap in $(find "$BACKUP_DIR/snapshots" -mindepth 1 -maxdepth 1 -type d ! -name '*.partial' -mtime -"$KEEP_DAYS" | sort); do
    name=$(basename "$snap")
    grep -qx "$name" "$STATE/snapshots.done" && continue
    put "$snap/db.dump" "snapshots/$name/db.dump" || fail "upload of $name/db.dump failed (or PUT limit reached)"
    put "$snap/blobs.txt" "snapshots/$name/blobs.txt" || fail "upload of $name/blobs.txt failed (or PUT limit reached)"
    echo "$name" >> "$STATE/snapshots.done"; new_snaps=$((new_snaps + 1))
  done
fi

rm -rf "$TMP"
trap - EXIT
[ "$left" -eq 0 ] || notify "biramail off-site backup behind" "$left blobs left for the next run (PUT limit $MAX_PUTS)" default warning
echo "offsite ok: $new_blobs blobs, $new_snaps snapshots, $puts PUTs, estimated bucket size $estimate bytes${KEY_FILE:+ (encrypted)}"
