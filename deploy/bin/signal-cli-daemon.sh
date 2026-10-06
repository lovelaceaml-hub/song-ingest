#!/bin/bash
# signal-cli-daemon.sh - ExecStart of signal-cli.service.
#
# Runs signal-cli as a JSON-RPC daemon on a UNIX socket only (no TCP port),
# in manual receive mode: nothing is pulled from Signal until signal-hub has
# its journal ready and calls subscribeReceive. If signal-cli exits with an
# authorization error (the device was unlinked, or the phone was offline for
# 30+ days), writes RELINK_NEEDED and sends one ntfy push; the unit's
# ConditionPathExists=!.../RELINK_NEEDED then keeps it from crash-looping.

set -u
DATA=/var/lib/signal-hub
SOCK=/run/signal-hub/signal.sock
ERRLOG="$DATA/signal-cli-stderr.log"
SIGNAL_CLI="${SIGNAL_CLI_BIN:-/opt/signal-hub/signal-cli/bin/signal-cli}"
: "${SIGNAL_ACCOUNT:?SIGNAL_ACCOUNT is not set (see /etc/signal-hub/signal-hub.env)}"
export JAVA_OPTS="${JAVA_OPTS:--Xmx256m}"

rm -f "$SOCK"
"$SIGNAL_CLI" --config "$DATA/signal-cli" -a "$SIGNAL_ACCOUNT" \
  daemon --socket "$SOCK" --receive-mode=manual --ignore-stories \
  2> >(tee "$ERRLOG" >&2)
CODE=$?
sleep 1

if grep -qiE 'not registered|unregistered|AuthorizationFailed|Authorization failed|\b401\b|invalid session|not linked|deviceNotFound' "$ERRLOG" 2>/dev/null; then
  if [ ! -e "$DATA/RELINK_NEEDED" ]; then
    echo "$(date --iso-8601=seconds) signal-cli authorization failure (exit $CODE)" > "$DATA/RELINK_NEEDED"
    /opt/signal-hub/song-ingest/deploy/bin/notify.sh "Signal hub" "Signal link lost - relink needed (see RUNBOOK)" || true
  fi
  echo "signal-cli: authorization failure, RELINK_NEEDED written; see deploy/RUNBOOK.md" >&2
fi
exit $CODE
