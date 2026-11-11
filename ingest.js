'use strict';

/* =================================================================
   ingest.js — the Signal -> Firestore song-ingestion daemon.

   One run:
     1. Load config.json / state.json. If not configured (empty groupId
        or account) log "not configured" and exit 0.
     2. Process any leftover spool files from a prior crashed run first
        (idempotent via processedIds + applySung dedup).
     3. Spawn signal-cli `receive` and read newline-delimited JSON
        envelopes from stdout.
     4. STRICT group filter: only envelopes for config.groupId proceed.
        Non-matching envelopes are dropped WITHOUT logging their content.
     5. Spool each matching raw envelope to spool/ BEFORE processing.
     6. Per message: gather body text + OCR of image attachments,
        parse, attribute a service, then apply via the app's helpers
        against Firestore-fetched docs, PATCH the changed docs + setlist.
     7. Only after a successful write, record the message id in
        state.json and delete the spool file. Append an audit line to
        ingest.log (rotated at config.logMaxBytes).

   Robustness: each message is wrapped in try/catch so one bad message
   logs and the run continues. An auth/unregistered signal-cli error
   writes a RELINK_NEEDED sentinel, fires a macOS notification, exits 0.

   Reuses the app's own logic:
     - app.applySung / serviceIdFor  (identical to the in-app path)
     - seed-data catalog for the parser index.

   DUAL-WRITE (Section 9 of the LV Zion launch-completion plan): after each
   successful Firestore write, the same service is posted to LV Zion's
   /api/internal/song-ingest, and a parity line is logged. Firestore stays
   canonical; Section 11 removes the Firestore write. See lvzion.js — nothing
   in that path may throw into this one, because this daemon is the SOLE
   reader of the worship Signal group and carries the tee that feeds
   ~/tools/church-announcements.

   --dry-run: prints intended writes instead of PATCHing Firestore, and posts
   nothing to LV Zion.

   PORTABILITY (cloud Signal hub plan, step 4):
     signalSource "cli-oneshot" (default, the Mac): spawn `signal-cli receive`.
     signalSource "journal" (the VM): signal-hub has already received and
       written each worship-group envelope to cfg.journalDir; this run reads
       those files. The journal file doubles as the spool file. Tees are the
       hub's job in this mode, so none run here. Under --dry-run each file is
       moved to cfg.journalDoneDir (default <journalDir>-dry-run) so shadow
       runs never reprocess it.
     Config: SONG_INGEST_CONFIG / SONG_INGEST_CONFIG_OVERLAY / SONG_INGEST_DATA_DIR
       (lib/config.js). OCR: lib/ocr.js (apple-vision | gcv | tesseract).
       Alerts: lib/notify.js (osascript on darwin, ntfy on linux).
     cfg.recordFile (optional): one JSON line per OCR result and per parse, for
       the shadow-week comparison (deploy/shadow-diff.js). Rotated at 2 MB.
   ================================================================= */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const parse = require('./parse.js');
const firestore = require('./firestore.js');
const lvzion = require('./lvzion.js');
const configLib = require('./lib/config.js');
const ocrLib = require('./lib/ocr.js');
const { notify } = require('./lib/notify.js');

const DIR = __dirname;

/* ---------- small utilities ---------- */

/** Expand a leading ~ to the user's home directory. */
function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (fallback !== undefined) return fallback; throw e; }
}

