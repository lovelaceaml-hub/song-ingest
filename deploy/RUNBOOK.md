# Signal hub runbook (cloud VM)

The Signal hub moves the one Signal reader off the Mac onto a free Google Cloud e2-micro. Plan: `phase2/P2-A-signal.md`. This file is the operator's guide: setup, the shadow nights, cutover, rollback, re-link, and day-to-day checks.

Who does what: steps marked **Anthony** need his phone, his Google or GitHub login, or a secret. Steps marked **lead** are done by the coordinating Claude session (Supabase MCP, read-only Mac access). Mac commands for the lead are in `X5-MAC-STEPS.md`.

## 1. What runs where

```
Phone + other members --> Signal servers --(own queue per linked device)--> VM "signal-hub"
VM (project lv-signal-hub, us-west1-b, e2-micro, no inbound ports except IAP SSH)
  signal-cli.service       daemon, UNIX socket /run/signal-hub/signal.sock, manual receive
  signal-hub.service       hub/hub.js: subscribeReceive -> journal -> routes
     worship group            -> journal/songs/        -> song-ingest.path -> Firestore + LV Zion
     Official Notice, Church Organizer, Church Forwarding, Note to Self
                              -> church-announcements/inbox/ -> church-announcements.path
     My Memo group, "memo ..." Notes to Self
                              -> Supabase signal_hub.inbox  -> Mac My Memo companion
     signal_hub.outbox        -> sent through the daemon (My Memo replies)
     mirror-queue/            -> Supabase signal_hub.mirror_jobs -> Mac signal-mirror (Notes, Calendar)
  timers: heartbeat 5 min, backup 02:30, worship-lib sync 04:10, attachment cleanup 03:50,
          Friday summary 22:00 (live), shadow digest 23:45 (shadow)
Mac (when awake): My Memo companion (lane X4), signal-mirror LaunchAgent (Notes and Calendar)
```

## 2. Files on the VM

| Path | What |
|---|---|
| `/opt/signal-hub/song-ingest`, `/opt/signal-hub/church-announcements` | code (read-only deploy keys), updated by `provision.sh deploy` |
| `/opt/signal-hub/signal-cli` | signal-cli, pinned version (link to `signal-cli-<version>`) |
| `/etc/signal-hub/signal-hub.env` | non-secret settings: `SIGNAL_ACCOUNT`, `JAVA_HOME`, `BACKUP_BUCKET`, `OPS_BEAT_URL`, `SIGNAL_HUB_SUPABASE_HOST` |
| `/etc/signal-hub/modes.env` | written by `set-mode.sh` only |
| `/etc/signal-hub/*.overlay.json` | config overlays, copied from the repos on every install (edit them in Git) |
| `/etc/signal-hub/secrets/` | root-only 0600 files, handed to one service each by systemd `LoadCredential=` |
| `/etc/signal-hub/supabase-ca.crt` | Supabase root certificate (public) |
| `/var/lib/signal-hub/signal-cli` | the linked device's keys and store (0700). Never backed up |
| `/var/lib/signal-hub/journal` | `incoming/`, `songs/`, `pending-supabase/`, `processed/<day>/` (7 days), `routed-<day>.log` |
| `/var/lib/signal-hub/song-ingest` | state, `ingest.log`, spool, LV Zion outbox, `shadow-record.jsonl` |
| `/var/lib/signal-hub/outbox-send-receipt.json` | pending Supabase acknowledgement for a confirmed Signal send |
| `/var/lib/signal-hub/church-announcements` | state, pending, forwarding, rules, posts, attachments, logs |
| `/var/lib/signal-hub/hub-status.json` | hub health snapshot (read by `heartbeat.sh`) |
| `RELINK_NEEDED` (in `/var/lib/signal-hub`) | present = the device lost its link; see section 8 |

Connect: `gcloud compute ssh signal-hub --zone=us-west1-b --tunnel-through-iap --project=lv-signal-hub` (from Cloud Shell).

## 3. Modes

`sudo /opt/signal-hub/song-ingest/deploy/bin/set-mode.sh off|shadow|live`

| Mode | Hub | song-ingest, organizer | Supabase | Sends |
|---|---|---|---|---|
| `off` | routes locally | stopped | nothing published | none |
| `shadow` | routes locally | `--dry-run` (no Firestore, LV Zion, Notes, Calendar, GroupMe) | inbox rows to consumer `my-memo-shadow`; nightly digest | none |
| `live` | routes | live | inbox `my-memo`, outbox polled, mirror jobs published | yes |

## 4. First-time setup (order)

The numbered `X5-ANTHONY-STEPS.md` is the authoritative list. In short:

