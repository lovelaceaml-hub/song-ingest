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

# LV Zion dual-write token (Section 9). It lives in the login Keychain, never in
# config.json — that file is committed to GitHub. A failure here is deliberately
# NOT fatal: ingest.js logs "lv-zion dual-write OFF: …" and the Signal read, the
# Firestore write and the church-announcements tee all carry on exactly as
# before. A second write target that can take down the first one would be worse
# than no second write target.
LV_ZION_SONG_INGEST_TOKEN="$(/usr/bin/security find-generic-password \
  -s lv-zion-song-ingest -w 2>/dev/null)" || true
export LV_ZION_SONG_INGEST_TOKEN

# Song-data token: how the ingest reads and writes setlists and songStats
# (worship-duty-app's songIngest function). Also in the login Keychain. Without
# it ingest.js falls back to the Firestore REST API, which the database refuses,
# and the log says so.
WORSHIP_SONG_INGEST_TOKEN="$(/usr/bin/security find-generic-password \
  -s worship-duty-song-ingest -w 2>/dev/null)" || true
export WORSHIP_SONG_INGEST_TOKEN

"$NODE_BIN" "$INGEST_DIR/ingest.js"
CODE=$?

# One-line JSON status for ~/Automation/dashboard (append-only heartbeat file).
TS="$(date '+%Y-%m-%d %H:%M:%S')"
if [ "$CODE" -eq 0 ]; then OK=true; else OK=false; fi
printf '{"job":"song-ingest","ts":"%s","ok":%s,"detail":"exit %s"}\n' \
  "$TS" "$OK" "$CODE" >> "${HEARTBEATS_FILE:-/Users/anthony/Automation/heartbeats.jsonl}"

exit $CODE
