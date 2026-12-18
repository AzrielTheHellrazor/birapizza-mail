#!/bin/sh
# biramail installer.
#
#   curl -fsSL https://raw.githubusercontent.com/batuyilmazer/birapizza-mail/main/install.sh | sudo sh
#
# Checks the server (Docker, memory, disk, ports, outbound port 25), installs the `biramail`
# command, pulls the image and starts the setup wizard. Everything after `--` goes to
# `biramail setup`, so a non-interactive install (CI, AI agents) is one line:
#
#   curl -fsSL .../install.sh | sudo sh -s -- --domain example.com --yes
#
# Options (before setup flags): --dir <path> (default /opt/biramail), --ref <git ref>,
# BIRAMAIL_SCRIPT=<file> to install a local copy of install/biramail,
# --install-docker (install Docker without asking), --no-start (only write the config).
set -eu

REPO=${BIRAMAIL_REPO:-batuyilmazer/birapizza-mail}
REF=${BIRAMAIL_REF:-main}
DIR=${BIRAMAIL_DIR:-/opt/biramail}
BIN=/usr/local/bin/biramail
INSTALL_DOCKER=ask
START=yes
YES=no
SETUP_ARGS=""

say() { printf '%s\n' "$*" >&2; }
ok() { printf '  \033[32m✓\033[0m %s\n' "$*" >&2; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*" >&2; }
die() { printf '\033[31mbiramail install: %s\033[0m\n' "$*" >&2; exit 1; }
quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --dir) DIR=$2; shift 2 ;;
    --dir=*) DIR=${1#--dir=}; shift ;;
    --ref) REF=$2; shift 2 ;;
    --ref=*) REF=${1#--ref=}; shift ;;
    --install-docker) INSTALL_DOCKER=yes; shift ;;
    --no-start) START=no; shift ;;
    --) shift ;;
    *)
      case "$1" in -y|--yes|--json) YES=yes ;; esac
      SETUP_ARGS="$SETUP_ARGS $(quote "$1")"; shift ;;
  esac
done

# Questions read the terminal even when this script comes through a pipe.
ask() { # ask QUESTION -> 0 for yes
  [ "$YES" = yes ] && return 0
  [ -r /dev/tty ] || return 1
  printf '%s [Y/n] ' "$1" >&2
  read -r reply </dev/tty || reply=n
  case "$reply" in ""|y|Y|yes|e|E|evet) return 0 ;; *) return 1 ;; esac
}

say "biramail installer"
say ""
[ "$(uname -s)" = Linux ] || die "biramail runs on a Linux server"
[ "$(id -u)" -eq 0 ] || die "run as root (curl ... | sudo sh)"

say "Server"
if ! command -v docker >/dev/null 2>&1; then
  if [ "$INSTALL_DOCKER" = yes ] || ask "Docker is not installed. Install it now with get.docker.com?"; then
    curl -fsSL https://get.docker.com | sh
  else
    die "Docker is needed: https://docs.docker.com/engine/install/"
  fi
fi
docker compose version >/dev/null 2>&1 || die "Docker Compose v2 (docker compose) is missing"
ok "Docker $(docker version --format '{{.Server.Version}}' 2>/dev/null || echo '?'), $(docker compose version --short 2>/dev/null || echo compose)"

mem_mb=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 0)
if [ "$mem_mb" -ge 1800 ]; then ok "Memory ${mem_mb} MB"; else warn "Memory ${mem_mb} MB: 2 GB or more is recommended (Rspamd, PostgreSQL)"; fi
mkdir -p "$DIR"
disk_gb=$(df -Pk "$DIR" | awk 'NR==2 {print int($4/1048576)}')
if [ "$disk_gb" -ge 10 ]; then ok "Disk ${disk_gb} GB free"; else warn "Disk ${disk_gb} GB free: mail needs room, 10 GB or more is recommended"; fi

if command -v ss >/dev/null 2>&1; then
  busy=""
  for p in 25 80 443 465 587 993 995; do
    ss -Hltn "sport = :$p" 2>/dev/null | grep -q . && busy="$busy $p"
  done
  if [ -n "$busy" ]; then
    warn "Ports in use:$busy. Another mail server or web server? Stop it, or use --proxy traefik/none in setup."
  else
    ok "Ports 25, 80, 443, 465, 587, 993, 995 are free"
  fi
fi

if timeout 8 sh -c 'exec 3<>/dev/tcp/gmail-smtp-in.l.google.com/25' 2>/dev/null ||
  docker run --rm alpine:3.22 nc -z -w 8 gmail-smtp-in.l.google.com 25 >/dev/null 2>&1; then
  ok "Outbound port 25 is open"
else
  warn "Outbound port 25 looks blocked. Many providers open it on request; without it mail cannot be delivered."
fi

say ""
say "Installing the biramail command"
if [ -n "${BIRAMAIL_SCRIPT:-}" ]; then
  # A local copy (development, air-gapped installs).
  install -m 0755 "$BIRAMAIL_SCRIPT" "$BIN"
else
  tmp=$(mktemp)
  curl -fsSL "https://raw.githubusercontent.com/$REPO/$REF/install/biramail" -o "$tmp" || die "download failed"
  install -m 0755 "$tmp" "$BIN"
  rm -f "$tmp"
fi
printf 'BIRAMAIL_DIR=%s\n' "$DIR" > /etc/default/biramail
ok "$BIN (install folder $DIR)"

say ""
if [ "$YES" = no ] && [ -r /dev/tty ]; then
  # Through `curl | sh` stdin is the script itself: the wizard talks to the terminal.
  eval "biramail setup $SETUP_ARGS" </dev/tty
else
  eval "biramail setup $SETUP_ARGS"
fi

if [ "$START" = yes ]; then
  say ""
  if ask "Start biramail now? (DNS can be added afterwards; HTTPS starts once it points here)"; then
    biramail up || true
    say ""
    say "Run 'biramail doctor' after adding the DNS records to check everything."
  else
    say "Start later with: biramail up"
  fi
fi