1. **Anthony**: check the old VM's bill for "External IP Charge" (decides whether about $3.65 a month is acceptable; no free alternative exists).
2. **Anthony**: unlink "WM Preaching Poll" on the phone. **Lead** confirms, then **Anthony** runs `deploy/cloud-shell/delete-old-vm.sh --delete` in Cloud Shell.
3. **Anthony**: run `deploy/cloud-shell/create-signal-hub.sh` in Cloud Shell (project, billing link, $1 budget, network, service account, bucket, VM).
4. **Anthony** over IAP SSH: `sudo bash provision.sh base`, then `sudo bash provision.sh keys` (adds the three read-only deploy keys on GitHub, saves the backup key), then `sudo bash provision.sh deploy`.
5. **Lead**: apply `hub/supabase/001_signal_hub.sql` on lv-preaching (Supabase MCP `apply_migration`), then `get_advisors` (no new ERROR). **Anthony**: on the VM `sudo deploy/bin/db-password.sh` and paste the one line it shows into the Supabase SQL editor; put the Supabase CA certificate at `/etc/signal-hub/supabase-ca.crt`.
6. **Anthony**: secrets with `sudo deploy/bin/put-secret.sh <name>` (LV Zion token, GroupMe token, ntfy URL, ops token, healthchecks URLs).
7. **Anthony**: link the device (section 5).
8. `sudo deploy/bin/set-mode.sh shadow`.

Quick health check at any point: `systemctl --no-pager status signal-cli signal-hub`, `sudo jq . /var/lib/signal-hub/hub-status.json`, `sudo /opt/signal-hub/song-ingest/deploy/heartbeat.sh`.

## 5. Link the device (QR, once)

```
tmux new -s link
sudo /opt/signal-hub/song-ingest/deploy/bin/signal-link.sh
```
Scan the QR on the phone: Signal, Settings, Linked devices, Link new device. The script starts `signal-cli` and `signal-hub` when the phone confirms. Then:
```
sudo -u signalhub node /opt/signal-hub/song-ingest/deploy/bin/check-groups.js
```
Every configured chat must say `found` (group lists can take a few minutes to sync; re-run). If tmux disconnects: `tmux attach -t link`. Signal allows 5 linked devices; the old "WM Preaching Poll" must be unlinked first.

## 6. Shadow nights (3)

Both devices get every message. The Mac stays live; the VM runs `--dry-run`.

Before night 1: the Mac pulls the merged code so it records its Apple Vision text for comparison (`X5-MAC-STEPS.md`, "Shadow"). Without it, the OCR comparison is skipped and parse results are still compared.

Each morning (**lead**, about 10 minutes):

1. VM digest (Supabase MCP, project `cvuwdlmlukepwfffpgdu`):
   ```sql
   select envelope from signal_hub.inbox where consumer = 'shadow-digest' order by id desc limit 1;
   ```
   Save the JSON as `vm.json`.
2. Mac digest: stage `~/tools/song-ingest/ingest.log`, `ingest.log.1` and `shadow-record.jsonl` (if present) with `device_stage_files` (read-only), then in the cloud container:
   ```
   node deploy/shadow-diff.js mac-digest --ingest-log ingest.log.1,ingest.log --record shadow-record.jsonl --date YYYY-MM-DD > mac.json
   node deploy/shadow-diff.js compare mac.json vm.json
   ```
3. Pass criteria for each night: every route `ok` (My Memo may show extra Mac-only Notes to Self: expected), song parses identical, OCR numbers identical (any `DIFFER` on digits is a stop), VM memory under 80 %, nothing parked. Report the result to Anthony in one line.

Also look at `sudo journalctl -u signal-hub -u signal-cli --since yesterday | grep -iE 'error|closed|relink'` on the VM if anything is off.

## 7. Cutover (one weekday evening, not Friday, Saturday or Tuesday)

T-0 checks: 3 clean shadow nights; VM memory under 80 %; Cloud Vision matched Apple Vision on the images seen; Supabase migration applied and both role passwords set; My Memo queue mode tested with a test row (lane X4); `ls ~/tools/song-ingest/lvzion-outbox` on the Mac is empty.

1. **Mac** (`X5-MAC-STEPS.md`, "Cutover"): stop `com.anthony.song-ingest`, `com.anthony.church-announcements`, `com.anthony.church-announcements-summary`; let the last organizer run finish (inbox empty); pack the organizer state into `~/Desktop/church-state-for-vm.tgz`.
2. **Anthony**: in Cloud Shell, Upload that file, then `gcloud compute scp --zone=us-west1-b --tunnel-through-iap church-state-for-vm.tgz signal-hub:~` and on the VM:
   ```
   sudo systemctl stop church-announcements.path church-announcements.timer
   sudo /opt/signal-hub/song-ingest/deploy/bin/import-church-state.sh ~/church-state-for-vm.tgz
   ```
   song-ingest needs no state (message ids are sender plus timestamp; `applySung` dedupes per service).