function writeJsonAtomic(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

/* ---------- logging ---------- */

function makeLogger(logFile, maxBytes) {
  function rotateIfNeeded() {
    try {
      const st = fs.statSync(logFile);
      if (st.size >= maxBytes) {
        fs.renameSync(logFile, logFile + '.1'); // keep one previous log
      }
    } catch (_e) { /* no log yet */ }
  }
  return function log(msg) {
    rotateIfNeeded();
    const line = new Date().toISOString() + ' ' + msg + '\n';
    try { fs.appendFileSync(logFile, line); } catch (_e) { /* best effort */ }
    if (process.env.INGEST_VERBOSE || global.__INGEST_DRY_RUN__) process.stdout.write(line);
  };
}

/* ---------- catalog / app helpers ---------- */

function loadCatalog(seedJsPath) {
  global.window = global.window || {};
  // song-seed.js has no window guard; requiring it populates window.SONG_SEED.
  require(seedJsPath);
  return global.window.SONG_SEED.songs;
}

function loadApp(appJsPath) {
  // song-lib.js has a module.exports branch under Node and does NOT call init().
  return require(appJsPath);
}

/**
 * loadWorshipLib(cfg, dataDir, log) -> { songs, app, source }.
 *
 * The song planner's helpers (song-lib.js) and catalog (song-seed.js) live
 * in the worship-duty-app checkout. That checkout can move, be mid-pull, or
 * ship a broken file. So: validate what we load (the same checks as
 * deploy/worship-lib-sync.sh), keep a last-good copy in
 * <dataDir>/worship-lib-cache/, and fall back to that copy, loudly, when the
 * live files are missing or fail the checks. Throws only when neither works.
 */
function checkWorshipLib(songs, app, minSongs) {
  if (!app || typeof app.applySung !== 'function' || typeof app.serviceIdFor !== 'function') {
    throw new Error('song-lib.js lacks applySung/serviceIdFor');
  }
  const min = minSongs || 100;
  if (!Array.isArray(songs) || songs.length < min) {
    throw new Error('song-seed.js has only ' + (Array.isArray(songs) ? songs.length : 0) + ' songs (need ' + min + ')');
  }
  if (app.serviceIdFor('2026-01-03', 'Morning') !== '2026-01-03_morning') {
    throw new Error('serviceIdFor changed its output');
  }
}

function loadWorshipPair(seedFile, appFile, minSongs) {
  if (global.window) delete global.window.SONG_SEED;
  delete require.cache[require.resolve(seedFile)];
  const songs = loadCatalog(seedFile);
  const app = loadApp(appFile);
  checkWorshipLib(songs, app, minSongs);
  return { songs, app };
}

function loadWorshipLib(cfg, dataDir, log) {
  const seedFile = path.resolve(expandHome(cfg.seedJsPath));
  const appFile = path.resolve(expandHome(cfg.appJsPath));
  const cacheDir = path.join(dataDir, 'worship-lib-cache');
  const cSeed = path.join(cacheDir, 'song-seed.js');
  const cApp = path.join(cacheDir, 'song-lib.js');
  const cCount = path.join(cacheDir, 'song-count');
  const minSongs = cfg.minCatalogSongs || 100;
  try {
    const live = loadWorshipPair(seedFile, appFile, minSongs);
    // A catalog that shrank by more than 10% since the last good copy looks
    // half-written: refuse it rather than overwrite the good copy.
    let cached = 0;
    try { cached = parseInt(fs.readFileSync(cCount, 'utf8'), 10) || 0; } catch (_e) { /* no copy yet */ }
    if (cached && live.songs.length < cached * 0.9) {
      throw new Error('catalog shrank from ' + cached + ' to ' + live.songs.length + ' songs');
    }
    try {
      fs.mkdirSync(cacheDir, { recursive: true });
      [[seedFile, cSeed], [appFile, cApp]].forEach(([from, to]) => {
        fs.copyFileSync(from, to + '.new');
        fs.renameSync(to + '.new', to);
      });
      fs.writeFileSync(cCount, String(live.songs.length));
    } catch (e) { log('worship-lib: could not refresh the last-good copy: ' + e.message); }
    return Object.assign(live, { source: 'live' });
  } catch (e) {
    if (!fs.existsSync(cSeed) || !fs.existsSync(cApp)) {
      throw new Error('worship-lib unusable and no last-good copy: ' + e.message);
    }
    log('WARNING worship-lib: live files unusable (' + e.message + '), using the last-good copy in ' + cacheDir);
    return Object.assign(loadWorshipPair(cSeed, cApp, minSongs), { source: 'cache' });
  }
}

/* ---------- envelope parsing ---------- */

/**
 * Extract the parts we care about from a signal-cli JSON envelope.
 * Returns null if this envelope carries no data message.
 */
function extractEnvelope(env) {
  const e = env.envelope || env;
  const dm = e.dataMessage;
  if (!dm) return null;
  const groupId =
    (dm.groupInfo && (dm.groupInfo.groupId || dm.groupInfo.id)) ||
    (dm.groupV2 && dm.groupV2.id) || null;
  return {
    timestamp: e.timestamp || dm.timestamp || null,
    sourceName: e.sourceName || e.sourceNumber || 'Unknown',
    sourceNumber: e.sourceNumber || null,
    groupId: groupId,
    body: dm.message || '',
    attachments: dm.attachments || []
  };
}

/** True if this envelope belongs to the configured target group. */
function isTargetGroup(parsed, groupId) {
  return !!parsed && !!parsed.groupId && parsed.groupId === groupId;
}

/* ---------- tee hook (additive; never affects the song pipeline) ----------

   Copies raw envelopes that match configured criteria into OTHER consumers'
   inbox dirs, BEFORE song-ingest's strict group filter drops them. Purely
   additive: with no `tees` in config, none of this runs and behavior is
   bit-for-bit identical. Every tee write is wrapped so a failure only logs. */

/**
 * Pull the routing facts we need out of a raw signal-cli envelope.
 * Handles BOTH shapes:
 *   - inbound posts from others:  envelope.dataMessage
 *   - the account owner's OWN posts, synced from his phone:
 *       envelope.syncMessage.sentMessage   (easy to miss — his worship /
 *       announcement posts arrive as syncMessage, not dataMessage)
 * `accountNumber` is the daemon's own Signal account (config.signalAccount),
 * needed to recognise Note-to-Self.
 * Returns { groupId, isNoteToSelf, hasContent }.
 */
function extractRoutingInfo(env, accountNumber) {
  const e = (env && env.envelope) || env || {};
  const dm = e.dataMessage || null;
  const sent = (e.syncMessage && e.syncMessage.sentMessage) || null;
  const msg = dm || sent || {};

  const gi = msg.groupInfo || null;
  const groupId =
    (gi && (gi.groupId || gi.id)) ||
    (msg.groupV2 && msg.groupV2.id) || null;

  // Content = a text body OR at least one attachment. Pure receipts,
  // typing indicators and reactions carry neither and are never teed.
  const body = msg.message || msg.body || '';
  const attachments = msg.attachments || [];
  const hasContent = !!String(body).trim() || (Array.isArray(attachments) && attachments.length > 0);

  // Note-to-Self: a SYNCED sent message with NO group whose destination is
  // our own account. signal-cli field names vary across versions, so probe
  // destination / destinationNumber / destinationUuid defensively, and fall
  // back to source===account for builds that omit destination entirely.
  let isNoteToSelf = false;
  if (sent && !groupId) {
    const acct = accountNumber != null ? String(accountNumber) : null;
    const dest = sent.destination || sent.destinationNumber || sent.destinationUuid || null;
    if (acct && dest && String(dest) === acct) {
      isNoteToSelf = true;
    } else if (acct && !sent.destination && !sent.destinationNumber && !sent.destinationUuid) {
      const src = e.sourceNumber || e.sourceUuid || e.source || null;
      if (src && String(src) === acct) isNoteToSelf = true;
    }
  }

  return { groupId: groupId, isNoteToSelf: isNoteToSelf, hasContent: hasContent };
}

/**
 * For each configured tee { name, dir, groupIds:[...], noteToSelf:bool },
 * write the RAW envelope JSON into dir if the envelope's group is listed,
 * or (noteToSelf && it is a Note-to-Self). Writes are atomic (.tmp then
 * rename) into a sortable, unique, sanitized `<timestamp>-<source>.json`.
 * Each tee is isolated in its own try/catch: a tee failure logs and is
 * skipped — it must NEVER throw into or otherwise disturb the song pipeline.
 * Envelopes without content are skipped entirely.
 */
function teeEnvelope(env, tees, accountNumber, log) {
  if (!tees || !tees.length) return;
  const info = extractRoutingInfo(env, accountNumber);
  if (!info.hasContent) return;

  const e = (env && env.envelope) || env || {};
  const ts = e.timestamp ||
    (e.dataMessage && e.dataMessage.timestamp) ||
    (e.syncMessage && e.syncMessage.sentMessage && e.syncMessage.sentMessage.timestamp) ||
    Date.now();
  const sourceish = e.sourceNumber || e.sourceName || e.source || 'unknown';
  const base = (String(ts) + '-' + String(sourceish)).replace(/[^\w.+-]/g, '_');

  tees.forEach(tee => {
    try {
      if (!tee || !tee.dir) return;
      const groupMatch = !!info.groupId && Array.isArray(tee.groupIds) &&
        tee.groupIds.indexOf(info.groupId) !== -1;
      const noteMatch = !!tee.noteToSelf && info.isNoteToSelf;
      if (!groupMatch && !noteMatch) return;

      fs.mkdirSync(tee.dir, { recursive: true });
      const dest = path.join(tee.dir, base + '.json');
      const tmp = dest + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(env));
      fs.renameSync(tmp, dest);
      log('teed to ' + (tee.name || tee.dir) + ': ' + base + '.json');
    } catch (err) {
      log('tee ERROR for ' + ((tee && tee.name) || (tee && tee.dir) || '?') + ': ' + err.message);
    }
  });
}

