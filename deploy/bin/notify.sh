#!/bin/bash
# notify.sh TITLE MESSAGE - an urgent ntfy push through lib/notify.js (the
# topic URL comes from the ntfy_url credential and never appears in argv).
exec /usr/bin/node -e 'require("/opt/signal-hub/song-ingest/lib/notify.js").notify(process.argv[1], process.argv[2])' "${1:-Signal hub}" "${2:-}"
