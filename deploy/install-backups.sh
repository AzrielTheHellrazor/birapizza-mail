#!/bin/sh
# Installs the backup and monitoring jobs on the devserver (as root). Safe to re-run.
#
#   sh install-backups.sh
#
# Copies backup.sh, offsite.sh, restore-test.sh, watchdog.sh and ntfy.sh next to the stack
# and adds /etc/cron.d/biramail-backup:
#   daily 04:45 server time   backup.sh
#   Sundays 05:30             restore-test.sh
#   every 5 minutes           watchdog.sh (alerts when the stack is down)
# Alerts go to ntfy when NTFY_URL and NTFY_TOPIC are set in app.env.
set -eu

DIR=/server/services/biramail
SRC=$(cd "$(dirname "$0")" && pwd)
[ -d "$DIR" ] || { echo "$DIR missing: run server-setup.sh first" >&2; exit 1; }
command -v curl >/dev/null || { echo "curl missing" >&2; exit 1; }

install -m 750 "$SRC/backup.sh" "$DIR/backup.sh"
install -m 750 "$SRC/restore-test.sh" "$DIR/restore-test.sh"
install -m 750 "$SRC/watchdog.sh" "$DIR/watchdog.sh"
install -m 640 "$SRC/ntfy.sh" "$DIR/ntfy.sh"
install -m 750 "$SRC/offsite.sh" "$DIR/offsite.sh"
install -d -m 700 /server/backups/biramail

cat > /etc/cron.d/biramail-backup <<EOT
# biramail: daily backup and weekly restore test (see $DIR/backup.sh)
SHELL=/bin/sh
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
45 4 * * * root $DIR/backup.sh >> /var/log/biramail-backup.log 2>&1
30 5 * * 0 root $DIR/restore-test.sh >> /var/log/biramail-backup.log 2>&1
*/5 * * * * root $DIR/watchdog.sh > /dev/null 2>> /var/log/biramail-watchdog.log
EOT
chmod 644 /etc/cron.d/biramail-backup
echo "installed; first run now:"
"$DIR/backup.sh"
