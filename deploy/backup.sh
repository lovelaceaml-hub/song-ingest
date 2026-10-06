#!/bin/bash
# backup.sh - daily (signal-hub-backup.timer, 02:30 Pacific).
#
# Backs up the app STATE (not the Signal keys) as one tarball encrypted with
# age to a public key, uploaded to the project's us-west1 bucket (90-day
# lifecycle, set by create-signal-hub.sh). The VM's service account may only
# create objects there: it cannot read, list or delete old backups.
#
# Included: church-announcements state, pending approvals, forwarding offers,
#   rules, posts, archived attachments; song-ingest state, spool, LV Zion
#   outbox; journal incoming and parked queue rows; the non-secret /etc configs.
# Never included: /var/lib/signal-hub/signal-cli (a copy of it is a working
#   linked device that can read every chat; restore is a QR re-link), secrets.
#
#   /etc/signal-hub/backup-age-recipient.txt  age public key (age1...)
#   BACKUP_BUCKET in /etc/signal-hub/signal-hub.env
# Missing either: logs, sends a "warn" beat, exits 0.

set -euo pipefail
BIN="$(cd "$(dirname "$0")" && pwd)/bin"
RECIPIENT_FILE=/etc/signal-hub/backup-age-recipient.txt
START=$(date +%s)
BUCKET="${BACKUP_BUCKET:-}"

if [ -z "$BUCKET" ] || [ ! -s "$RECIPIENT_FILE" ]; then
  echo "backup skipped: BACKUP_BUCKET or $RECIPIENT_FILE not set up yet"
  "$BIN/beat.sh" signal-hub-backup warn "not configured"
  exit 0
fi

STAMP="$(date +%Y-%m-%dT%H%M%S%z)"
OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT
NAME="signal-hub-state-$STAMP.tar.gz.age"

cd /
tar --create --gzip --file - \
  --exclude='var/lib/signal-hub/signal-cli' \
  --exclude='var/lib/signal-hub/church-announcements/inbox-dry-run' \
  --exclude='*.tmp' \
  --ignore-failed-read \
  var/lib/signal-hub/church-announcements \
  var/lib/signal-hub/song-ingest \
  var/lib/signal-hub/journal/incoming \
  var/lib/signal-hub/journal/pending-supabase \
  var/lib/signal-hub/mirror-queue \
  var/lib/signal-hub/ocr \
  etc/signal-hub/signal-hub.env etc/signal-hub/modes.env \
  2>/dev/null \
| age --encrypt --recipients-file "$RECIPIENT_FILE" --output "$OUT/$NAME"

SIZE=$(stat -c %s "$OUT/$NAME")
gcloud storage cp --quiet --no-user-output-enabled "$OUT/$NAME" "gs://$BUCKET/daily/$NAME"
DUR=$(( $(date +%s) - START ))
echo "backup ok: $NAME ($SIZE bytes) in ${DUR}s"
"$BIN/beat.sh" signal-hub-backup ok "$SIZE bytes" "$DUR"
