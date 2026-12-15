# Sourced by the backup scripts: notify "<title>" "<message>" [priority] [tags]
# Reads NTFY_URL, NTFY_TOPIC and NTFY_TOKEN from the environment or from app.env.
# Without them it only prints; a failed push never fails the caller.

NTFY_ENV=${BIRAMAIL_DIR:-/server/services/biramail}/app.env
ntfy_get() {
  eval "v=\${$1:-}"
  if [ -z "$v" ] && [ -r "$NTFY_ENV" ]; then
    v=$(sed -n "s/^$1=//p" "$NTFY_ENV" | tail -1)
  fi
  printf '%s' "$v"
}

notify() {
  url=$(ntfy_get NTFY_URL)
  topic=$(ntfy_get NTFY_TOPIC)
  token=$(ntfy_get NTFY_TOKEN)
  set -- "$1" "$2" "${3:-default}" "${4:-}"
  echo "[$3] $1: $2" >&2
  [ -n "$url" ] && [ -n "$topic" ] || return 0
  if [ -n "$token" ]; then
    curl -fsS -m 15 -H "Authorization: Bearer $token" -H "Title: $1" -H "Priority: $3" \
      -H "Tags: $4" -d "$2" "${url%/}/$topic" >/dev/null 2>&1 || true
  else
    curl -fsS -m 15 -H "Title: $1" -H "Priority: $3" -H "Tags: $4" -d "$2" \
      "${url%/}/$topic" >/dev/null 2>&1 || true
  fi
}
