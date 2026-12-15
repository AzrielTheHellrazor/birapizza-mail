#!/bin/sh
# Every few minutes from cron: alerts via ntfy when the biramail stack is not
# healthy (a container down or unhealthy, or the public /health/ready failing),
# and once more when it recovers. A state file keeps it from repeating the
# same alert on every run; a still-broken stack is reminded about every hour.
set -eu

DIR=${BIRAMAIL_DIR:-/server/services/biramail}
STATE=${WATCHDOG_STATE:-/var/lib/biramail-watchdog}
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
. "$SCRIPT_DIR/ntfy.sh"

host=$(sed -n 's/^BIRAMAIL_HOST=//p' "$DIR/.env" 2>/dev/null | tail -1)
host=${host:-api.mail.bira.pizza}

problems=""
for svc in app db; do
  status=$(docker compose -p biramail --project-directory "$DIR" ps --format '{{.Service}} {{.State}} {{.Health}}' 2>/dev/null \
    | awk -v s="$svc" '$1 == s { print $2 "/" $3 }')
  case "$status" in
    running/healthy) ;;
    "") problems="$problems $svc:missing" ;;
    *) problems="$problems $svc:$status" ;;
  esac
done
curl -fsS -m 10 "https://$host/health/ready" >/dev/null 2>&1 || problems="$problems https:/health/ready"

mkdir -p "$STATE"
now=$(date +%s)
last=$(cat "$STATE/last-alert" 2>/dev/null || echo 0)
if [ -n "$problems" ]; then
  if [ ! -f "$STATE/down" ] || [ $((now - last)) -ge 3600 ]; then
    notify "biramail is down" "Problems:$problems" urgent rotating_light
    echo "$now" > "$STATE/last-alert"
  fi
  touch "$STATE/down"
  exit 1
fi
if [ -f "$STATE/down" ]; then
  rm -f "$STATE/down"
  notify "biramail recovered" "All checks pass again" default white_check_mark
fi
