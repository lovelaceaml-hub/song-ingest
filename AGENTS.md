# song-ingest

Reads the Signal "LV Worship Volunteers" group on this Mac and applies posted songs to the song
planner's data in `worship-duty-app` (Firestore `setlists`/`songStats`) and to LV Zion (dual write
since 2026-08-07). Runs every 4 hours through `com.anthony.song-ingest`. Operations guide: `README.md`.
Pipeline design: `worship-duty-app/docs/HANDOFF.md`.

## Checks
- Tests: `for t in test/*.test.js; do node "$t" || exit 1; done`
- Before changing parsing or attribution: `node ingest.js --dry-run` and compare the intended writes.

## Keep in mind
- `song-lib.js` and `song-seed.js` come from the worship-duty-app checkout (`appJsPath`/`seedJsPath`
  in `config.json`); keep their exports stable.
- Writes go to live church databases. Dry-run first; real writes only through the scheduled job or on
  Anthony's go.
- `lib/ocr.js` has a byte-identical copy in `church-announcements/ocr-backend.js`.
- The cloud Signal hub runbook is `deploy/RUNBOOK.md`.