/* ---------- OCR ---------- */

/**
 * Collect body + OCR text for a message. Copies each image attachment
 * from signal-cli's attachment dir into attachments/, OCRs it, deletes
 * the copy. Only ever called for target-group messages.
 *
 * Returns { text, fromImage, lowTrustText, ocr }:
 *   text          body plus text from trusted engines (Apple Vision, Cloud Vision)
 *   fromImage     true when a trusted engine contributed text (list context)
 *   lowTrustText  text from tesseract, parsed separately with bare numbers off
 *   ocr           [{ file, engine, chars, text }] for the shadow record
 */
async function gatherText(parsed, cfg, attachDir, log, deps) {
  let text = parsed.body || '';
  let lowTrustText = '';
  let fromImage = false;
  const ocr = [];
  const signalAttachDir = expandHome(cfg.signalAttachmentsDir ||
    path.join(os.homedir(), '.local/share/signal-cli/attachments'));

  for (const att of (parsed.attachments || [])) {
    const ct = att.contentType || '';
    if (!ct.startsWith('image/')) continue;
    // signal-cli names the stored file by attachment id.
    const srcName = att.id || att.filename;
    if (!srcName) continue;
    const src = att.storedFilename && fs.existsSync(att.storedFilename)
      ? att.storedFilename
      : path.join(signalAttachDir, String(srcName));
    if (!fs.existsSync(src)) { log('attachment not found: ' + src); continue; }
    const copy = path.join(attachDir, 'ocr-' + Date.now() + '-' + path.basename(src));
    try {
      fs.copyFileSync(src, copy);
      const r = await ocrLib.ocrImage(cfg, copy, log, deps);
      const t = r.text || '';
      ocr.push({ file: path.basename(src), engine: r.engine, chars: t.trim().length, text: t });
      if (t.trim()) {
        if (r.lowTrust) lowTrustText += (lowTrustText ? '\n' : '') + t;
        else { text += '\n' + t; fromImage = true; }
      }
    } catch (e) {
      log('attachment copy/OCR failed: ' + e.message);
    } finally {
      try { fs.unlinkSync(copy); } catch (_e) { /* ignore */ }
    }
  }

  return { text: text, fromImage: fromImage, lowTrustText: lowTrustText, ocr: ocr };
}

/** Append one JSON line to cfg.recordFile (shadow-week evidence). Never throws. */
function writeRecord(ctx, rec) {
  const file = ctx.recordFile;
  if (!file) return;
  try {
    try { if (fs.statSync(file).size >= 2 * 1024 * 1024) fs.renameSync(file, file + '.1'); } catch (_e) { /* none yet */ }
    fs.appendFileSync(file, JSON.stringify(Object.assign({ at: new Date().toISOString() }, rec)) + '\n', { mode: 0o600 });
  } catch (_e) { /* best effort */ }
}

/* ---------- service attribution ---------- */

const SERVICE_LABELS_BY_KEYWORD = [
  [/\bearly\s*morning\b/i, 'Early Morning'],
  [/\bafternoon\b/i, 'Afternoon'],
  [/\bevening\b/i, 'Evening']
];

/**
 * Given a message epoch-ms timestamp and text, decide the serviceId +
 * worshipType + serviceLabel + date.
 *
 * - Timezone from config (America/Los_Angeles).
 * - Saturday -> "Sabbath Day", Tuesday -> "Third Day" worship types.
 * - "Day after" window: if the post lands the day after a service day
 *   within attributionWindowDays, map back to that service day.
 * - serviceLabel: default "Morning" unless afternoon/evening/early
 *   keyword present.
 */
function attributeService(app, timestampMs, text, cfg) {
  const rules = cfg.serviceDayRules || {};
  const tz = rules.timezone || 'America/Los_Angeles';
  const windowDays = rules.attributionWindowDays != null ? rules.attributionWindowDays : 1;
  const defaultLabel = rules.defaultServiceLabel || 'Morning';

  // Compute the wall-clock date + weekday in the target timezone.
  const parts = tzParts(new Date(timestampMs), tz);
  let dateStr = parts.date;        // YYYY-MM-DD in tz
  let weekday = parts.weekday;     // e.g. "Saturday"

  // Service label from keywords.
  let label = defaultLabel;
  for (const [re, lab] of SERVICE_LABELS_BY_KEYWORD) {
    if (re.test(text)) { label = lab; break; }
  }

  // Worship type from weekday; if not a service day, try mapping back
  // within the window (posted the morning after an evening service, etc.).
  const dayRuleFor = wd => (wd === 'Saturday' ? rules.Saturday : wd === 'Tuesday' ? rules.Tuesday : null);
  let worshipType = dayRuleFor(weekday);

  if (!worshipType && windowDays >= 1) {
    // Look back up to windowDays for a service day, and if found, map to it.
    for (let back = 1; back <= windowDays; back++) {
      const prev = shiftDate(dateStr, -back);
      const wt = dayRuleFor(prev.weekday);
      if (wt) { dateStr = prev.date; weekday = prev.weekday; worshipType = wt; break; }
    }
  }

  if (!worshipType) worshipType = 'Sabbath Day'; // fallback for off-day posts

  const serviceId = app.serviceIdFor(dateStr, label);
  return { serviceId: serviceId, date: dateStr, worshipType: worshipType, serviceLabel: label, weekday: weekday };
}

