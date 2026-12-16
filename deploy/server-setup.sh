#!/bin/sh
# One-time server preparation for biramail deploys. Run as root on the devserver:
#
#   sh server-setup.sh "<deploy public key>" [api host name]
#
# Safe to re-run: existing secrets are kept, the authorized_keys line is only
# added once. It touches nothing that belongs to Stalwart or Traefik.
set -eu

PUBKEY=${1:?usage: server-setup.sh "<deploy public key>" [host]}
HOST=${2:-api.mail.bira.pizza}
DIR=/server/services/biramail
SRC=$(cd "$(dirname "$0")" && pwd)

command -v docker >/dev/null || { echo "docker missing" >&2; exit 1; }
command -v flock >/dev/null || { echo "flock missing (util-linux)" >&2; exit 1; }
docker network inspect proxy >/dev/null 2>&1 || { echo "Traefik network 'proxy' missing" >&2; exit 1; }

install -d -m 750 "$DIR"
install -m 750 "$SRC/remote-deploy.sh" "$DIR/deploy.sh"

umask 077
if [ ! -f "$DIR/db.env" ]; then
  PGPASS=$(openssl rand -hex 24)
  cat > "$DIR/db.env" <<EOT
POSTGRES_USER=biramail
POSTGRES_DB=biramail
POSTGRES_PASSWORD=$PGPASS
EOT
  cat > "$DIR/app.env" <<EOT
DATABASE_URL=postgres://biramail:$PGPASS@db:5432/biramail
ADMIN_TOKEN=$(openssl rand -base64 48 | tr -d '\n')
MAIL_BASE_DOMAIN=bira.pizza
BASE_DOMAIN_APP=bira
PUBLIC_API_URL=https://api.mail.bira.pizza
SMTP_HOSTNAME=mail.bira.pizza
# Stalwart owns port 25 until the MX cutover: inbound SMTP stays off.
SMTP_INBOUND_PORT=0
# Outbound delivery stays off until it is switched on deliberately.
OUTBOUND_ENABLED=false
LOG_LEVEL=info
EOT
  echo "created $DIR/db.env and $DIR/app.env (ADMIN_TOKEN is in app.env)"
fi

if [ ! -f "$DIR/.env" ]; then
  cat > "$DIR/.env" <<EOT
# Read by docker compose for variable substitution. deploy.sh updates BIRAMAIL_TAG.
BIRAMAIL_HOST=$HOST
TRAEFIK_ENTRYPOINT=https
BIRAMAIL_TAG=
EOT
fi

AK=/root/.ssh/authorized_keys
install -d -m 700 /root/.ssh
touch "$AK" && chmod 600 "$AK"
KEYDATA=$(echo "$PUBKEY" | awk '{print $2}')
if ! grep -q "$KEYDATA" "$AK"; then
  echo "command=\"$DIR/deploy.sh\",restrict $PUBKEY" >> "$AK"
  echo "deploy key added to $AK (forced command)"
fi

echo "done. Check TRAEFIK_ENTRYPOINT in $DIR/.env matches Traefik's HTTPS entrypoint."
