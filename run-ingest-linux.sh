#!/bin/bash
# run-ingest-linux.sh - systemd entry point for song-ingest on the cloud
# Signal hub VM (deploy/systemd/song-ingest.service, started by
# song-ingest.path when signal-hub drops a worship envelope in the journal,
# and by song-ingest.timer every 5 minutes for the LV Zion outbox). The Mac
# keeps run-ingest.sh.
#
#   SONG_INGEST_CONFIG_OVERLAY  the VM overlay (signalSource journal, OCR, paths)
#   SONG_INGEST_DATA_DIR        state, logs, spool, LV Zion outbox
#   SONG_INGEST_ARGS            "--dry-run" during the shadow nights (set-mode.sh)
#   HEARTBEATS_FILE             local JSON-lines ledger (same shape as the Mac's)
# The LV Zion token comes from the systemd credential lvzion_token; ingest.js
# removes it from its environment as soon as it has read it.

set -u
REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
export SONG_INGEST_CONFIG_OVERLAY="${SONG_INGEST_CONFIG_OVERLAY:-/etc/signal-hub/song-ingest.overlay.json}"
export SONG_INGEST_DATA_DIR="${SONG_INGEST_DATA_DIR:-/var/lib/signal-hub/song-ingest}"
HEARTBEATS_FILE="${HEARTBEATS_FILE:-/var/lib/signal-hub/heartbeats.jsonl}"
BIN="$REPO_DIR/deploy/bin"

LV_ZION_SONG_INGEST_TOKEN=""
if [ -n "${CREDENTIALS_DIRECTORY:-}" ] && [ -s "${CREDENTIALS_DIRECTORY}/lvzion_token" ]; then
  LV_ZION_SONG_INGEST_TOKEN="$(tr -d '\r\n' < "${CREDENTIALS_DIRECTORY}/lvzion_token")"
fi
export LV_ZION_SONG_INGEST_TOKEN

# Song-data token (worship-duty-app's songIngest function): the systemd
# credential worship_song_token. Without it the Firestore reads and writes are
# refused by the database, and ingest.log says so.
WORSHIP_SONG_INGEST_TOKEN=""
if [ -n "${CREDENTIALS_DIRECTORY:-}" ] && [ -s "${CREDENTIALS_DIRECTORY}/worship_song_token" ]; then
  WORSHIP_SONG_INGEST_TOKEN="$(tr -d '\r\n' < "${CREDENTIALS_DIRECTORY}/worship_song_token")"
fi
export WORSHIP_SONG_INGEST_TOKEN

START=$(date +%s)
# shellcheck disable=SC2086
/usr/bin/node "$REPO_DIR/ingest.js" ${SONG_INGEST_ARGS:-}
CODE=$?
DUR=$(( $(date +%s) - START ))

if [ "$CODE" -eq 0 ]; then OK=true; STATUS=ok; else OK=false; STATUS=fail; fi
printf '{"job":"song-ingest","ts":"%s","ok":%s,"detail":"exit %s"}\n' \
  "$(date --iso-8601=seconds)" "$OK" "$CODE" >> "$HEARTBEATS_FILE" 2>/dev/null || true
"$BIN/beat.sh" song-ingest "$STATUS" "exit $CODE" "$DUR"
"$BIN/hc-ping.sh" hc_song_ingest "$STATUS"

exit $CODE