/** Wall-clock date (YYYY-MM-DD) + weekday name for a Date in a timezone. */
function tzParts(dateObj, tz) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'long'
  });
  const map = {};
  fmt.formatToParts(dateObj).forEach(p => { map[p.type] = p.value; });
  return { date: map.year + '-' + map.month + '-' + map.day, weekday: map.weekday };
}

/** Shift a YYYY-MM-DD string by n days; returns {date, weekday}. Uses UTC
    noon to avoid DST edge cases in the arithmetic. */
function shiftDate(dateStr, n) {
  const d = new Date(dateStr + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const weekday = d.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
  return { date: y + '-' + m + '-' + day, weekday: weekday };
}

/* ---------- apply to Firestore ---------- */

/**
 * Build a fresh setlist doc in the same shape as the app's ensureSetlist,
 * stamped for a signal ingest.
 */
function freshSetlist(attr, songs, sender, markedAt) {
  return {
    id: attr.serviceId,
    date: attr.date,
    worshipType: attr.worshipType,
    serviceLabel: attr.serviceLabel,
    presider: '',
    notes: '',
    songs: songs.slice(),
    status: 'planned',
    sungAt: null,
    updatedAt: markedAt,
    updatedBy: 'Signal ingest'
  };
}

/**
 * Apply one parsed message to Firestore (or print in dry-run).
 * Returns a summary object for logging.
 */
async function applyMessage(ctx, songIds, attr, sender) {
  const { app, client, dryRun, log } = ctx;
  const markedAt = Date.now();
  const service = attr.serviceId;

  // 1. GET existing setlist or build fresh.
  let setlist = await client.getDoc('setlists', service);
  let created = false;
  if (!setlist) {
    setlist = freshSetlist(attr, songIds, sender, markedAt);
    created = true;
  } else {
    // An older doc may lack a header field. Fill it from the attribution
    // before applySung reads it, so history and LV Zion never get a null.
    ['id', 'date', 'worshipType', 'serviceLabel'].forEach(k => {
      const from = k === 'id' ? attr.serviceId : attr[k];
      if (!setlist[k] && from) setlist[k] = from;
    });
    // UNION songs (never clobber presider-built lists).
    const merged = setlist.songs ? setlist.songs.slice() : [];
    songIds.forEach(id => { if (!merged.includes(id)) merged.push(id); });
    setlist.songs = merged;
  }

  // 2. GET affected songStats into a statsMap.
  const statsMap = {};
  for (const id of setlist.songs) {
    const doc = await client.getDoc('songStats', id);
    if (doc) statsMap[id] = doc;
  }

  // 3. Run the app's own applySung (idempotent per service).
  const result = app.applySung(statsMap, setlist, { by: sender, markedAt: markedAt });
  const changedIds = Object.keys(result.changed);

  // 4. Setlist write fields — mark sung + audit tags.
  const setlistWrite = {
    id: setlist.id,
    date: setlist.date,
    worshipType: setlist.worshipType,
    serviceLabel: setlist.serviceLabel,
    songs: setlist.songs,
    status: 'sung',
    sungAt: markedAt,
    source: 'signal',
    updatedBy: 'Signal ingest',
    updatedAt: markedAt,
    ingestedAt: markedAt,
    signalSender: sender
  };
  if (created) {
    setlistWrite.presider = setlist.presider || '';
    setlistWrite.notes = setlist.notes || '';
  }

  // The counters Firestore now holds for every song on this setlist — the ones
  // it just changed, plus the ones it left alone. Section 9's parity check
  // compares these against LV Zion's trigger-maintained counters, so it needs
  // the whole list and not only the changes.
  const firestoreCounts = {};
  setlist.songs.forEach(id => {
    const doc = result.changed[id] || statsMap[id];
    firestoreCounts[id] = doc && doc.timesSung ? doc.timesSung : 0;
  });

  const summary = {
    serviceId: service, created: created, songs: setlist.songs.slice(),
    changedStats: changedIds, sender: sender,
    date: setlist.date, worshipType: setlist.worshipType,
    serviceLabel: setlist.serviceLabel,
    markedAt: markedAt, firestoreCounts: firestoreCounts
  };

  if (dryRun) {
    log('[DRY-RUN] would PATCH setlists/' + service +
      ' -> ' + JSON.stringify(setlistWrite));
    changedIds.forEach(id => {
      log('[DRY-RUN] would PATCH songStats/' + id + ' -> timesSung=' +
        result.changed[id].timesSung + ' lastSung=' + result.changed[id].lastSung +
        ' history+=1');
    });
    return summary;
  }

  // 5. Real writes: songStats first, then the setlist (so the setlist's
  //    "sung" status is only committed after the stats it implies).
  for (const id of changedIds) {
    await client.patchDoc('songStats', id, result.changed[id]);
  }
  await client.patchDoc('setlists', service, setlistWrite);
  return summary;
}

/* ---------- LV Zion dual-write (Section 9) ----------

   Additive, like the tee above it. With no `lvZion` section in config.json —
   or no token — none of this runs and the daemon behaves exactly as it did
   before. Every path is wrapped: LV Zion is a SECOND target, and a second
   target that can break the first one is worse than no second target. */

/**
 * Build the payload LV Zion's /api/internal/song-ingest expects.
 *
 * The date and service label are the ones ATTRIBUTION produced, not the ones
 * on the fetched Firestore document, because those two are what the setlist id
 * is derived from and LV Zion re-derives the id to check it. The worship type
 * is the document's, so a presider's correction ("Passover", not the weekday
 * rule's "Sabbath Day") survives the robot — which is also what the Firestore
 * merge path does.
 */
function lvZionPayload(attr, summary, msgId) {
  return {
    setlistId: attr.serviceId,
    date: attr.date,
    serviceLabel: attr.serviceLabel,
    worshipType: summary.worshipType || attr.worshipType,
    songs: summary.songs,
    sender: summary.sender,
    markedAt: summary.markedAt,
    messageId: msgId
  };
}

/**
 * Write the same service to LV Zion, then log a parity line.
 *
 * Never throws and never rethrows: the Firestore write has already succeeded.
 *
 * RETURNS TRUE ONLY WHEN THE SERVICE HAS A DURABLE HOME — delivered to LV Zion,
 * or safely written to the outbox. A false answer means the caller must NOT mark
 * the message processed: if the outbox write itself failed (a full disk, a
 * permissions change on the directory), marking it processed would burn the
 * message id AND delete the spool file, leaving a real worship service recorded
 * in Firestore, absent from LV Zion, and with nothing left on disk to retry
 * from. Replaying instead is free — Firestore's `applySung` is idempotent per
 * service and so is LV Zion's `(song_key, service_key)` primary key.
 */
async function dualWriteLvZion(ctx, attr, summary, msgId) {
  const lv = ctx.lv;
  if (!lv || !lv.enabled || ctx.dryRun) return true;
  const payload = lvZionPayload(attr, summary, msgId);
  if (summary.date && summary.date !== attr.date) {
    ctx.log('lv-zion NOTE: setlist ' + attr.serviceId + ' carries date ' +
      summary.date + ' in Firestore; sending the id\'s own date ' + attr.date);
  }

  // A run-level deadline, not only a per-request timeout. A large batch after
  // the Mac has been asleep could otherwise spend N × timeoutMs before the
  // remaining envelopes are dealt with. Past the deadline the post is skipped
  // and the payload goes straight to the outbox, which is the same outcome one
  // run later at no cost to Signal.
  const overBudget = ctx.lvDeadline != null && Date.now() > ctx.lvDeadline;
  try {
    const res = overBudget
      ? { ok: false, kind: 'retry', code: 'run_budget_reached' }
      : await lvzion.postSetlist(lv, payload);
    if (res.ok) {
      const parity = lvzion.parityReport(summary, res.result);
      ctx.log('lv-zion ' + (parity.ok ? 'OK' : 'PARITY') + ' setlist=' +
        res.result.setlistId + ' ' + (res.result.created ? 'created' : 'merged') +
        ' history+=' + (res.result.historyAdded || []).length +
        ' parity=' + parity.line);
      return true;
    }
    if (res.kind === 'rejected') {
      ctx.log('lv-zion REFUSED setlist=' + payload.setlistId + ' (' + res.status +
        ' ' + res.code + ') — held in the outbox for a person to look at');
    } else if (res.kind === 'held') {
      ctx.log('lv-zion HELD setlist=' + payload.setlistId + ' (' + res.status +
        ' ' + res.code + ') — a token or routing problem, needs a person');
    } else {
      ctx.log('lv-zion unreachable for setlist=' + payload.setlistId + ' (' +
        (res.code || res.error) + ') — queued for retry');
    }
    const file = lvzion.enqueue(lv, payload, res.code || res.error);
    if (file) return true;
    ctx.log('lv-zion ERROR: could not write the outbox file — leaving this message ' +
      'unprocessed so the next run replays it (Firestore already has it; replay is a no-op)');
    return false;
  } catch (e) {
    // Should be unreachable — postSetlist does not throw — but this is the
    // boundary that protects the Signal pipeline, so it is defended anyway.
    ctx.log('lv-zion ERROR (contained): ' + lvzion.scrub(e && e.message));
    try { return !!lvzion.enqueue(lv, payload, 'threw: ' + (e && e.message)); }
    catch (_e) { return false; }
  }
}

/* ---------- per-message processing ---------- */

/**
 * Process one already-spooled envelope. Idempotent: skips if the message
 * id is already in processedIds, and applySung dedups per service anyway.
 * On success, records the id and (if given) removes the spool file.
 */
async function processSpooledEnvelope(ctx, env, msgId, spoolFile) {
  const { cfg, index, app, state, log, attachDir } = ctx;

  if (state.processedIds[msgId]) {
    log('skip already-processed ' + msgId);
    if (spoolFile && !ctx.dryRun) safeUnlink(spoolFile);
    return;
  }

  const parsed = extractEnvelope(env);
  if (!parsed) { log('no data message in ' + msgId); markProcessed(ctx, msgId, spoolFile); return; }

  const gathered = await gatherText(parsed, cfg, attachDir, log, ctx.ocrDeps);
  const text = gathered.text;
  const opts = Object.assign({}, cfg.confidence, { fromImage: gathered.fromImage });
  const results = [parse.parseText(text, index, opts)];
  if (gathered.lowTrustText) {
    // tesseract text: explicit "#14" numbers and titles only, never bare numbers.
    results.push(parse.parseText(gathered.lowTrustText, index,
      Object.assign({}, cfg.confidence, { fromImage: false, rejectBareNumbers: true })));
  }
  const { matches, skipped } = parse.mergeResults(results);
  gathered.ocr.forEach(o => writeRecord(ctx, { kind: 'ocr', msgId: msgId, file: o.file, engine: o.engine, chars: o.chars, text: o.text }));

  skipped.forEach(s => log('skipped: ' + s.reason));

  if (!matches.length) {
    log('no confident matches for ' + msgId + ' (sender=' + parsed.sourceName + ')');
    writeRecord(ctx, { kind: 'parse', msgId: msgId, songs: [], serviceId: null });
    markProcessed(ctx, msgId, spoolFile);
    return;
  }

  const attr = attributeService(app, parsed.timestamp || Date.now(),
    text + (gathered.lowTrustText ? '\n' + gathered.lowTrustText : ''), cfg);
  const songIds = matches.map(m => m.id);
  writeRecord(ctx, { kind: 'parse', msgId: msgId, songs: songIds, serviceId: attr.serviceId });
  log('message ' + msgId + ' -> service ' + attr.serviceId + ' (' + attr.worshipType +
    '/' + attr.serviceLabel + ') songs=[' + songIds.join(',') + '] via ' +
    matches.map(m => m.id + ':' + m.method + '@' + m.confidence).join(' '));

  const summary = await applyMessage(ctx, songIds, attr, parsed.sourceName);
  log('applied ' + msgId + ': setlist=' + summary.serviceId +
    (summary.created ? ' (created)' : ' (merged)') +
    ' changedStats=[' + summary.changedStats.join(',') + ']');

  // Firestore is canonical and has committed. The message is done ONLY if the
  // LV Zion copy reached a durable home — LV Zion itself or the outbox. If it
  // did not, leave the spool file and the message id alone so the next run
  // replays it; both systems dedupe, so a replay costs nothing and losing a
  // service costs the church's record of it.
  const durable = await dualWriteLvZion(ctx, attr, summary, msgId);
  if (durable === false) return;

  markProcessed(ctx, msgId, spoolFile);
}

function markProcessed(ctx, msgId, spoolFile) {
  ctx.state.processedIds[msgId] = Date.now();
  if (!ctx.dryRun) writeJsonAtomic(ctx.stateFile, ctx.state);
  if (spoolFile) {
    // A dry-run never deletes a spool file: it has not written anything yet.
    if (ctx.dryRun) { if (ctx.journalDoneDir) moveTo(spoolFile, ctx.journalDoneDir); }
    else safeUnlink(spoolFile);
  }
}

/** Move a file into dir (created if needed). Never throws. */
function moveTo(file, dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.renameSync(file, path.join(dir, path.basename(file)));
  } catch (_e) { safeUnlink(file); }
}

