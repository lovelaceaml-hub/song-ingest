#!/bin/bash
# run-ingest.sh — launchd entry point for the Signal->Firestore song ingest.
#
# launchd runs this with no user PATH/environment, so every path below is
# absolute (no ~, no reliance on shell rc files, no PATH lookups).

export JAVA_HOME="/Users/anthony/tools/jdk/Contents/Home"
export PATH="/Users/anthony/tools/jdk/Contents/Home/bin:/usr/bin:/bin"

NODE_BIN="/Users/anthony/.nvm/versions/node/v24.15.0/bin/node"
INGEST_DIR="/Users/anthony/tools/song-ingest"

cd "$INGEST_DIR" || exit 1

"$NODE_BIN" "$INGEST_DIR/ingest.js"
CODE=$?

# One-line JSON status for ~/Automation/dashboard (append-only heartbeat file).
TS="$(date '+%Y-%m-%d %H:%M:%S')"
if [ "$CODE" -eq 0 ]; then OK=true; else OK=false; fi
printf '{"job":"song-ingest","ts":"%s","ok":%s,"detail":"exit %s"}\n' \
  "$TS" "$OK" "$CODE" >> /Users/anthony/Automation/heartbeats.jsonl

exit $CODE
