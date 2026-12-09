'use strict';

/* =================================================================
   lvzion.js — the SECOND write target: LV Zion.

   Section 9 of the LV Zion launch-completion plan. This daemon has
   written the church's song history to Firestore since July. It now
   writes the same thing to LV Zion as well, so both systems carry it
   through the settle week. Firestore stays canonical; Section 11 is
   what removes the Firestore write.

   THE ONE RULE THIS FILE EXISTS TO KEEP: nothing in here may ever
   reach the Signal pipeline. This daemon is the SOLE reader of the
   worship Signal group, and it carries the tee that feeds
   ~/tools/church-announcements. If LV Zion is slow, unreachable,
   rejecting, or returning nonsense, the only correct outcome is a log
   line and a file in the outbox. Every function below therefore:

     - returns a result object instead of throwing;
     - is bounded by an explicit timeout and a per-run time budget, so
       a hung endpoint cannot make a 5-minute launchd job overlap the
       next one;
     - stops draining the outbox at the FIRST transient failure,
       because the answer to "LV Zion is down" is to wait, not to
       spend the run's whole budget rediscovering it.

   The token is NEVER read from config.json — that file is committed —
   and never logged. It comes from the environment (run-ingest.sh
   loads it from the login Keychain) or, failing that, from a 0600
   file outside this repository.
   ================================================================= */

const fs = require('fs');
const path = require('path');
const { writeFileDurable, listJsonFiles } = require('./lib/files.js');
const os = require('os');
const { spawnSync } = require('child_process');
const { randomUUID } = require('crypto');

/* ---------- small utilities ---------- */

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** Redact anything that could be a bearer token before it reaches a log. */
function scrub(text) {
  return String(text == null ? '' : text)
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .slice(0, 400);
}

/**
 * Resolve the ingest token. Order: explicit env var, then the token file.
 * Returns null when neither is present, which switches the dual-write off
 * rather than failing the run.
 */
function resolveToken(cfg) {
  const fromEnv = process.env[cfg.tokenEnv || 'LV_ZION_SONG_INGEST_TOKEN'];
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  if (cfg.tokenFile) {
    try {
      const value = fs.readFileSync(expandHome(cfg.tokenFile), 'utf8').trim();
      if (value) return value;
    } catch (_e) { /* absent is a legitimate state */ }
  }
  if (cfg.keychainService && process.platform === 'darwin') {
    // Last resort, and only useful when this runs from a terminal: a LaunchAgent
    // reaches the Keychain through run-ingest.sh, which exports the env var.
    try {
      const res = spawnSync('/usr/bin/security',
        ['find-generic-password', '-s', cfg.keychainService, '-w'],
        { encoding: 'utf8', timeout: 10000 });
      if (res.status === 0 && (res.stdout || '').trim()) return res.stdout.trim();
    } catch (_e) { /* ignore */ }
  }
  return null;
}

/**
 * Build the dual-write context from config.json, or return a disabled one.
 * `disabledReason` is logged once per run so a silently-off dual-write is
 * impossible to mistake for a working one.
 */
function configure(cfg, dir) {
  const lv = (cfg && cfg.lvZion) || null;
  if (!lv) return { enabled: false, disabledReason: 'no lvZion section in config.json' };
  if (lv.enabled === false) return { enabled: false, disabledReason: 'lvZion.enabled is false' };
  if (!lv.url) return { enabled: false, disabledReason: 'lvZion.url is empty' };
  const token = resolveToken(lv);
  if (!token) {
    return { enabled: false, disabledReason: 'no ingest token available (env, file or Keychain)' };
  }
  return {
    enabled: true,
    url: lv.url,
    token: token,
    timeoutMs: lv.timeoutMs || 10000,
    outboxDir: path.isAbsolute(lv.outboxDir || '')
      ? lv.outboxDir
      : path.join(dir, lv.outboxDir || 'lvzion-outbox'),
    maxDrainPerRun: lv.maxDrainPerRun || 25,
    budgetMs: lv.budgetMs || 60000
  };
}

/* ---------- HTTP ---------- */