/** Drop processedIds older than maxAgeDays (default 180). Returns how many. */
function pruneProcessedIds(state, nowMs, maxAgeDays) {
  const cutoff = nowMs - (maxAgeDays || 180) * 86400000;
  let n = 0;
  Object.keys(state.processedIds || {}).forEach(k => {
    const v = state.processedIds[k];
    if (typeof v === 'number' && v < cutoff) { delete state.processedIds[k]; n++; }
  });
  return n;
}

/** Journal source: the worship envelopes signal-hub wrote, oldest first. */
function listJournalFiles(dir) {
  try {
    return fs.readdirSync(dir).filter(f => f.endsWith('.json'))
      .sort().map(f => path.join(dir, f));
  } catch (_e) { return []; }
}

function safeUnlink(f) { try { fs.unlinkSync(f); } catch (_e) { /* ignore */ } }

/** Stable message id: source + timestamp uniquely identify a Signal msg. */
function messageId(env) {
  const e = env.envelope || env;
  const src = e.sourceNumber || e.sourceName || 'unknown';
  const ts = e.timestamp || (e.dataMessage && e.dataMessage.timestamp) || 0;
  return src + '-' + ts;
}

/* ---------- signal-cli receive ---------- */

/**
 * Run signal-cli receive and return its stdout lines. Detects auth /
 * unregistered failures and throws a tagged error so the caller can
 * write the RELINK sentinel.
 */
