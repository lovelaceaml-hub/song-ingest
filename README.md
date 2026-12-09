# song-ingest — operations guide

Reads the "LV Worship Volunteers" Signal group on this Mac and
automatically applies posted songs to the song planner's Firestore data
(`setlists`/`songStats`), using the app's own pure
`applySung`/`serviceIdFor` helpers. Runs unattended every 4 hours via
launchd.

The song planner now lives inside **worship-duty-app** (the old
stand-alone `new-song-app` was merged into it — presiders reach it from
My Duties). The helpers this daemon `require()`s therefore come from the
worship-duty-app checkout: `song-lib.js` (helpers) and `song-seed.js`
(song catalog), pointed at by `appJsPath`/`seedJsPath` in `config.json`.

Since **August 7, 2026** it writes each service to **LV Zion** as well —
see "The LV Zion dual-write" below. Firestore stays canonical; the
Firestore write is removed in a later step of the LV Zion launch plan.

For the full pipeline design (parsing rules, service attribution, audit
tags, idempotency), see `worship-duty-app/docs/HANDOFF.md` — this
document is the day-to-day operations runbook: setup, health checks, and
troubleshooting.

> **Migrating from the stand-alone new-song-app?** Update `appJsPath` to
> `<worship-duty-app checkout>/song-lib.js` and `seedJsPath` to
> `<worship-duty-app checkout>/song-seed.js` in `config.json`, then run
> `node ingest.js --dry-run` once to confirm the intended writes are
> unchanged before letting launchd resume.

## File map

```
jdk/                     Temurin JDK 25 (unpacked tarball, no admin needed) —
                          signal-cli has no native macOS binary, so it runs
                          on this JVM.
signal-cli/              signal-cli 0.14.5.
song-ingest/
  ingest.js              The daemon. Reads config.json/state.json, drains
                          signal-cli, filters to the target group, OCRs
                          image attachments, parses + attributes songs,
                          applies via song-lib.js's helpers and writes through
                          worship-duty-app's songIngest endpoint.
  parse.js               Song number/title extraction + confidence scoring.
  firestore.js           Song data endpoint client and legacy Firestore codec.
  lib/                   Shared envelope routing, durable file I/O, host config,
                          notifications and OCR backends.
  hub/                   VM Signal reader, journal router and Supabase queues.
  lvzion.js              The LV Zion dual-write: HTTP client, retry outbox,
                          parity report. Nothing in it may throw into the
                          Signal pipeline — see below.
  worship-lib-cache/      Last-good copy of song-lib.js and song-seed.js. Each
                          run checks the live worship-duty-app files and
                          refreshes this copy; if the live files are missing
                          or broken, the run uses this copy and logs
                          `WARNING worship-lib`.
  lvzion-outbox/          Services LV Zion could not take yet, replayed at
                          the start of the next run. `rejected/` holds ones
                          it refused outright; nothing is ever deleted.
  ocr.py                 Apple Vision OCR subprocess used by lib/ocr.js.
  run-ingest.sh           launchd entry point — sets JAVA_HOME/PATH
                          explicitly and execs Node with absolute paths.
  setup/link-now.sh       One-time (re-runnable) interactive Signal device
                          link: shows a QR code to scan from the phone.
  setup/discover-group.sh Lists all Signal groups visible to the linked
                          account and prints the target group's id.
  venv/                   Python virtualenv: pyobjc-framework-Vision, qrcode.
  config.json             All daemon settings — see below.
  state.json              Idempotency ledger: { processedIds, lastReceiveAt }.
  spool/                  Raw matched envelopes, saved as a batch before OCR
                          or remote writes begin (crash recovery).
                          Complete envelopes from a partial Signal receive
                          still go through the spool and configured tees.
  attachments/            Scratch copies of group images during OCR, deleted
                          right after.
  ingest.log              This script's own append-only audit log (rotated
                          at config.logMaxBytes, default 1MB).
```