/**
 * How a failure is classified, and what each kind means for the payload.
 *
 *   'retry'    the endpoint is unreachable, slow, 5xx, 408, 429, or answering
 *              503 because a migration is late. Wait; the next run replays it.
 *   'held'     401 / 403 / 404. This is a PERSON problem — a rotated token, a
 *              redirect that stripped the Authorization header, a deploy whose
 *              route has not landed yet. The payload is kept and retried, and
 *              a sentinel is raised, because burying a real worship service in
 *              rejected/ over a token rotation would be the worst outcome here.
 *   'rejected' any other 4xx: LV Zion read the payload and refused it. Sending
 *              the same bytes again cannot help, so it is parked where a person
 *              can see it. It is never deleted.
 */
function classify(status) {
  if (status === 401 || status === 403 || status === 404) return 'held';
  if (status >= 400 && status < 500 && status !== 408 && status !== 429) return 'rejected';
  return 'retry';
}

/**
 * POST one setlist to LV Zion.
 *
 * Never throws. `kind` is what the caller routes on: 'ok', 'retry', 'held' or
 * 'rejected' (see `classify`).
 *
 * `redirect: 'error'` is deliberate. `fetch` follows redirects by default and
 * DROPS the Authorization header across origins — and LV Zion answers on two
 * production hostnames. A redirect between them would turn every post into a
 * silent 401 with no way to tell it from a wrong token. Refusing to follow
 * makes that a loud, retryable network error instead.
 */
async function postSetlist(ctx, payload, fetchImpl) {
  const doFetch = fetchImpl || ctx.fetchImpl || fetch;
  let res;
  try {
    res = await doFetch(ctx.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + ctx.token
      },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(ctx.timeoutMs)
    });
  } catch (e) {
    return { ok: false, kind: 'retry', error: scrub(e && e.message) };
  }

  let body = null;
  try { body = await res.json(); } catch (_e) { /* an error page, not JSON */ }

  if (res.ok && body && body.ok === true) {
    return { ok: true, kind: 'ok', result: body };
  }
  const code = (body && body.error && body.error.code) || ('http_' + res.status);
  return { ok: false, kind: classify(res.status), status: res.status, code: scrub(code) };
}

/* ---------- outbox ---------- */

function outboxPath(ctx, payload) {
  const base = String(payload.messageId || payload.setlistId || Date.now())
    .replace(/[^\w.+-]/g, '_');
  return path.join(ctx.outboxDir, Date.now() + '-' + base + '.json');
}

/**
 * Hold a payload LV Zion could not take. Atomic (.tmp then rename), same
 * convention as the tee and the spool, so a crash mid-write cannot leave a
 * half-parsed file for the next run to choke on.
 */
function enqueue(ctx, payload, note) {
  try {
    fs.mkdirSync(ctx.outboxDir, { recursive: true });
    const file = outboxPath(ctx, payload);
    writeFileDurable(file, JSON.stringify({
      payload: payload, attempts: 1, firstFailedAt: new Date().toISOString(),
      lastError: scrub(note)
    }, null, 2));
    return file;
  } catch (e) {
    return null;
  }
}

function listOutbox(ctx) {
  return listJsonFiles(ctx.outboxDir);
}

/** Park a refused or damaged queue file for inspection. */
function reject(ctx, file, log, entry, why) {
  try {
    const dir = path.join(ctx.outboxDir, 'rejected');
    fs.mkdirSync(dir, { recursive: true });
    let destination = path.join(dir, path.basename(file));
    if (fs.existsSync(destination)) {
      destination = path.join(dir, randomUUID() + '-' + path.basename(file));
    }
    if (!entry) {
      // Preserve the original bytes even when the file cannot be parsed.
      fs.renameSync(file, destination);
    } else {
      writeFileDurable(destination, JSON.stringify({
        ...entry,
        rejectedAt: new Date().toISOString(),
        rejectedBecause: scrub(why)
      }, null, 2));
      fs.unlinkSync(file);
    }
    return true;
  } catch (e) {
    log('lv-zion outbox: could not move ' + path.basename(file) + ' to rejected/, kept for retry (' + e.code + ')');
    return false;
  }
}

/**
 * Raise or clear the "somebody needs to look at this" sentinel.
 *
 * The daemon already has this pattern for Signal — `RELINK_NEEDED` plus a macOS
 * notification — and it exists because an unattended job that keeps exiting 0
 * while doing nothing is indistinguishable from a healthy one. `heartbeats.jsonl`
 * only records the exit code, and `ingest.log` rotates at 1 MB, so without a
 * sentinel the dual-write could be dead for weeks and look fine.
 */