function receiveEnvelopes(cfg, log) {
  const bin = expandHome(cfg.signalCliBin);
  const env = Object.assign({}, process.env);
  if (cfg.javaHome) env.JAVA_HOME = expandHome(cfg.javaHome);
  const args = ['--output=json', '-a', cfg.signalAccount, 'receive', '--timeout', '10'];
  const res = spawnSync(bin, args, { encoding: 'utf8', env: env, maxBuffer: 32 * 1024 * 1024 });

  if (res.error) throw new Error('signal-cli spawn failed: ' + res.error.message);
  const stderr = (res.stderr || '').trim();
  if (res.status !== 0) {
    if (/not registered|unregistered|Authorization failed|401|invalid session|not linked/i.test(stderr)) {
      const err = new Error('AUTH: ' + stderr);
      err.authFailure = true;
      throw err;
    }
    throw new Error('signal-cli receive exit ' + res.status + ': ' + stderr);
  }
  const lines = (res.stdout || '').split('\n').map(l => l.trim()).filter(Boolean);
  return lines;
}

function handleAuthFailure(log, dataDir) {
  const sentinel = path.join(dataDir || DIR, 'RELINK_NEEDED');
  try { fs.writeFileSync(sentinel, new Date().toISOString() + ' Signal link expired\n'); } catch (_e) {}
  log('AUTH FAILURE: wrote RELINK_NEEDED sentinel, firing notification');
  notify('Song ingest', 'Signal link expired - relink needed');
}

/* ---------- spool ---------- */

function spoolEnvelope(spoolDir, env) {
  const id = messageId(env).replace(/[^\w.+-]/g, '_');
  const file = path.join(spoolDir, Date.now() + '-' + id + '.json');
  // Write then rename, so a crash never leaves a half-written .json to replay.
  fs.writeFileSync(file + '.tmp', JSON.stringify(env));
  fs.renameSync(file + '.tmp', file);
  return file;
}

function listSpoolFiles(spoolDir) {
  try {
    return fs.readdirSync(spoolDir).filter(f => f.endsWith('.json'))
      .map(f => path.join(spoolDir, f)).sort();
  } catch (_e) { return []; }
}

/* ---------- main run ---------- */

