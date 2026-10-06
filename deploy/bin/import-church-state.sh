#!/bin/bash
# import-church-state.sh FILE.tgz - CUTOVER step: load the Mac's
# church-announcements state into the VM data dir, so processed ids, pending
# approvals, forwarding offers, rules and the posts archive carry over and
# nothing is offered twice. Run with sudo while church-announcements is stopped.
#
# The tarball is made on the Mac (X5-MAC-STEPS.md, cutover) and holds only:
#   state.json pending.json forwarding.json summary-state.json
#   rules/forward-rules.json posts/ attachments/
# Whatever the VM had is kept as a timestamped copy first.
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run with sudo" >&2; exit 2; }
SRC="${1:?usage: sudo import-church-state.sh FILE.tgz}"
DEST=/var/lib/signal-hub/church-announcements
STAMP="$(date +%Y%m%d-%H%M%S)"

if systemctl is-active --quiet church-announcements.service; then
  echo "church-announcements is running; wait for it to finish (or stop the .path/.timer) and retry"; exit 1
fi
LIST="$(tar -tzf "$SRC")"
if echo "$LIST" | grep -qvE '^(\./)?(state\.json|pending\.json|forwarding\.json|summary-state\.json|rules/?|rules/forward-rules\.json|posts/.*|posts/?|attachments/.*|attachments/?)$'; then
  echo "unexpected entries in $SRC; refusing:"; echo "$LIST" | grep -vE '^(\./)?(state\.json|pending\.json|forwarding\.json|summary-state\.json|rules/?|rules/forward-rules\.json|posts/.*|posts/?|attachments/.*|attachments/?)$' | head
  exit 1
fi
mkdir -p "$DEST.before-import-$STAMP"
cp -a "$DEST/." "$DEST.before-import-$STAMP/" 2>/dev/null || true
tar -xzf "$SRC" -C "$DEST" --no-same-owner
chown -R signalhub:signalhub "$DEST"
find "$DEST" -type d -exec chmod 0750 {} + ; find "$DEST" -type f -exec chmod 0640 {} +
echo "imported. Previous VM copy kept in $DEST.before-import-$STAMP"
echo "processedIds: $(jq '.processedIds | length' "$DEST/state.json" 2>/dev/null || echo '?'), pending items: $(jq '.items | length' "$DEST/pending.json" 2>/dev/null || echo '?')"