The launchd job itself is defined in
`~/Library/LaunchAgents/com.anthony.song-ingest.plist`
(label `com.anthony.song-ingest`, `StartInterval` 14400 seconds, `RunAtLoad`
true, stdout/stderr both going to `~/Library/Logs/song-ingest.log`).

## One-time setup checklist

Run these in order. All of them are safe to re-run if something goes
wrong partway through.

1. **Link this Mac to the Signal account.**
   ```
   ~/tools/song-ingest/setup/link-now.sh
   ```
   This starts `signal-cli link`, generates a QR code, and opens it in
   your browser. Scan it from the phone: Signal app -> Settings -> Linked
   Devices -> Link New Device. The script blocks until the phone confirms
   (or the link fails/times out) and prints the linked account (phone
   number) on success. Re-run it any time the QR expires before you scan
   it.

2. **Find the target group's id.**
   ```
   ~/tools/song-ingest/setup/discover-group.sh
   ```
   Lists every Signal group visible to the linked account and highlights
   "LV Worship Volunteers" with its base64 group id, if found. If the
   account isn't in that group yet, add it first, then re-run.

3. **Fill in config.json.** Open `~/tools/song-ingest/config.json` and set:
   - `"groupId"` — the base64 id printed by `discover-group.sh`.
   - `"signalAccount"` — the phone number printed by `link-now.sh`.

   Both fields start out as empty strings. Until they're filled in, every
   run of `ingest.js` logs "not configured" and exits immediately without
   doing anything — this is expected and safe, not an error.

4. **Load the launchd job.**
   ```
   launchctl load ~/Library/LaunchAgents/com.anthony.song-ingest.plist
   ```
   From this point on, the daemon runs automatically every 4 hours and
   at every login/boot (via `RunAtLoad`), with no further action needed.

## How it reaches the song data (since 2026-11-11)

`setlists` and `songStats` are closed to anyone not signed in to the app, so
the ingest no longer uses the open Firestore REST API. It reads and writes
them through worship-duty-app's `songIngest` function (`songData.url` in
`config.json`) with a bearer token:

- Mac: Keychain item `worship-duty-song-ingest`, read by `run-ingest.sh`.
- VM: the secret `worship_song_token` (`sudo put-secret.sh worship_song_token`),
  handed to `song-ingest.service`. The same value as the Mac's.
- The server's copy is the Secret Manager secret `SONG_INGEST_TOKEN` in
  `lv-zion-duties`.

Every run logs `song data: endpoint (...)`. If it logs `song data: direct
Firestore`, the token was not found and the writes are refused.

## How to check it's working

