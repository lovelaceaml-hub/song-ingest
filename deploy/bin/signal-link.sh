#!/bin/bash
# signal-link.sh - link this VM as a new Signal device ("LV Signal Hub (cloud)").
#
# Run inside tmux on the VM (deploy/RUNBOOK.md, "Link the device"):
#   sudo /opt/signal-hub/song-ingest/deploy/bin/signal-link.sh
# Shows a QR code in the terminal; scan it on the phone: Signal, Settings,
# Linked devices, Link new device. Then starts signal-cli and signal-hub.
# The QR is a one-time link offer; it is shown, never saved to a file.

set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run with sudo" >&2; exit 2; }
DATA=/var/lib/signal-hub
NAME="${DEVICE_NAME:-LV Signal Hub (cloud)}"
SIGNAL_CLI=/opt/signal-hub/signal-cli/bin/signal-cli
# shellcheck disable=SC1091
. /etc/signal-hub/signal-hub.env

if [ -s "$DATA/signal-cli/data/accounts.json" ] && [ ! -e "$DATA/RELINK_NEEDED" ] && [ "${FORCE:-0}" != 1 ]; then
  echo "This VM already holds a linked Signal device. To link again (after an unlink), run with FORCE=1."
  exit 1
fi

systemctl stop signal-hub.service signal-cli.service 2>/dev/null || true
if [ "${FORCE:-0}" = 1 ] || [ -e "$DATA/RELINK_NEEDED" ]; then
  echo "Removing the old device data (it can no longer read anything) before re-linking."
  rm -rf "$DATA/signal-cli/data"
fi
install -d -o signalhub -g signalhub -m 0700 "$DATA/signal-cli"

echo "Waiting for signal-cli to produce a link code (about 10 seconds)..."
sudo -u signalhub env JAVA_OPTS=-Xmx256m JAVA_HOME="${JAVA_HOME:-}" \
  "$SIGNAL_CLI" --config "$DATA/signal-cli" link -n "$NAME" 2>&1 | while IFS= read -r line; do
  case "$line" in
    sgnl://*|tsdevice:*)
      echo
      echo "Scan this with the phone: Signal > Settings > Linked devices > Link new device"
      printf '%s' "$line" | qrencode -t ANSIUTF8 -m 2
      echo "(Waiting for the phone. If it times out, run this script again for a fresh code.)" ;;
    *) echo "$line" ;;
  esac
done

if [ ! -s "$DATA/signal-cli/data/accounts.json" ]; then
  echo "Link did not complete. Run this script again for a fresh code."
  exit 1
fi
rm -f "$DATA/RELINK_NEEDED"
echo "Linked. Starting signal-cli and signal-hub..."
systemctl enable --now signal-cli.service
sleep 20
systemctl enable --now signal-hub.service
echo "Done. Check the chats are visible:  sudo -u signalhub node /opt/signal-hub/song-ingest/deploy/bin/check-groups.js"
