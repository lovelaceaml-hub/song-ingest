#!/bin/bash
# worship-lib-sync.sh - daily (worship-lib-sync.timer).
#
# song-ingest require()s the song planner's own helpers and catalog
# (worship-duty-app song-lib.js and song-seed.js). Instead of vendoring a
# copy that would drift the next time the catalog is regenerated, this keeps
# a shallow, sparse clone of just those two files (read-only deploy key on
# worship-duty-app, systemd credential deploy_worship_duty_app), checks that
# they load and look sane, and only then swaps them into
# /var/lib/signal-hub/worship-lib/. A failed fetch or a bad file keeps the
# last good copy. A catalog change is logged with old and new song counts.

set -euo pipefail
DATA=/var/lib/signal-hub
SRC="$DATA/worship-lib-src"
DEST="$DATA/worship-lib"
BIN="$(cd "$(dirname "$0")" && pwd)/bin"
REPO="${WORSHIP_REPO:-git@github.com:lovelaceaml-hub/worship-duty-app.git}"
KEY="${CREDENTIALS_DIRECTORY:-/nonexistent}/deploy_worship_duty_app"
START=$(date +%s)

fail() { echo "worship-lib-sync FAILED: $1 (keeping the last good copy)"; "$BIN/beat.sh" worship-lib-sync fail "$1"; exit 1; }

[ -s "$KEY" ] || fail "no deploy key credential"
export GIT_SSH_COMMAND="ssh -i $KEY -o IdentitiesOnly=yes -o UserKnownHostsFile=/etc/signal-hub/github_known_hosts -o StrictHostKeyChecking=yes"

if [ ! -d "$SRC/.git" ]; then
  rm -rf "$SRC"
  git clone --quiet --depth 1 --filter=blob:none --sparse "$REPO" "$SRC" || fail "clone"
  git -C "$SRC" sparse-checkout set --no-cone /song-lib.js /song-seed.js || fail "sparse-checkout"
else
  git -C "$SRC" fetch --quiet --depth 1 origin || fail "fetch"
  git -C "$SRC" reset --quiet --hard FETCH_HEAD || fail "reset"
fi

COUNT=$(node -e '
  global.window = {};
  require(process.argv[1]);
  const lib = require(process.argv[2]);
  const songs = (global.window.SONG_SEED || {}).songs || [];
  if (typeof lib.applySung !== "function" || typeof lib.serviceIdFor !== "function") throw new Error("song-lib.js lacks applySung/serviceIdFor");
  if (songs.length < 100) throw new Error("catalog has only " + songs.length + " songs");
  if (lib.serviceIdFor("2026-01-03", "Morning") !== "2026-01-03_morning") throw new Error("serviceIdFor changed its output");
  console.log(songs.length);
' "$SRC/song-seed.js" "$SRC/song-lib.js" 2>&1) || fail "validation: $COUNT"

mkdir -p "$DEST"
OLD_SUM="$(sha256sum "$DEST/song-seed.js" 2>/dev/null | cut -c1-12 || true)"
NEW_SUM="$(sha256sum "$SRC/song-seed.js" | cut -c1-12)"
for f in song-lib.js song-seed.js; do
  cp "$SRC/$f" "$DEST/.$f.new"
  mv -f "$DEST/.$f.new" "$DEST/$f"
done
REV="$(git -C "$SRC" rev-parse --short HEAD)"
if [ "$OLD_SUM" != "$NEW_SUM" ]; then
  echo "worship-lib-sync: song-seed.js CHANGED ($OLD_SUM -> $NEW_SUM), now $COUNT songs at worship-duty-app $REV"
else
  echo "worship-lib-sync: unchanged ($COUNT songs, worship-duty-app $REV)"
fi
"$BIN/beat.sh" worship-lib-sync ok "$COUNT songs @ $REV" "$(( $(date +%s) - START ))"
