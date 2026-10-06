#!/bin/bash
# standby-drain.sh - AFTER CUTOVER ONLY. Once a day, empties the Mac's own
# Signal device queue ("LV Song Bot") and throws the messages away.
#
# Why: the cloud VM is now the reader. The Mac device stays linked for 30 days
# as a cold standby for rollback. Draining it daily (1) keeps it "active" so
# Signal does not unlink it after 45 idle days, and (2) means a rollback only
# replays about one day of messages instead of weeks (both programs dedupe by
# sender plus timestamp anyway).
#
# NEVER load this while com.anthony.song-ingest is loaded on the Mac: it would
# take messages away from the live Mac pipeline. X5-MAC-STEPS.md loads it only
# after the cutover unloads the Mac jobs, and unloads it first on rollback.

export JAVA_HOME="/Users/anthony/tools/jdk/Contents/Home"
export PATH="/Users/anthony/tools/jdk/Contents/Home/bin:/usr/bin:/bin"
SIGNAL_CLI="/Users/anthony/tools/signal-cli/bin/signal-cli"
ACCOUNT="$(/usr/bin/plutil -extract signalAccount raw -o - /Users/anthony/tools/song-ingest/config.json 2>/dev/null)"

if /bin/launchctl list | /usr/bin/grep -q 'com.anthony.song-ingest$'; then
  echo "$(date) refusing to drain: com.anthony.song-ingest is still loaded"
  exit 1
fi
[ -n "$ACCOUNT" ] || { echo "$(date) no signalAccount in config.json"; exit 1; }

"$SIGNAL_CLI" -a "$ACCOUNT" receive --timeout 60 --ignore-attachments > /dev/null 2>/tmp/signal-standby-drain.err
CODE=$?
echo "$(date) standby drain exit $CODE"
printf '{"job":"signal-standby-drain","ts":"%s","ok":%s,"detail":"exit %s"}\n' \
  "$(date '+%Y-%m-%d %H:%M:%S')" "$([ $CODE -eq 0 ] && echo true || echo false)" "$CODE" \
  >> /Users/anthony/Automation/heartbeats.jsonl
exit $CODE