async function run(opts) {
  opts = opts || {};
  const dryRun = !!opts.dryRun;
  global.__INGEST_DRY_RUN__ = dryRun;

  const cfg = configLib.loadConfig({
    configFile: opts.configFile, overlayFile: opts.overlayFile,
    defaultFile: path.join(DIR, 'config.json')
  });
  const dataDir = configLib.resolveDataDir(opts, cfg, DIR);
  fs.mkdirSync(dataDir, { recursive: true });
  const stateFile = opts.stateFile || path.join(dataDir, 'state.json');
  const state = readJson(stateFile, { processedIds: {}, lastReceiveAt: 0 });
  state.processedIds = state.processedIds || {};

  const logFile = opts.logFile || path.join(dataDir, 'ingest.log');
  const log = makeLogger(logFile, cfg.logMaxBytes || 1048576);

  const pruned = pruneProcessedIds(state, Date.now(), cfg.processedIdsMaxAgeDays);
  if (pruned) log('pruned ' + pruned + ' processedIds older than ' + (cfg.processedIdsMaxAgeDays || 180) + ' days');

  const signalSource = cfg.signalSource || 'cli-oneshot';
  const journalDir = cfg.journalDir ? expandHome(cfg.journalDir) : null;

  const spoolDir = path.join(dataDir, 'spool');
  const attachDir = path.join(dataDir, 'attachments');
  fs.mkdirSync(spoolDir, { recursive: true });
  fs.mkdirSync(attachDir, { recursive: true });

  // Not configured -> clean no-op.
  if (!cfg.groupId || !cfg.signalAccount) {
    log('not configured (groupId or signalAccount empty) — exiting cleanly');
    return { configured: false };
  }

  // Build parser index + app helpers.
  const { songs, app } = loadWorshipLib(cfg, dataDir, log);
  const index = parse.buildIndex(songs);

  // Song data (setlists, songStats). With `songData.url` in the config and
  // its token in the environment, reads and writes go through
  // worship-duty-app's songIngest function. Without a token they fall back to
  // the Firestore REST API, which the database rules now refuse: the 403 says
  // so in the log. The token leaves the environment as soon as it is read,
  // for the same reason as the LV Zion token below.
  let client = opts.client;
  if (!client) {
    const songData = cfg.songData || {};
    const tokenEnv = songData.tokenEnv || 'WORSHIP_SONG_INGEST_TOKEN';
    const songToken = String(process.env[tokenEnv] || '').trim();
    try { delete process.env[tokenEnv]; } catch (_e) { /* ignore */ }
    if (songData.url && songToken) {
      client = firestore.makeEndpointClient({ url: songData.url, token: songToken });
      let host = songData.url;
      try { host = new URL(songData.url).host; } catch (_e) { /* keep the raw string */ }
      log('song data: endpoint (' + host + ')');
    } else {
      client = firestore.makeClient({ projectId: cfg.projectId, apiKey: cfg.apiKey });
      log('song data: direct Firestore (no ' + (songData.url ? 'token' : 'songData.url') +
        '); the database refuses this since 2026-11-11');
    }
  }

  // LV Zion dual-write context (Section 9). Building it cannot fail the run:
  // a missing config section or a missing token switches it off and says so.
  let lv = { enabled: false, disabledReason: 'not initialised' };
  try {
    lv = lvzion.configure(cfg, dataDir);
  } catch (e) {
    lv = { enabled: false, disabledReason: 'configure threw: ' + lvzion.scrub(e && e.message) };
  }
  // Say which state it is in, either way. A dual-write that is silently off is
  // indistinguishable from one that is working, and this log is where anybody
  // looks first. The URL's host only — never the token, never the path's query.
  if (cfg.lvZion) {
    if (lv.enabled) {
      let host = lv.url;
      try { host = new URL(lv.url).host; } catch (_e) { /* keep the raw string */ }
      log('lv-zion dual-write ON (' + host + ')');
    } else {
      log('lv-zion dual-write OFF: ' + lv.disabledReason);
    }
  }
  // The token is now held in `lv.token` and is no longer needed in the
  // environment. Drop it: `receiveEnvelopes` hands signal-cli a copy of
  // `process.env`, and `ocrImage`, `handleAuthFailure` and `raiseStuck` all
  // spawn subprocesses with the inherited environment — none of them has any
  // business holding a bearer token for the church's database.
  //
  // NOTE: this makes `run()` single-shot within one process, which is exactly
  // how launchd invokes it (a fresh process every five minutes). A caller that
  // runs it twice — only the test harnesses do — must set the variable again
  // between calls.
  if (lv.enabled) {
    try { delete process.env[(cfg.lvZion && cfg.lvZion.tokenEnv) || 'LV_ZION_SONG_INGEST_TOKEN']; }
    catch (_e) { /* ignore */ }
  }
  // Test injection only: the real daemon always uses Node's global fetch.
  if (opts.lvFetch) lv.fetchImpl = opts.lvFetch;

  const ctx = {
    cfg, state, stateFile, index, app, client, log, attachDir, dryRun, lv,
    recordFile: cfg.recordFile ? expandHome(cfg.recordFile) : null,
    // Test seam for lib/ocr.js: { spawn, fetch, now }. Production leaves the
    // defaults; notify is passed so the Cloud Vision quota stop can alert.
    ocrDeps: Object.assign({ notify: notify }, opts.ocrDeps || {}),
    journalDoneDir: null
  };
  if (signalSource !== 'cli-oneshot' && signalSource !== 'journal') {
    log('ERROR unknown signalSource "' + signalSource + '" (expected cli-oneshot or journal)');
    return { configured: true, error: 'bad signalSource' };
  }
  if (signalSource === 'journal' && !journalDir) {
    log('ERROR signalSource is journal but journalDir is empty');
    return { configured: true, error: 'no journalDir' };
  }

  // 0. Replay anything LV Zion could not take earlier. Bounded by file count,
  //    a wall-clock budget and an immediate stop on the first transient
  //    failure, and wrapped so it can never keep signal-cli from running —
  //    this daemon is the sole Signal reader and carries the announcements tee.
  if (lv.enabled && !dryRun) {
    try {
      const drain = await lvzion.drainOutbox(lv, log);
      if (drain.retried) {
        log('lv-zion outbox: ' + drain.drained + ' delivered, ' + drain.rejected +
          ' refused, ' + drain.remaining + ' still held');
      }
    } catch (e) {
      log('lv-zion outbox ERROR (contained): ' + lvzion.scrub(e && e.message));
    }
  }

  // 1. Replay leftover spool files from a prior crashed run (idempotent).
  const leftover = listSpoolFiles(spoolDir);
  if (leftover.length) log('replaying ' + leftover.length + ' spooled file(s)');
  for (const file of leftover) {
    try {
      const env = readJson(file);
      await processSpooledEnvelope(ctx, env, messageId(env), file);
    } catch (e) {
      log('ERROR replaying ' + path.basename(file) + ': ' + e.message);
    }
  }

  // 1b. Journal source (the VM): signal-hub already received these, wrote the
  //     tees, and kept only worship-group envelopes here. Each file is its own
  //     spool file: it is deleted only once the message is done.
  if (signalSource === 'journal' && !opts.envelopes) {
    if (dryRun) ctx.journalDoneDir = cfg.journalDoneDir ? expandHome(cfg.journalDoneDir) : journalDir + '-dry-run';
    ctx.lvDeadline = Date.now() + (lv.enabled ? (lv.budgetMs || 60000) : 0);
    let jProcessed = 0;
    for (const file of listJournalFiles(journalDir)) {
      let env;
      try { env = readJson(file); } catch (e) {
        log('ERROR bad journal file ' + path.basename(file) + ': ' + e.message + ' (moved aside)');
        moveTo(file, journalDir + '-bad');
        continue;
      }
      const parsedJ = extractEnvelope(env);
      if (!isTargetGroup(parsedJ, cfg.groupId)) { safeUnlink(file); continue; } // not ours: dropped silently
      try {
        await processSpooledEnvelope(ctx, env, messageId(env), file);
        jProcessed++;
      } catch (e) {
        log('ERROR processing journal message: ' + e.message + '\n' + (e.stack || ''));
        // journal file intentionally left in place for the next run.
      }
    }
    state.lastReceiveAt = Date.now();
    if (!dryRun) writeJsonAtomic(stateFile, state);
    log('run complete (journal): processed ' + jProcessed + ' target-group message(s)' + (dryRun ? ' [dry-run]' : ''));
    return { configured: true, processed: jProcessed };
  }

  // 2. Receive fresh envelopes (skipped in dry-run when fed fixtures).
  let lines = [];
  if (opts.envelopes) {
    // Test / dry-run injection: caller supplies raw envelope objects.
    lines = opts.envelopes.map(e => JSON.stringify(e));
  } else if (dryRun) {
    // signal-cli acknowledges whatever it hands over, so a dry-run receive
    // would take that batch away from the next real run and from the tees.
    log('[DRY-RUN] not calling signal-cli receive (it would consume the batch with no spool or tee)');
  } else {
    try {
      lines = receiveEnvelopes(cfg, log);
      state.lastReceiveAt = Date.now();
      if (!dryRun) writeJsonAtomic(stateFile, state);
    } catch (e) {
      if (e.authFailure) { handleAuthFailure(log, dataDir); return { configured: true, auth: false }; }
      log('ERROR receive: ' + e.message);
      return { configured: true, error: e.message };
    }
  }

  const envelopes = [];
  for (const line of lines) {
    try { envelopes.push(JSON.parse(line)); } catch (_e) { /* not an envelope */ }
  }

  // 3. TEE FIRST, in a pass of its own, before any song processing.
  //    signal-cli has already acknowledged this batch and will not redeliver
  //    it, so every envelope that another consumer needs must be on disk
  //    before this run does anything that can take time. It used to be teed
  //    inline with processing; the LV Zion dual-write added up to ten seconds
  //    per worship message to that loop, which would have left announcements
  //    at the end of a large batch waiting minutes on a service they have
  //    nothing to do with. Skipped under --dry-run so a manual preview stays
  //    side-effect-free.
  if (!dryRun && cfg.tees && cfg.tees.length) {
    for (const env of envelopes) {
      teeEnvelope(env, cfg.tees, cfg.signalAccount, log);
    }
  }

  // 4. Filter, spool, process each envelope. One bad message never kills
  //    the run.
  ctx.lvDeadline = Date.now() + (lv.enabled ? (lv.budgetMs || 60000) : 0);
  let processed = 0;
  for (const env of envelopes) {
    const parsed = extractEnvelope(env);
    // STRICT group filter BEFORE spooling/logging any content.
    if (!isTargetGroup(parsed, cfg.groupId)) continue; // dropped silently

    let spoolFile = null;
    try {
      spoolFile = dryRun ? null : spoolEnvelope(spoolDir, env);
      await processSpooledEnvelope(ctx, env, messageId(env), spoolFile);
      processed++;
    } catch (e) {
      log('ERROR processing message: ' + e.message + '\n' + (e.stack || ''));
      // spool file intentionally left in place for replay on next run.
    }
  }

  log('run complete: processed ' + processed + ' target-group message(s)');
  return { configured: true, processed: processed };
}

/* ---------- CLI ---------- */

if (require.main === module) {
  const dryRun = process.argv.includes('--dry-run');
  run({ dryRun: dryRun })
    .then(r => { process.exit(0); })
    .catch(e => { console.error('FATAL: ' + e.message + '\n' + e.stack); process.exit(1); });
}

module.exports = {
  run, extractEnvelope, isTargetGroup, attributeService, tzParts, shiftDate,
  freshSetlist, applyMessage, messageId, expandHome, gatherText,
  processSpooledEnvelope, extractRoutingInfo, teeEnvelope,
  lvZionPayload, dualWriteLvZion, pruneProcessedIds, listJournalFiles,
  loadWorshipLib, checkWorshipLib
};
