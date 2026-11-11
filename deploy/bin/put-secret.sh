#!/bin/bash
# put-secret.sh NAME - store one secret on the VM without it touching the
# screen, shell history, Git or a log. Prompts with hidden input and writes
# /etc/signal-hub/secrets/NAME (root:root 0600). systemd hands it to the one
# service that needs it (LoadCredential=). Run with sudo.
#
# Names: lvzion_token worship_song_token groupme_token supabase_vm_password ntfy_url ops_token
#        hc_signal_hub hc_song_ingest hc_summary
set -euo pipefail
NAME="${1:-}"
case "$NAME" in
  lvzion_token|worship_song_token|groupme_token|supabase_vm_password|ntfy_url|ops_token|hc_signal_hub|hc_song_ingest|hc_summary) ;;
  *) echo "usage: sudo put-secret.sh lvzion_token|worship_song_token|groupme_token|supabase_vm_password|ntfy_url|ops_token|hc_signal_hub|hc_song_ingest|hc_summary" >&2; exit 2;;
esac
[ "$(id -u)" -eq 0 ] || { echo "run with sudo" >&2; exit 2; }
read -r -s -p "Paste the value for $NAME, then press Enter (nothing will show): " VALUE
echo
[ -n "$VALUE" ] || { echo "empty, nothing saved"; exit 1; }
umask 077
printf '%s\n' "$VALUE" > "/etc/signal-hub/secrets/.$NAME.new"
mv -f "/etc/signal-hub/secrets/.$NAME.new" "/etc/signal-hub/secrets/$NAME"
chown root:root "/etc/signal-hub/secrets/$NAME"; chmod 0600 "/etc/signal-hub/secrets/$NAME"
unset VALUE
echo "saved $NAME ($(wc -c < "/etc/signal-hub/secrets/$NAME") bytes). Restart the service that uses it, or wait for its next run."