function raiseStuck(ctx, log, why) {
  const file = path.join(ctx.outboxDir, '..', 'LV_ZION_STUCK');
  try {
    if (fs.existsSync(file)) return; // already raised; do not re-notify every 5 minutes
    fs.writeFileSync(file, new Date().toISOString() + ' ' + scrub(why) + '\n');
    log('lv-zion STUCK: wrote LV_ZION_STUCK sentinel, firing notification');
    // osascript on the Mac, ntfy on the VM (lib/notify.js).
    require('./lib/notify.js').notify('Song ingest', 'LV Zion song ingest is stuck - needs a look');
  } catch (_e) { /* best effort */ }
}

function clearStuck(ctx) {
  try { fs.unlinkSync(path.join(ctx.outboxDir, '..', 'LV_ZION_STUCK')); } catch (_e) {}
}

/**
 * Replay everything LV Zion could not take earlier.
 *
 * Bounded three ways: a file count, a wall-clock budget, and an immediate stop
 * on the first failure that is not the payload's own fault. This runs BEFORE
 * signal-cli receive, so an unbounded drain would delay — and on a bad day
 * starve — the Signal read and the tee that depends on it. Wrapped by the
 * caller as well; belt and braces.
 */
async function drainOutbox(ctx, log, fetchImpl) {
  const files = listOutbox(ctx);
  if (!files.length) { clearStuck(ctx); return { drained: 0, retried: 0, rejected: 0, remaining: 0 }; }
  const started = Date.now();
  let drained = 0, rejected = 0, attempted = 0, stalled = null;

  for (const file of files) {
    if (attempted >= ctx.maxDrainPerRun) break;
    if (Date.now() - started > ctx.budgetMs) {
      log('lv-zion outbox: time budget reached, ' + (files.length - attempted) + ' left for next run');
      break;
    }
    attempted++;
    let entry = null;
    try {
      entry = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      if (!(e instanceof SyntaxError)) {
        if (e.code !== 'ENOENT') {
          log('lv-zion outbox: could not read ' + path.basename(file) + ', kept for retry (' + e.code + ')');
        }
        continue;
      }
    }
    if (!entry?.payload || typeof entry.payload !== 'object' || Array.isArray(entry.payload)) {
      if (reject(ctx, file, log)) {
        rejected++;
        log('lv-zion outbox: unusable file ' + path.basename(file) + ' moved to rejected/');
      }
      continue;
    }

    const res = await postSetlist(ctx, entry.payload, fetchImpl);
    if (res.ok) {
      try {
        fs.unlinkSync(file);
        drained++;
      } catch (e) {
        log('lv-zion outbox: delivered but could not remove ' + path.basename(file) + ' (' + e.code + ')');
      }
      log('lv-zion outbox: delivered ' + entry.payload.setlistId +
        ' (' + (res.result.created ? 'created' : 'merged') +
        ', history+=' + (res.result.historyAdded || []).length + ')');
      continue;
    }
    if (res.kind === 'rejected') {
      const reason = res.status + ' ' + res.code;
      const moved = reject(ctx, file, log, entry, reason);
      if (moved) rejected++;
      log('lv-zion outbox: REFUSED ' + entry.payload.setlistId +
        ' (' + reason + '), ' + (moved ? 'moved to rejected/' : 'still queued'));
      continue;
    }
    // 'retry' or 'held'. Record the attempt and stop: whatever is wrong is wrong
    // for every payload behind this one, and the rest of this run belongs to
    // Signal. A 'held' payload is KEPT, not rejected — a rotated token must not
    // bury the church's worship record.
    entry.attempts = (entry.attempts || 0) + 1;
    entry.lastError = scrub(res.code || res.error);
    entry.lastAttemptAt = new Date().toISOString();
    entry.lastKind = res.kind;
    try { writeFileDurable(file, JSON.stringify(entry, null, 2)); } catch (_e) {}
    log('lv-zion outbox: ' + (res.kind === 'held' ? 'HELD — needs a person' : 'still unreachable') +
      ' (' + entry.lastError + '), ' + (files.length - drained - rejected) +
      ' waiting, attempt ' + entry.attempts);
    stalled = { kind: res.kind, why: entry.lastError, firstFailedAt: entry.firstFailedAt };
    break;
  }

  const remaining = listOutbox(ctx).length;
  if (!remaining) {
    clearStuck(ctx);
  } else if (stalled) {
    // A 'held' failure needs a person immediately. A merely unreachable endpoint
    // only becomes news once it has been unreachable for a while.
    const age = stalled.firstFailedAt ? Date.now() - Date.parse(stalled.firstFailedAt) : 0;
    if (stalled.kind === 'held' || age > (ctx.stuckAfterMs || 6 * 60 * 60 * 1000)) {
      raiseStuck(ctx, log, remaining + ' held: ' + stalled.why);
    }
  }

  return { drained: drained, retried: attempted, rejected: rejected, remaining: remaining };
}

