#!/bin/bash
# db-password.sh - make the password for the Supabase login role signal_hub_vm.
# Generates a random password, stores it as /etc/signal-hub/secrets/
# supabase_vm_password (root 0600), and shows the ONE SQL line to paste into
# the Supabase SQL editor (that is the only place it is ever shown). Run with
# sudo. Running it again makes a new password (paste the new line too).
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run with sudo" >&2; exit 2; }
umask 077
PW="$(openssl rand -base64 36 | tr -d '/+=\n' | cut -c1-40)"
printf '%s\n' "$PW" > /etc/signal-hub/secrets/supabase_vm_password
chmod 0600 /etc/signal-hub/secrets/supabase_vm_password
echo
echo "Copy this ONE line into the Supabase SQL editor (project lv-preaching) and press Run:"
echo
echo "  alter role signal_hub_vm with password '$PW';"
echo
echo "Then clear this screen (type: clear) and run: sudo systemctl restart signal-hub"
unset PW
