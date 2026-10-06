#!/bin/bash
# export-church-state.sh - ROLLBACK step: pack the VM's church-announcements
# state for the Mac (the reverse of import-church-state.sh). Writes
# ~/church-state-from-vm-<stamp>.tgz in YOUR home directory on the VM; copy it
# to Cloud Shell with gcloud compute scp, download it, unpack on the Mac
# (X5-MAC-STEPS.md, rollback). Run with sudo.
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run with sudo" >&2; exit 2; }
SRC=/var/lib/signal-hub/church-announcements
OUT_DIR="$(getent passwd "${SUDO_USER:-root}" | cut -d: -f6)"
OUT="$OUT_DIR/church-state-from-vm-$(date +%Y%m%d-%H%M%S).tgz"
cd "$SRC"
FILES=()
for f in state.json pending.json forwarding.json summary-state.json rules/forward-rules.json posts attachments; do
  [ -e "$f" ] && FILES+=("$f")
done
tar -czf "$OUT" "${FILES[@]}"
chown "${SUDO_USER:-root}" "$OUT"; chmod 0600 "$OUT"
echo "wrote $OUT"