3. **Anthony**: `sudo /opt/signal-hub/song-ingest/deploy/bin/set-mode.sh live`
4. **Mac** (`X5-MAC-STEPS.md`): My Memo companion to queue mode (lane X4's step), load `com.anthony.signal-mirror`, load `com.anthony.signal-standby-drain`.
5. Verify within the hour:
   - `list` in Church Organizer: the VM replies within seconds.
   - `status` in My Memo: a reply in under a minute.
   - `help` in Church Forwarding: a reply arrives.
   - next Official Notice post: thumbs up, a forwarding offer, and a note on the Mac after its next mirror run (`tail ~/tools/church-announcements/mirror/signal-mirror.log`).
   - next worship post: Firestore setlist updated and `lv-zion OK ... parity=songs:match` in `/var/lib/signal-hub/song-ingest/ingest.log`.
   - healthchecks.io: the three checks green; `signal-hub` beats arriving in the cloud monitor.
6. Watch for 30 days, then retire the Mac device (section 11).

## 8. Rollback to the Mac (about 10 minutes, any time in the 30 days)

1. VM: `sudo systemctl stop signal-hub signal-cli song-ingest.path song-ingest.timer church-announcements.path church-announcements.timer church-announcements-summary.timer`, then `sudo /opt/signal-hub/song-ingest/deploy/bin/set-mode.sh off`.
2. VM: `sudo /opt/signal-hub/song-ingest/deploy/bin/export-church-state.sh`; Cloud Shell: `gcloud compute scp --zone=us-west1-b --tunnel-through-iap signal-hub:~/church-state-from-vm-*.tgz .` and Download it to the Mac.
3. **Mac** (`X5-MAC-STEPS.md`, "Rollback"): unload signal-mirror and the standby drain; unpack the state into `~/tools/church-announcements`; My Memo companion back to `signalTransport: files` (lane X4); `launchctl bootstrap` the three Mac jobs.
4. The Mac device replays at most a day of messages (daily drain); both programs dedupe. If the Mac device was already unlinked (after day 30): `~/tools/song-ingest/setup/link-now.sh` and scan a QR.

Mirror jobs already queued in Supabase stay there and are performed once signal-mirror is loaded again; they never duplicate (dedupe key, plus the Mac's own state file).

## 9. RELINK_NEEDED (device lost its link)

Cause: the device was unlinked on the phone, or the phone was offline 30+ days. Symptoms: ntfy push "Signal link lost", heartbeat `fail`, `/var/lib/signal-hub/RELINK_NEEDED` exists, `signal-cli` stays stopped (by design). Fix: section 5 again (`signal-link.sh` removes the old device data and the sentinel itself). Messages sent while unlinked are not recoverable by this device.

## 10. Day to day

When Signal confirms an outbound send, the hub saves a local receipt until
Supabase records the delivery. A restart retries the database update without
sending the message again. A shutdown waits for any active send to finish.
If the process dies before it saves a receipt, delivery can be uncertain.
Recovery marks that interrupted row as an error for review.

| Task | Command (on the VM) |
|---|---|
| Health now | `sudo /opt/signal-hub/song-ingest/deploy/heartbeat.sh` |
| Logs | `journalctl -u signal-hub -u signal-cli -n 100`; `sudo tail /var/lib/signal-hub/song-ingest/ingest.log`; `sudo tail /var/lib/signal-hub/church-announcements/organizer.log` |
| Timers | `systemctl list-timers` |
| Update code after a merge | `sudo bash /opt/signal-hub/song-ingest/deploy/provision.sh deploy` (pulls `main`, re-installs units, restarts the hub) |
| Rotate a secret | `sudo /opt/signal-hub/song-ingest/deploy/bin/put-secret.sh <name>`, then restart the unit or wait for its next run |
| Cloud Vision use this month | `sudo cat /var/lib/signal-hub/ocr/gcv-usage.json` (stops at 900; tesseract fallback rejects bare numbers) |
| Memory | `free -m`; `systemctl status signal-cli` (MemoryMax 500M, heap 256M) |
| Backups | daily `gs://<project>-backups/daily/`, age-encrypted. Restore: download in Cloud Shell, `age -d -i <private key from the password manager> FILE > state.tgz`, then `import-church-state.sh` for the organizer part |

Never: copy `/var/lib/signal-hub/signal-cli` anywhere (it is a working device that can read every chat), print a secret, or open a firewall port.

## 11. After 30 stable days

Unlink "LV Song Bot" (the Mac) on the phone; on the Mac unload and archive the three old plists and the standby drain, delete the Keychain items `lv-zion-song-ingest` and `church-forwarding-groupme`, update READMEs and the notes that say "song-ingest is the only Signal reader on this Mac" (`X5-MAC-STEPS.md`, "Retire").

## 12. Later (not built)

- Phase B: Calendar straight from the VM over iCloud CalDAV (`calendarBackend: caldav` is a stub that refuses today).
- Phase C: replace Apple Notes (Google Doc or an LV Zion page), retire signal-mirror.
- Optional: on-demand attachment download (`--ignore-attachments` plus `getAttachment`) instead of auto-download plus the 7-day cleanup.
