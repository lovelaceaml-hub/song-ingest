#!/bin/bash
# beat.sh JOB STATUS [DETAIL] [DURATION_S]
#
# One ops heartbeat to the Supabase Edge Function "beat" (monitoring contract
# v1: {v, job, host, status, ts, run_id?, duration_s?, detail?}), host "vm".
#   STATUS: start | ok | warn | fail
#   URL:    OPS_BEAT_URL (env, else /etc/signal-hub/signal-hub.env)
#   Token:  OPS_TOKEN_CLOUD (env), else the systemd credential ops_token,
#           else /etc/signal-hub/secrets/ops_token (root only).
# With no URL or no token it logs one line and exits 0, so nothing breaks
# before the monitoring secrets exist. The token is passed to curl on stdin,
# never in argv, and is never printed. Always exits 0.

set -u
JOB="${1:-}"; STATUS="${2:-}"; DETAIL="${3:-}"; DUR="${4:-}"
if [ -z "$JOB" ] || [ -z "$STATUS" ]; then echo "usage: beat.sh JOB STATUS [DETAIL] [DURATION_S]" >&2; exit 0; fi
case "$STATUS" in start|ok|warn|fail) ;; *) echo "beat: bad status $STATUS" >&2; exit 0;; esac

if [ -z "${OPS_BEAT_URL:-}" ] && [ -r /etc/signal-hub/signal-hub.env ]; then
  OPS_BEAT_URL="$(sed -n 's/^OPS_BEAT_URL=//p' /etc/signal-hub/signal-hub.env | tail -1 | tr -d '"'"'"' ')"
fi
TOKEN="${OPS_TOKEN_CLOUD:-}"
if [ -z "$TOKEN" ] && [ -n "${CREDENTIALS_DIRECTORY:-}" ] && [ -s "${CREDENTIALS_DIRECTORY}/ops_token" ]; then
  TOKEN="$(tr -d '\r\n' < "${CREDENTIALS_DIRECTORY}/ops_token")"
fi
if [ -z "$TOKEN" ] && [ -r /etc/signal-hub/secrets/ops_token ]; then
  TOKEN="$(tr -d '\r\n' < /etc/signal-hub/secrets/ops_token)"
fi
if [ -z "${OPS_BEAT_URL:-}" ] || [ -z "$TOKEN" ]; then
  echo "beat skipped (OPS_BEAT_URL or OPS_TOKEN_CLOUD not set yet): $JOB $STATUS"
  exit 0
fi

BODY="$(jq -cn --arg job "$JOB" --arg status "$STATUS" --arg ts "$(date --iso-8601=seconds)" \
  --arg detail "${DETAIL:0:140}" --arg dur "$DUR" --arg run "${INVOCATION_ID:-}" \
  '{v:1, job:$job, host:"vm", status:$status, ts:$ts}
   + (if $detail != "" then {detail:$detail} else {} end)
   + (if ($dur|test("^[0-9]+$")) then {duration_s:($dur|tonumber)} else {} end)
   + (if $run != "" then {run_id:$run} else {} end)')"
q() { printf '"%s"' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g')"; }
if printf 'url = %s\nheader = %s\nheader = "Content-Type: application/json"\ndata = %s\n' \
     "$(q "$OPS_BEAT_URL")" "$(q "X-Ops-Token: $TOKEN")" "$(q "$BODY")" \
   | curl -fsS -m 10 -o /dev/null -K - ; then
  echo "beat sent: $JOB $STATUS"
else
  echo "beat FAILED to send: $JOB $STATUS (not fatal)"
fi
exit 0
