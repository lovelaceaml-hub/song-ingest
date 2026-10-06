#!/bin/bash
# set-mode.sh off|shadow|live - switch the whole Signal hub between modes.
# Run as root on the VM. Writes /etc/signal-hub/modes.env, enables or disables
# the timers that only belong to one mode, restarts what reads the mode.
#
#   off     hub routes locally, publishes nothing to Supabase; song-ingest and
#           the organizer stay stopped (first boot, before the QR link)
#   shadow  the Mac stays live. VM: song-ingest and the organizer run with
#           --dry-run (no Firestore, LV Zion, Signal sends, GroupMe, Notes,
#           Calendar), My Memo rows go to consumer my-memo-shadow, the outbox
#           is never sent, a nightly digest feeds deploy/shadow-diff.js
#   live    after cutover (deploy/RUNBOOK.md section "Cutover")

set -euo pipefail
MODE="${1:-}"
case "$MODE" in off|shadow|live) ;; *) echo "usage: set-mode.sh off|shadow|live" >&2; exit 2;; esac
[ "$(id -u)" -eq 0 ] || { echo "run as root (sudo)" >&2; exit 2; }

case "$MODE" in
  off)    ARGS=""; DRYMOVE=0 ;;
  shadow) ARGS="--dry-run"; DRYMOVE=1 ;;
  live)   ARGS=""; DRYMOVE=0 ;;
esac

TMP="$(mktemp)"
cat > "$TMP" <<ENV
# Written by set-mode.sh on $(date --iso-8601=seconds). Do not edit by hand.
SIGNAL_HUB_MODE=$MODE
SONG_INGEST_ARGS=$ARGS
ORGANIZER_ARGS=$ARGS
CHURCH_DRY_RUN_MOVE=$DRYMOVE
ENV
install -m 0644 -o root -g root "$TMP" /etc/signal-hub/modes.env
rm -f "$TMP"
echo "mode: $MODE"

timers_common="signal-hub-heartbeat.timer signal-hub-backup.timer worship-lib-sync.timer signal-attachments-cleanup.timer"
systemctl enable --now $timers_common >/dev/null

if [ "$MODE" = off ]; then
  systemctl disable --now song-ingest.path song-ingest.timer church-announcements.path church-announcements.timer \
    church-announcements-summary.timer signal-hub-shadow-digest.timer >/dev/null 2>&1 || true
else
  systemctl enable --now song-ingest.path song-ingest.timer church-announcements.path church-announcements.timer >/dev/null
fi
if [ "$MODE" = shadow ]; then
  systemctl enable --now signal-hub-shadow-digest.timer >/dev/null
  systemctl disable --now church-announcements-summary.timer >/dev/null 2>&1 || true
fi
if [ "$MODE" = live ]; then
  systemctl enable --now church-announcements-summary.timer >/dev/null
  systemctl disable --now signal-hub-shadow-digest.timer >/dev/null 2>&1 || true
fi

if systemctl is-enabled --quiet signal-hub.service 2>/dev/null; then
  systemctl restart signal-hub.service
  echo "signal-hub restarted in $MODE mode"
fi
systemctl list-timers --no-pager 'signal-*' 'song-*' 'church-*' 'worship-*' || true
