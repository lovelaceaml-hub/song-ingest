#!/bin/bash
# hc-ping.sh CHECK STATUS - ping one healthchecks.io check (the external
# dead-man's switch: a dead VM cannot report, healthchecks notices the silence).
#   CHECK:  credential name holding the full ping URL, e.g. hc_signal_hub,
#           hc_song_ingest, hc_summary (systemd LoadCredential, else
#           /etc/signal-hub/secrets/<CHECK>)
#   STATUS: ok | fail (fail pings <url>/fail). Silent no-op when unset. Exits 0.
set -u
CHECK="${1:-}"; STATUS="${2:-ok}"
URL=""
if [ -n "${CREDENTIALS_DIRECTORY:-}" ] && [ -s "${CREDENTIALS_DIRECTORY}/${CHECK}" ]; then
  URL="$(tr -d '\r\n' < "${CREDENTIALS_DIRECTORY}/${CHECK}")"
elif [ -r "/etc/signal-hub/secrets/${CHECK}" ]; then
  URL="$(tr -d '\r\n' < "/etc/signal-hub/secrets/${CHECK}")"
fi
[ -z "$URL" ] && exit 0
[ "$STATUS" = "fail" ] && URL="${URL%/}/fail"
printf 'url = "%s"\n' "$URL" | curl -fsS -m 10 --retry 2 -o /dev/null -K - || echo "healthchecks ping failed for $CHECK (not fatal)"
exit 0
