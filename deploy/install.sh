#!/bin/bash
# install.sh - install or update the Signal hub's systemd units and configs
# on the VM. Idempotent; run as root after every code update:
#   sudo /opt/signal-hub/song-ingest/deploy/install.sh
# (provision.sh deploy runs it for you.) Never prints a secret.
#
# What it does: users and directories; the two overlay configs (always taken
# from the repos, so edit them there); /etc/signal-hub/signal-hub.env (created
# once, then only missing keys are added); empty 0600 placeholders for every
# secret so units start before secrets exist; journald limits; the systemd
# units; npm ci for the hub; one worship-lib sync. The mode is left alone
# (first install: "off"); change it with deploy/bin/set-mode.sh.

set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run with sudo" >&2; exit 2; }
SI=/opt/signal-hub/song-ingest
CA=/opt/signal-hub/church-announcements
DATA=/var/lib/signal-hub
ETC=/etc/signal-hub
say() { echo "== $*"; }

[ -f "$SI/config.json" ] || { echo "missing $SI (run provision.sh deploy)" >&2; exit 1; }
[ -f "$CA/config.json" ] || { echo "missing $CA (run provision.sh deploy)" >&2; exit 1; }

say "user and directories"
id signalhub >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin --user-group signalhub
install -d -o root -g root -m 0755 "$ETC"
install -d -o root -g root -m 0700 "$ETC/secrets"
install -d -o signalhub -g signalhub -m 0750 "$DATA"
install -d -o signalhub -g signalhub -m 0700 "$DATA/signal-cli"
for d in journal song-ingest church-announcements church-announcements/inbox church-announcements/rules \
         mirror-queue ocr worship-lib; do
  install -d -o signalhub -g signalhub -m 0750 "$DATA/$d"
done
if [ ! -s "$DATA/church-announcements/rules/forward-rules.json" ]; then
  install -o signalhub -g signalhub -m 0640 "$CA/rules/forward-rules.json" "$DATA/church-announcements/rules/forward-rules.json"
  say "seeded forward-rules.json from the repo (cutover copies the Mac's live copy over it)"
fi

say "configs"
install -o root -g root -m 0644 "$SI/deploy/config/song-ingest.overlay.json" "$ETC/song-ingest.overlay.json"
install -o root -g root -m 0644 "$CA/deploy/vm-overlay.json" "$ETC/church-announcements.overlay.json"

ACCOUNT="$(node -p "require('$SI/config.json').signalAccount || ''")"
BUCKET="$(curl -fsS -m 3 -H 'Metadata-Flavor: Google' \
  http://metadata.google.internal/computeMetadata/v1/instance/attributes/backup-bucket 2>/dev/null || true)"
JH="$(dirname "$(dirname "$(readlink -f "$(command -v java)")")" 2>/dev/null || true)"
ENVF="$ETC/signal-hub.env"
touch "$ENVF"; chmod 0644 "$ENVF"
addkey() { grep -q "^$1=" "$ENVF" || echo "$1=$2" >> "$ENVF"; }
addkey SIGNAL_ACCOUNT "$ACCOUNT"
addkey JAVA_HOME "$JH"
addkey BACKUP_BUCKET "$BUCKET"
addkey OPS_BEAT_URL "https://cvuwdlmlukepwfffpgdu.supabase.co/functions/v1/beat"
addkey SIGNAL_HUB_SUPABASE_HOST "aws-0-us-west-1.pooler.supabase.com"
addkey TZ "America/Los_Angeles"

say "secret placeholders (empty until put-secret.sh fills them)"
for s in lvzion_token worship_song_token groupme_token supabase_vm_password ntfy_url ops_token hc_signal_hub hc_song_ingest hc_summary deploy_worship_duty_app; do
  [ -e "$ETC/secrets/$s" ] || install -o root -g root -m 0600 /dev/null "$ETC/secrets/$s"
done
[ -e "$ETC/supabase-ca.crt" ] || echo "   NOTE: $ETC/supabase-ca.crt is missing (ANTHONY-STEPS: download it from Supabase)"

say "journald limits"
install -d /etc/systemd/journald.conf.d
install -m 0644 "$SI/deploy/journald-signal-hub.conf" /etc/systemd/journald.conf.d/signal-hub.conf
systemctl restart systemd-journald

say "hub dependencies"
(cd "$SI/hub" && npm ci --omit=dev --no-audit --no-fund --loglevel=error)

say "systemd units"
install -m 0644 "$SI"/deploy/systemd/*.service "$SI"/deploy/systemd/*.timer "$SI"/deploy/systemd/*.path /etc/systemd/system/
systemctl daemon-reload
VERIFY="$(systemd-analyze verify "$SI"/deploy/systemd/*.service "$SI"/deploy/systemd/*.timer "$SI"/deploy/systemd/*.path 2>&1 || true)"
if [ -n "$VERIFY" ]; then echo "$VERIFY"; else echo "   systemd-analyze verify: clean"; fi

[ -e "$ETC/modes.env" ] || "$SI/deploy/bin/set-mode.sh" off

if [ -s "$ETC/secrets/deploy_worship_duty_app" ]; then
  say "worship-lib sync"
  systemctl start worship-lib-sync.service || echo "   worship-lib sync failed: journalctl -u worship-lib-sync"
fi

# Restart what is already running so it picks up new code.
if systemctl is-active --quiet signal-hub; then systemctl restart signal-hub && echo "   restarted signal-hub"; fi
say "done. Mode: $(sed -n 's/^SIGNAL_HUB_MODE=//p' "$ETC/modes.env")"
