'use strict';

/* =================================================================
   hub/lib/journal.js - the write-ahead journal.

   signal-cli acknowledges a message to the Signal server as soon as it
   hands it to us, so the hub writes every envelope it keeps to
   journal/incoming/ (write, fsync, rename) BEFORE routing it. A crash
   between receive and route therefore loses nothing: on start the hub
   replays incoming/. Routing is idempotent (fixed file names, a unique
   key in Supabase), so a replay never duplicates.

   Layout under <journalDir>:
     incoming/                 kept envelopes not yet fully routed
     songs/                    worship envelopes for song-ingest (it deletes them)
     pending-supabase/         queue rows Supabase did not take yet (retried)
     processed/<YYYY-MM-DD>/   routed envelopes, pruned after keepDays (default 7)
     routed-<YYYY-MM-DD>.log   one "<route> <base>" line per delivery (no content),
                               the VM side of the shadow diff
   ================================================================= */

const fs = require('fs');
const path = require('path');

function writeFileDurable(file, data) {
  const tmp = file + '.tmp';
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  try {
    const dfd = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
  } catch (_e) { /* directory fsync is best effort */ }
}

function dayKey(ms, tz) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' });
  const p = {};
  f.formatToParts(new Date(ms)).forEach(x => { p[x.type] = x.value; });
  return p.year + '-' + p.month + '-' + p.day;
}

class Journal {
  constructor(dir, opts) {
    opts = opts || {};
    this.dir = dir;
    this.tz = opts.tz || 'America/Los_Angeles';
    this.now = opts.now || Date.now;
    this.incoming = path.join(dir, 'incoming');
    this.songs = path.join(dir, 'songs');
    this.pendingSupabase = path.join(dir, 'pending-supabase');
    this.processed = path.join(dir, 'processed');
    [this.incoming, this.songs, this.pendingSupabase, this.processed].forEach(d => fs.mkdirSync(d, { recursive: true, mode: 0o700 }));
  }

  /** Durably record an envelope before routing. Returns the file path. */
  writeIncoming(base, env) {
    const file = path.join(this.incoming, base + '.json');
    writeFileDurable(file, JSON.stringify(env));
    return file;
  }

  listIncoming() {
    try {
      return fs.readdirSync(this.incoming).filter(f => f.endsWith('.json')).sort().map(f => path.join(this.incoming, f));
    } catch (_e) { return []; }
  }

  /** Copy an envelope into a consumer dir (atomic). */
  deliverToDir(dir, base, env) {
    fs.mkdirSync(dir, { recursive: true });
    writeFileDurable(path.join(dir, base + '.json'), JSON.stringify(env));
  }

  deliverSongs(base, env) { this.deliverToDir(this.songs, base, env); }

  /** Park a Supabase row for retry. */
  parkSupabase(item) {
    const name = String(item.consumer + '__' + item.msgKey).replace(/[^\w.+-]/g, '_') + '.json';
    writeFileDurable(path.join(this.pendingSupabase, name), JSON.stringify(item));
  }

  listParked() {
    try {
      return fs.readdirSync(this.pendingSupabase).filter(f => f.endsWith('.json')).sort().map(f => path.join(this.pendingSupabase, f));
    } catch (_e) { return []; }
  }

  /** Move a fully routed incoming file to processed/<day>/. */
  complete(file) {
    const day = path.join(this.processed, dayKey(this.now(), this.tz));
    fs.mkdirSync(day, { recursive: true, mode: 0o700 });
    fs.renameSync(file, path.join(day, path.basename(file)));
  }

  /** Append "<route> <base>" to today's routed log (counts for the shadow diff). */
  noteRouted(route, base) {
    try {
      fs.appendFileSync(path.join(this.dir, 'routed-' + dayKey(this.now(), this.tz) + '.log'), route + ' ' + base + '\n', { mode: 0o600 });
    } catch (_e) { /* best effort */ }
  }

  /** Remove processed/<day> dirs and routed logs older than keepDays. Returns count removed. */
  prune(keepDays) {
    const cutoff = dayKey(this.now() - (keepDays || 7) * 86400000, this.tz);
    let n = 0;
    try {
      fs.readdirSync(this.processed).forEach(d => {
        if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d < cutoff) { fs.rmSync(path.join(this.processed, d), { recursive: true, force: true }); n++; }
      });
      fs.readdirSync(this.dir).forEach(f => {
        const m = /^routed-(\d{4}-\d{2}-\d{2})\.log$/.exec(f);
        if (m && m[1] < cutoff) { fs.rmSync(path.join(this.dir, f), { force: true }); n++; }
      });
    } catch (_e) { /* ignore */ }
    return n;
  }
}

module.exports = { Journal, writeFileDurable, dayKey };