- **Is the job loaded?**
  ```
  launchctl list | grep com.anthony.song-ingest
  ```
  A line with a PID (or `-` if it's between runs) and exit status 0 means
  it's registered and running on schedule.

- **What happened on the last run(s)?**
  ```
  tail -n 50 ~/Library/Logs/song-ingest.log
  tail -n 50 ~/tools/song-ingest/ingest.log
  ```
  `~/Library/Logs/song-ingest.log` is the raw launchd stdout/stderr —
  check this first if the job seems to not be running at all, or for
  Node crashes / JAVA_HOME problems. `~/tools/song-ingest/ingest.log` is
  the daemon's own structured audit trail — one line per run, per
  processed message, and per skip (with a reason), rotated at 1MB with one
  previous file kept as `ingest.log.1`.

- **End-to-end test.** Post a message in "LV Worship Volunteers" (e.g.
  `#14`) and check the song planner (worship-duty-app → My Duties →
  Plan songs) a few minutes later — the song should appear with a small
  "from Signal" tag on the relevant setlist.

## The LV Zion dual-write

After each successful Firestore write, the same service is posted to
`https://lvzion.vercel.app/api/internal/song-ingest`. Configuration lives
in the `lvZion` block of `config.json`; the bearer token does **not** —
that file is committed to GitHub. The token is read from the login
Keychain item `lv-zion-song-ingest`, which `run-ingest.sh` exports as
`LV_ZION_SONG_INGEST_TOKEN` before starting Node.

### Tees (copies for other programs)

`config.json` → `tees` copies matching envelopes, before the worship-group
filter, into other programs' inbox folders:

- `church-announcements` (`~/tools/church-announcements/inbox`): the
  "Official Notice" group, Anthony's one-member "Church Organizer" and
  "Church Forwarding" chats, and Note to Self.
- `my-memo` (`~/Projects/my-memo-automation/companion/data/inbox`): his
  one-member "My Memo" chat, and Note to Self.

Each new chat reaches only its own program (`test/tee.test.js`). Removing a
chat's id from `groupIds` stops copying it; both programs then fall back to
Note to Self. Tee writes never throw into the song pipeline.

**Nothing in this path may reach the Signal pipeline.** This daemon is
the sole reader of the worship Signal group and it carries the tee that
feeds `~/tools/church-announcements`, so a second write target that could
break the first one would be worse than no second write target. Every
function in `lvzion.js` returns a result object instead of throwing, has
a 10-second timeout, and the outbox drain — which runs *before*
`signal-cli receive` — is bounded to 25 files, a 60-second budget, and an
immediate stop at the first transient failure.

- **LV Zion unreachable, 5xx, `503`, or `429`** → the payload goes to
  `lvzion-outbox/` and the next run replays it. Replaying is safe: a song
  that already has a history entry for that service is skipped, in the
  app's own `applySung` and again in the database's primary key.
- **LV Zion refuses (`4xx` other than 408/429 — a malformed payload, a
  wrong or rotated token)** → the payload moves to
  `lvzion-outbox/rejected/`. It is never deleted; it needs a person.
  Damaged queue files also go there with their original bytes for recovery.
- **No token, or `"enabled": false` in `config.json`** → the log reads
  `lv-zion dual-write OFF: <reason>` and everything else runs exactly as
  it did before August 7, 2026.

Every successful post logs one parity line:

```
lv-zion OK setlist=2026-08-08_morning created history+=4 parity=songs:match history:match counters:match
```

`songs:` and `history:` must match. `counters: N behind` is expected
until LV Zion's one-time import of the Firestore song history has run —
its tables started empty — and resolves itself when that lands.
`counters:MISMATCH … ahead in lv-zion` is a real failure.

To check the whole system rather than one message:

```
curl -s https://lvzion.vercel.app/api/internal/song-ingest \
  -H "Authorization: Bearer $(security find-generic-password -s lv-zion-song-ingest -w)"
```

Tests (no network, nothing touches production — the dual-write is
switched off in `tee.test.js`'s config and pointed at an unreachable host
in `lvzion.test.js`):

```
cd ~/tools/song-ingest && for t in test/*.test.js; do node "$t"; done
cd hub && npm ci && npm test
```

The tests use a fixture config (`test/helpers.js`) and a small fixture
catalog (`test/fixtures/worship-lib/`), never the real `config.json` or a
`/Users/anthony` path, so they also run in the GitHub Actions Linux job.

## RELINK_NEEDED — what it means and how to fix it

If signal-cli's linked-device session is revoked or expires (for example,
if it's unlinked from the phone), `ingest.js` detects the auth failure,
writes a sentinel file at `~/tools/song-ingest/RELINK_NEEDED`,
sends an alert (a macOS notification on the Mac, ntfy on the VM) ("Signal link expired - relink needed"), logs
it, and exits cleanly rather than crash-looping.

To fix it:
1. Run `~/tools/song-ingest/setup/link-now.sh` again and scan the new QR
   code.
2. Delete the sentinel file once re-linking succeeds:
   `rm ~/tools/song-ingest/RELINK_NEEDED`
   (it is not auto-deleted).

## How to pause it

```
launchctl unload ~/Library/LaunchAgents/com.anthony.song-ingest.plist
```

This stops scheduled runs immediately; no message backlog is lost — Signal
still holds undelivered messages server-side, and the receive step will
catch up on the next run after you `launchctl load` it again.

## Privacy notes

- The daemon only ever processes messages from the single configured
  group (`config.groupId`). Everything else — direct messages, other
  groups — is dropped the moment it's seen, before anything is spooled or
  logged.
- Only image attachments from the target group are copied (to
  `attachments/`) for OCR, and each copy is deleted immediately after
  processing.
- signal-cli maintains its own local account data and attachment cache
  under `~/.local/share/signal-cli`, covering *all* chats the linked
  account can see — not just the target group. This ingest system never
  reads from or writes to that cache except to fetch a target-group
  message's own attachment. That directory is signal-cli's normal
  operating cache; it may grow over time and can be cleared periodically
  by the user without affecting ingest correctness (signal-cli will
  re-fetch what it needs).
- The LV Zion payload carries the setlist id, the song numbers and the
  Signal sender's display name — nothing else, and no message text. The
  same three things are already in the Firestore write. When LV Zion
  cannot take a payload it is held in `lvzion-outbox/`, which is
  gitignored for that reason.
- The ingest token is never written to `config.json`, never logged, and
  is stripped from any error text by `scrub()` in `lvzion.js` before it
  can reach `ingest.log`.

## Troubleshooting

- **`FIRESTORE 403` in the logs, after `song data: direct Firestore`.**
  The run did not find the song ingest token, so it fell back to the open
  Firestore API, which the database has refused since 2026-11-11. Check
  the token as described in "How it reaches the song data" above (Mac
  Keychain item `worship-duty-song-ingest`, VM secret
  `worship_song_token`), then re-run.

- **Nothing happens, ever — "not configured" in the log on every run.**
  `config.json`'s `groupId` or `signalAccount` is still an empty string.
  Finish the one-time setup checklist above.

- **Want to test changes without touching real data?**
  ```
  cd ~/tools/song-ingest && node ingest.js --dry-run
  ```
  This replays any left-over spool files (and, on the VM, the journal)
  through filter, OCR, parse and attribute, and prints the Firestore writes
  it *would* make instead of PATCHing anything. It does not update
  `state.json`, does not delete spool files, and does **not** call
  `signal-cli receive` (signal-cli would hand the batch over only once, so
  a dry-run receive would lose it for the next real run and for the tees).

- **Job doesn't seem to run on schedule.** Confirm it's loaded with
  `launchctl list | grep com.anthony.song-ingest`; if missing, re-run the
  `launchctl load` command from setup step 4.

## Running on the cloud VM (Signal hub)

The same code also runs on a free Google Cloud e2-micro as part of the
Signal hub (plan: `phase2/P2-A-signal.md`; operator guide:
[`deploy/RUNBOOK.md`](deploy/RUNBOOK.md)). The Mac path above is unchanged.
On the VM:

- `hub/` is the single Signal reader: signal-cli runs as a daemon on a UNIX
  socket and `hub/hub.js` journals each envelope before routing it (worship
  posts to `journal/songs/`, the organizer's chats to its inbox, My Memo to
  the Supabase `signal_hub` queue, SQL in `hub/supabase/`).
- `ingest.js` reads `journal/songs/` instead of spawning `signal-cli receive`
  (`signalSource: "journal"`), keeps its files in `SONG_INGEST_DATA_DIR`, and
  layers `deploy/config/song-ingest.overlay.json` over `config.json`
  (`SONG_INGEST_CONFIG_OVERLAY`).
- OCR goes through `lib/ocr.js`: Google Cloud Vision (capped at 900 images a
  month) with tesseract as fallback. Bare numbers from tesseract text are
  never accepted as songs (a misread digit would be a different real song).
  Every OCR call logs `OCR ok engine=... chars=...` or `OCR fail ...`.
- Alerts use `lib/notify.js`: osascript on the Mac, ntfy on Linux.
- `deploy/` holds the systemd units, `install.sh`, `provision.sh`, the Cloud
  Shell script that creates the VM, backups, heartbeats, the worship-lib sync
  and the shadow-night comparison (`deploy/shadow-diff.js`).
