#!/bin/bash
# heartbeat.sh - every 5 minutes (signal-hub-heartbeat.timer).
#
# Checks the Signal hub and reports it three ways:
#   1. an ops beat, job "signal-hub", host "vm" (bin/beat.sh, monitoring contract v1)
#   2. a healthchecks.io ping (bin/hc-ping.sh hc_signal_hub): the real alarm
#      for a dead VM, which cannot report anything itself
#   3. one ntfy push when the state first turns to fail (not every 5 minutes)
# Checks: signal-cli and signal-hub active; hub-status.json fresh and
# connected; last Signal notification not older than 12 h; RELINK_NEEDED and
# LV_ZION_STUCK sentinels; disk and memory headroom; journal backlog.
# No message content is read. Always exits 0.

set -u
DATA=/var/lib/signal-hub
BIN="$(cd "$(dirname "$0")" && pwd)/bin"
STATE="$DATA/heartbeat-state"
STATUS=ok
DETAIL=()

warn() { [ "$STATUS" = ok ] && STATUS=warn; DETAIL+=("$1"); }
fail() { STATUS=fail; DETAIL+=("$1"); }

for u in signal-cli signal-hub; do
  systemctl is-active --quiet "$u.service" || fail "$u inactive"
done

[ -e "$DATA/RELINK_NEEDED" ] && fail "RELINK_NEEDED"
[ -e "$DATA/song-ingest/LV_ZION_STUCK" ] && warn "LV_ZION_STUCK"

NOW=$(date +%s)
if [ -r "$DATA/hub-status.json" ]; then
  W=$(jq -r '.writtenAt // empty' "$DATA/hub-status.json" 2>/dev/null)
  C=$(jq -r '.connected // false' "$DATA/hub-status.json" 2>/dev/null)
  N=$(jq -r '.lastNotificationAt // empty' "$DATA/hub-status.json" 2>/dev/null)
  P=$(jq -r '.parked // 0' "$DATA/hub-status.json" 2>/dev/null)
  [ -n "$W" ] && [ $(( NOW - $(date -d "$W" +%s) )) -gt 180 ] && fail "hub status stale"
  [ "$C" = "true" ] || fail "hub not connected to signal-cli"
  if [ -n "$N" ]; then
    AGE=$(( NOW - $(date -d "$N" +%s) ))
    [ "$AGE" -gt 43200 ] && warn "no Signal traffic for $(( AGE / 3600 ))h"
  fi
  [ "${P:-0}" -gt 0 ] && warn "$P queue row(s) waiting for Supabase"
else
  fail "no hub-status.json"
fi

INCOMING=$(find "$DATA/journal/incoming" -name '*.json' 2>/dev/null | wc -l)
[ "$INCOMING" -gt 20 ] && warn "$INCOMING envelopes stuck in journal/incoming"

DISK=$(df --output=pcent "$DATA" | tail -1 | tr -dc '0-9')
[ "${DISK:-0}" -ge 90 ] && fail "disk ${DISK}%" || { [ "${DISK:-0}" -ge 80 ] && warn "disk ${DISK}%"; }
MEM_AVAIL=$(awk '/MemAvailable/ {print $2}' /proc/meminfo)
MEM_TOTAL=$(awk '/MemTotal/ {print $2}' /proc/meminfo)
MEM_USED_PCT=$(( 100 - MEM_AVAIL * 100 / MEM_TOTAL ))
[ "$MEM_USED_PCT" -ge 90 ] && warn "memory ${MEM_USED_PCT}%"

MSG="disk ${DISK}% mem ${MEM_USED_PCT}%"
[ ${#DETAIL[@]} -gt 0 ] && MSG="$(IFS='; '; echo "${DETAIL[*]}"); $MSG"
echo "signal-hub $STATUS: $MSG"

"$BIN/beat.sh" signal-hub "$STATUS" "$MSG"
if [ "$STATUS" = fail ]; then "$BIN/hc-ping.sh" hc_signal_hub fail; else "$BIN/hc-ping.sh" hc_signal_hub ok; fi

PREV="$(cat "$STATE" 2>/dev/null || echo ok)"
if [ "$STATUS" = fail ] && [ "$PREV" != fail ]; then
  "$BIN/notify.sh" "Signal hub" "Signal hub failing: ${MSG:0:200}" || true
fi
echo "$STATUS" > "$STATE"
exit 0