/* ---------- parity ---------- */

/**
 * Compare what Firestore just recorded with what LV Zion just recorded.
 *
 * Four claims, and the important thing is that two of them are ASYMMETRIC.
 * LV Zion's song tables start empty and stay behind Firestore until the
 * one-time history import is run against production, so "LV Zion recorded
 * MORE than Firestore did" is the expected state today and must not be
 * printed as a defect — a parity line that cries wolf is a parity line
 * nobody reads on the day a real one lands.
 *
 *   SONGS   the merged list. Must match exactly, today and always: both
 *           systems ran the same union over the same setlist.
 *   DATE    the service date each system recorded the history against. Must
 *           match; a divergence would silently move a song's `lastSung`.
 *   HISTORY which songs gained an entry. Firestore may already hold entries
 *           this LV Zion does not — so `lv ⊇ fs` is "behind", and only a song
 *           Firestore added that LV Zion did not is a MISMATCH.
 *   COUNTERS same asymmetry: lower in LV Zion is "behind", higher is a real
 *           mismatch.
 */
function parityReport(firestore, lvzion) {
  const fsSongs = (firestore.songs || []).slice();
  const lvSongs = (lvzion.songs || []).slice();
  const sameSongs = fsSongs.length === lvSongs.length &&
    fsSongs.every((s, i) => s === lvSongs[i]);

  const fsAdded = (firestore.changedStats || []).slice().sort();
  const lvAdded = (lvzion.historyAdded || []).slice().sort();
  const lvAddedSet = new Set(lvAdded);
  const missingInLv = fsAdded.filter(s => !lvAddedSet.has(s));
  const extraInLv = lvAdded.length - (fsAdded.length - missingInLv.length);

  const lvCounts = {};
  (lvzion.stats || []).forEach(s => { lvCounts[s.songKey] = s.timesSung; });
  const fsCounts = firestore.firestoreCounts || {};
  let behind = 0, ahead = 0;
  Object.keys(fsCounts).forEach(id => {
    if (!(id in lvCounts)) { behind++; return; }
    if (lvCounts[id] < fsCounts[id]) behind++;
    else if (lvCounts[id] > fsCounts[id]) ahead++;
  });

  const fsDate = firestore.date || null;
  const lvDate = lvzion.date || null;
  const sameDate = !fsDate || !lvDate || fsDate === lvDate;

  const parts = [];
  parts.push(sameSongs ? 'songs:match'
    : 'songs:MISMATCH fs=[' + fsSongs.join(',') + '] lv=[' + lvSongs.join(',') + ']');
  parts.push(sameDate ? 'date:match' : 'date:MISMATCH fs=' + fsDate + ' lv=' + lvDate);
  if (missingInLv.length) {
    parts.push('history:MISMATCH lv-zion missed [' + missingInLv.join(',') + ']');
  } else if (extraInLv > 0) {
    parts.push('history:' + extraInLv + ' catching up (expected until songs:import runs)');
  } else {
    parts.push('history:match');
  }
  if (ahead) parts.push('counters:MISMATCH ' + ahead + ' ahead in lv-zion');
  else if (behind) parts.push('counters:' + behind + ' behind (expected until songs:import runs)');
  else parts.push('counters:match');

  return {
    ok: sameSongs && sameDate && missingInLv.length === 0 && ahead === 0,
    line: parts.join(' ')
  };
}

module.exports = {
  configure, resolveToken, postSetlist, enqueue, listOutbox, drainOutbox,
  parityReport, scrub, expandHome
};
